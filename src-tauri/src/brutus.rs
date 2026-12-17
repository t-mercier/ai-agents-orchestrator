//! Brutus's runner: one headless Claude Code run per message, sandboxed by flags, its
//! stream-json relayed to the renderer as `brutus-event`s. See the spec's "sandbox"
//! section for why each flag is there; every one was verified by a probe.

use serde::Serialize;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::Emitter;

use crate::{brutus_agent, brutus_home, config, pty};

const MAX_MESSAGE: usize = 8000;
const TIMEOUT: Duration = Duration::from_secs(180);
const RECENT_CLOSED_DAYS: i64 = 14;
/// The app's own record of the exchanges, one JSON object per line, in his folder.
const HISTORY_FILE: &str = "history.jsonl";
const HISTORY_KEEP: usize = 300;
/// `tokens.jsonl` keeps the same number of lines as the exchange history.
const TOKEN_LOG_KEEP: usize = HISTORY_KEEP;
/// What a new conversation is told of the earlier ones. The newest `RECAP_RECENT`
/// exchanges keep `RECAP_CHARS`; the older ones in the window keep `RECAP_CHARS_OLDER`.
const RECAP_EXCHANGES: usize = 8;
const RECAP_RECENT: usize = 2;
const RECAP_CHARS: usize = 1200;
const RECAP_CHARS_OLDER: usize = 280;
/// A conversation is replaced by a new one, opened on the recap, after this many questions.
const ROTATE_AFTER: u64 = 30;

pub(crate) struct Plan {
    pub dir: String,
    pub agents: String,
    pub read_dirs: Vec<String>,
    pub resume: Option<String>,
    pub model: Option<String>,
    /// The `watched` object from conversation.json. The note is derived from this and
    /// `resume` at send time, so a retry that clears `resume` is not told the files
    /// were already read.
    pub watched: Value,
    pub memory_empty: bool,
    pub dashboard_digest: String,
    pub memory_digest: String,
    pub dashboard_rows: Vec<DashRow>,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct DashRow {
    name: String,
    status: String,
    last: String,
    notes: String,
}

pub(crate) fn claude_args(p: &Plan) -> Vec<String> {
    let mut a: Vec<String> = [
        "--restricted", "--agents", &p.agents, "--agent", "brutus", "-p",
        "--output-format", "stream-json", "--verbose",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    if let Some(id) = &p.resume {
        a.push("--resume".into());
        a.push(id.clone());
    }
    a.push("--tools".into());
    a.push(brutus_agent::TOOLS.join(","));
    a.push("--strict-mcp-config".into());
    a.push("--settings".into());
    a.push(format!("{}/settings.json", p.dir));
    for d in &p.read_dirs {
        a.push("--add-dir".into());
        a.push(d.clone());
    }
    a.push("--permission-mode".into());
    a.push("dontAsk".into());
    if let Some(m) = &p.model {
        a.push("--model".into());
        a.push(m.clone());
    }
    a
}

/// The file the message is written to before each run, in his folder.
const MESSAGE_FILE: &str = "message.txt";

/// Through a login shell, as every headless run in this app: launched from Finder, the
/// app's PATH has no `claude`. Every argument is quoted. The message is not on this line,
/// and not on the shell's stdin either: an rc file that reads stdin would swallow it. It
/// is redirected from a file into claude alone.
pub(crate) fn shell_line(p: &Plan) -> String {
    headless_line(&p.dir, &claude_args(p), &format!("{}/{MESSAGE_FILE}", p.dir))
}

/// `claude` run from `dir` with `args`, its stdin redirected from `input`.
fn headless_line(dir: &str, args: &[String], input: &str) -> String {
    let args: Vec<String> = args.iter().map(|a| pty::shell_quote(a)).collect();
    format!("cd {} && exec env AO_HEADLESS=1 claude {} < {}", pty::shell_quote(dir), args.join(" "), pty::shell_quote(input))
}

#[derive(Serialize, Debug, PartialEq, Clone)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub(crate) enum Event {
    Init { session_id: String },
    Step { tool: String, target: String },
    Text { text: String },
    Done { is_error: bool, result: String },
}

pub(crate) fn parse_line(line: &str) -> Vec<Event> {
    let Ok(v) = serde_json::from_str::<Value>(line) else { return Vec::new() };
    let s = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    match v.get("type").and_then(Value::as_str) {
        Some("system") if v.get("subtype").and_then(Value::as_str) == Some("init") => {
            vec![Event::Init { session_id: s(&v, "session_id") }]
        }
        Some("assistant") => v
            .pointer("/message/content")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|c| match c.get("type").and_then(Value::as_str) {
                Some("text") => Some(Event::Text { text: s(c, "text") }),
                Some("tool_use") => {
                    let input = c.get("input").cloned().unwrap_or(Value::Null);
                    let target = ["file_path", "pattern", "path"]
                        .iter()
                        .map(|k| s(&input, k))
                        .find(|t| !t.is_empty())
                        .unwrap_or_default();
                    Some(Event::Step { tool: s(c, "name"), target })
                }
                _ => None,
            })
            .collect(),
        Some("result") => {
            // error_max_turns and its kind carry no `result`, only `errors[]`.
            let mut result = s(&v, "result");
            if result.is_empty() {
                result = v.get("errors").and_then(Value::as_array).into_iter().flatten()
                    .filter_map(Value::as_str).collect::<Vec<_>>().join("\n");
            }
            vec![Event::Done { is_error: v.get("is_error").and_then(Value::as_bool).unwrap_or(false), result }]
        }
        _ => Vec::new(),
    }
}

/// The result claude prints when `--resume` names a conversation it no longer has — it
/// prunes old transcripts, so a conversation left untouched for weeks ends up there.
/// Nothing else ends a run this way: no init, no turn, just this line.
pub(crate) fn missing_conversation(line: &str) -> bool {
    let Ok(v) = serde_json::from_str::<Value>(line) else { return false };
    v.get("type").and_then(Value::as_str) == Some("result")
        && v.get("errors").and_then(Value::as_array).is_some_and(|e| {
            e.iter().filter_map(Value::as_str).any(|m| m.starts_with("No conversation found"))
        })
}

pub(crate) fn check_message(m: &str) -> Result<String, String> {
    let t = m.trim();
    if t.is_empty() {
        return Err("empty message".into());
    }
    if t.chars().count() > MAX_MESSAGE {
        return Err(format!("message over {MAX_MESSAGE} characters"));
    }
    Ok(t.to_string())
}

static BUSY: AtomicBool = AtomicBool::new(false);
/// The running child, tagged with its run number: a watcher or a Stop acts on a run only
/// if the slot still holds that run.
static CHILD: Mutex<Option<(u64, Child)>> = Mutex::new(None);
static RUN: AtomicU64 = AtomicU64::new(0);
/// Set by brutus_cancel and cleared only when the next run takes BUSY. A run checks it
/// before spawning and right after, so a Stop pressed while he prepares, or between the
/// two runs of a retry, still stops him. Also makes a stopped run end on "Stopped.", not
/// on a SIGKILL reported as a broken install.
static CANCELLED: AtomicBool = AtomicBool::new(false);

#[derive(Debug, PartialEq)]
pub(crate) enum Watch { Wait, Kill, Exit }

/// What the ceiling watcher of run `mine` does, given the run now in the slot.
pub(crate) fn watch(mine: u64, current: Option<u64>, elapsed: Duration, ceiling: Duration) -> Watch {
    match current {
        Some(c) if c == mine && elapsed > ceiling => Watch::Kill,
        Some(c) if c == mine => Watch::Wait,
        _ => Watch::Exit,
    }
}

/// The line shown when a run ended without a result.
pub(crate) fn end_message(cancelled: bool, timed_out: bool, status: Option<std::process::ExitStatus>) -> String {
    if cancelled {
        return "Stopped.".to_string();
    }
    if timed_out {
        return "Brutus took longer than 3 minutes and was stopped.".to_string();
    }
    match status {
        Some(s) if s.success() => "Brutus stopped without answering.".to_string(),
        Some(s) => format!("claude exited with {s}. Is Claude Code installed and logged in?"),
        None => "Stopped.".to_string(),
    }
}

/// One run at a time. Held for the length of a run; released on drop, panics included.
pub(crate) struct Busy;
impl Busy {
    pub(crate) fn acquire() -> Result<Busy, String> {
        BUSY.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .map(|_| {
                CANCELLED.store(false, Ordering::SeqCst);
                Busy
            })
            .map_err(|_| "Brutus is still answering the previous message".to_string())
    }
}
impl Drop for Busy {
    fn drop(&mut self) {
        BUSY.store(false, Ordering::SeqCst);
    }
}

fn conversation_path() -> std::path::PathBuf {
    brutus_home::dir().join("conversation.json")
}
/// A fingerprint of what Brutus is told he can do (FNV-1a, stable across builds). A
/// conversation started under other instructions is not resumed: its earlier answers say
/// what he could do then ("I can only read"), and he would keep repeating them. The new
/// one opens on a recap of the recent exchanges, so he still picks up where he was.
fn prompt_stamp(source: &str) -> String {
    let h = source.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |h, b| (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3));
    format!("{h:016x}")
}
/// The conversation to resume: the saved id, when it was saved under today's instructions
/// and has not grown past `ROTATE_AFTER` questions.
fn conversation_in(raw: &str, stamp: &str) -> Option<String> {
    let v: Value = serde_json::from_str(raw).ok()?;
    if v.get("prompt").and_then(Value::as_str) != Some(stamp) {
        return None;
    }
    if v.get("turns").and_then(Value::as_u64).unwrap_or(1) >= ROTATE_AFTER {
        return None;
    }
    v.get("sessionId").and_then(Value::as_str).filter(|s| crate::is_valid_session_id(s)).map(str::to_string)
}
fn read_conversation() -> Option<String> {
    conversation_in(&std::fs::read_to_string(conversation_path()).ok()?, &prompt_stamp(brutus_agent::agent_source()))
}
/// `resumed` says the run continued the saved conversation, which adds one question to its count.
fn write_conversation_at(path: &std::path::Path, id: &str, resumed: bool) -> std::io::Result<()> {
    let prev = std::fs::read_to_string(path).ok().and_then(|raw| serde_json::from_str::<Value>(&raw).ok());
    let before = prev.as_ref().and_then(|v| v.get("turns").and_then(Value::as_u64)).unwrap_or(1);
    let turns = if resumed { before + 1 } else { 1 };
    let mut v = json!({ "sessionId": id, "prompt": prompt_stamp(brutus_agent::agent_source()), "turns": turns });
    // A new conversation has not read the files. A resumed one has, and the next turn's
    // note depends on remembering which digest it read.
    if resumed {
        if let Some(w) = prev.as_ref().and_then(|p| p.get("watched")) {
            v["watched"] = w.clone();
        }
    }
    std::fs::write(path, v.to_string())
}

fn mark_watched(path: &std::path::Path, name: &str, digest: &str, rows: Option<&[DashRow]>) -> std::io::Result<()> {
    let mut v = std::fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .filter(|v| v.is_object())
        .unwrap_or_else(|| json!({}));
    let watched = v.as_object_mut().unwrap().entry("watched").or_insert_with(|| json!({}));
    if !watched.is_object() {
        *watched = json!({});
    }
    let mut entry = json!({ "digest": digest, "read": true });
    if let Some(rows) = rows {
        entry["rows"] = json!(rows.iter().map(|r| json!({
            "name": r.name, "status": r.status, "last": r.last, "notes": r.notes,
        })).collect::<Vec<_>>());
    }
    watched.as_object_mut().unwrap().insert(name.to_string(), entry);
    std::fs::write(path, v.to_string())
}

fn history_path() -> std::path::PathBuf {
    brutus_home::dir().join(HISTORY_FILE)
}
/// Adds one exchange and keeps the last `HISTORY_KEEP`.
fn append_history_at(path: &std::path::Path, at: &str, question: &str, answer: &str) -> std::io::Result<()> {
    let mut lines: Vec<String> = std::fs::read_to_string(path).unwrap_or_default()
        .lines().filter(|l| !l.trim().is_empty()).map(str::to_string).collect();
    lines.push(json!({ "at": at, "q": question, "a": answer }).to_string());
    let from = lines.len().saturating_sub(HISTORY_KEEP);
    std::fs::write(path, lines[from..].join("\n") + "\n")
}
fn clip_to(s: &str, n: usize) -> String {
    if s.chars().count() <= n {
        return s.to_string();
    }
    s.chars().take(n).collect::<String>() + " […]"
}
/// The message a new conversation starts with: the recent exchanges, then the question.
/// With no history, the question alone.
fn with_recap(history: &str, question: &str) -> String {
    let all: Vec<Value> = history.lines().filter_map(|l| serde_json::from_str(l).ok()).collect();
    if all.is_empty() {
        return question.to_string();
    }
    let s = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    let mut out = String::from(
        "[Your earlier exchanges with the user, oldest first, so you can pick up where you were. \
         The newest are kept in full; older ones are shortened. \
         Your instructions as they are now decide what you can do, whatever you said then. \
         The full record is history.jsonl in your folder.]\n\n");
    let slice = &all[all.len().saturating_sub(RECAP_EXCHANGES)..];
    for (i, v) in slice.iter().enumerate() {
        let limit = if i + RECAP_RECENT >= slice.len() { RECAP_CHARS } else { RECAP_CHARS_OLDER };
        out += &format!("User ({}): {}\nYou: {}\n\n", s(v, "at"), clip_to(&s(v, "q"), limit), clip_to(&s(v, "a"), limit));
    }
    out + "[End of the earlier exchanges. The user's new message follows.]\n\n" + question
}

fn with_note(note: &str, body: &str) -> String {
    if note.is_empty() { body.to_string() } else { format!("{note}\n\n{body}") }
}

/// The Generated line carries the clock, which changes every message and must not on its
/// own count as a new dashboard.
fn stable_dashboard(md: &str) -> String {
    md.lines()
        .map(|l| {
            if let Some(rest) = l.strip_prefix("Generated ") {
                if let Some(i) = rest.find(". Knowledge folders:") {
                    return format!("Generated{}", &rest[i..]);
                }
            }
            l.to_string()
        })
        .collect::<Vec<_>>()
        .join("\n")
}

const DASH_READ: &str = "[dashboard.md changed or you have not read it in this conversation. Read it before answering about sessions.]";
const DASH_SAME: &str = "[dashboard.md is unchanged since you read it. Do not read it again unless that read is no longer in this conversation. Open a notes.md only for depth you do not already have, and Grep it rather than reading it whole.]";
const MEM_FIRST: &str = "[Read memory.md once this conversation. Later turns say if it changed.]";
const MEM_CHANGED: &str = "[memory.md changed since you read it. Read it again.]";
const MEM_SAME: &str = "[memory.md is unchanged since you read it. Do not read it again unless that read is no longer in this conversation.]";
const MEM_EMPTY: &str = "[memory.md has no facts yet. Do not read it unless you are about to write one.]";

/// The four lines a file can be described with. Grouped so the note function stays under
/// clippy's argument cap.
#[derive(Copy, Clone)]
struct WatchLines<'a> {
    first: &'a str,
    changed: &'a str,
    same: &'a str,
    empty: &'a str,
}

/// What to tell him about one file. `read` only counts when this conversation is the one
/// that read it (`resumed`). An empty file is not worth a tool call.
fn watch_note(resumed: bool, watched: Option<&Value>, name: &str, digest: &str, empty: bool, lines: WatchLines) -> String {
    if empty {
        return lines.empty.to_string();
    }
    let entry = watched.and_then(|w| w.get(name));
    let read = resumed && entry.and_then(|e| e.get("read")).and_then(Value::as_bool).unwrap_or(false);
    let saved = entry.and_then(|e| e.get("digest")).and_then(Value::as_str).unwrap_or("");
    if read && saved == digest { lines.same.to_string() } else if read { lines.changed.to_string() } else { lines.first.to_string() }
}

fn parse_dashboard_rows(md: &str) -> Vec<DashRow> {
    md.lines()
        .filter_map(|l| {
            if !l.starts_with("| ") || l.starts_with("| Session") || l.starts_with("|---") {
                return None;
            }
            let cells: Vec<&str> = l.trim().trim_matches('|').split('|').map(str::trim).collect();
            if cells.len() < 8 {
                return None;
            }
            Some(DashRow { name: cells[0].into(), status: cells[3].into(), last: cells[6].into(), notes: cells[7].into() })
        })
        .collect()
}

fn rows_from_value(v: Option<&Value>) -> Option<Vec<DashRow>> {
    Some(
        v?.as_array()?
            .iter()
            .filter_map(|r| {
                Some(DashRow {
                    name: r.get("name")?.as_str()?.to_string(),
                    status: r.get("status").and_then(Value::as_str).unwrap_or("").into(),
                    last: r.get("last").and_then(Value::as_str).unwrap_or("").into(),
                    notes: r.get("notes").and_then(Value::as_str).unwrap_or("").into(),
                })
            })
            .collect(),
    )
}

/// When the same sessions are listed and only status or last-activity moved, name those
/// rows instead of asking for the whole file. A new or missing session, a ticket change,
/// or more than eight status moves is `None`: read the file.
fn dashboard_delta(prev: &[DashRow], now: &[DashRow]) -> Option<String> {
    let key = |r: &DashRow| format!("{}\0{}", r.name, r.notes);
    let prev_map: std::collections::HashMap<String, &DashRow> = prev.iter().map(|r| (key(r), r)).collect();
    if prev.len() != now.len() || now.iter().any(|r| !prev_map.contains_key(&key(r))) {
        return None;
    }
    let mut changes = Vec::new();
    for r in now {
        let was = prev_map.get(&key(r))?;
        if was.status != r.status || was.last != r.last {
            changes.push(format!("- {}: {} → {} ({})", r.name, was.status, r.status, r.last));
        }
    }
    if changes.is_empty() || changes.len() > 8 {
        return None;
    }
    Some(format!(
        "[dashboard.md lists the same sessions. Since you read it:\n{}\nDo not re-read it unless you need a ticket, a PR, or a notes path.]",
        changes.join("\n")
    ))
}

/// The note prepended to the user message. Derived from `resume`, never cached on the plan:
/// `ask` clears `resume` when Claude has pruned the conversation, and that retry must be
/// told to read the files again.
fn note_for(p: &Plan) -> String {
    let resumed = p.resume.is_some();
    let watched = if p.watched.is_object() { Some(&p.watched) } else { None };
    let entry = watched.and_then(|w| w.get("dashboard.md"));
    let read = resumed && entry.and_then(|e| e.get("read")).and_then(Value::as_bool).unwrap_or(false);
    let saved = entry.and_then(|e| e.get("digest")).and_then(Value::as_str).unwrap_or("");
    let dash = if read && saved == p.dashboard_digest {
        DASH_SAME.to_string()
    } else if read {
        rows_from_value(entry.and_then(|e| e.get("rows")))
            .and_then(|prev| dashboard_delta(&prev, &p.dashboard_rows))
            .unwrap_or_else(|| DASH_READ.to_string())
    } else {
        DASH_READ.to_string()
    };
    let mem = watch_note(
        resumed, watched, "memory.md", &p.memory_digest, p.memory_empty,
        WatchLines { first: MEM_FIRST, changed: MEM_CHANGED, same: MEM_SAME, empty: MEM_EMPTY },
    );
    format!("{dash}\n{mem}")
}

/// Full reads of his own dashboard.md and memory.md that actually returned content.
#[derive(Default)]
struct ReadWatch {
    pending: std::collections::HashMap<String, &'static str>,
    done: Vec<&'static str>,
    ok: bool,
}

fn paths_match(want: &std::path::Path, got: &std::path::Path) -> bool {
    fn norm(p: &std::path::Path) -> std::path::PathBuf {
        let mut out = std::path::PathBuf::new();
        for c in p.components() {
            match c {
                std::path::Component::CurDir => {}
                std::path::Component::ParentDir => { out.pop(); }
                other => out.push(other.as_os_str()),
            }
        }
        out
    }
    if let (Ok(a), Ok(b)) = (std::fs::canonicalize(want), std::fs::canonicalize(got)) {
        return a == b;
    }
    norm(want) == norm(got)
}

/// `Some("dashboard.md" | "memory.md")` when `input` is a full Read of that file in `dir`.
/// An `offset` or `limit` is a partial read and does not count. Another folder's
/// `memory.md` does not count.
fn full_read_of_ours(dir: &std::path::Path, input: &Value) -> Option<&'static str> {
    if input.get("offset").is_some() || input.get("limit").is_some() {
        return None;
    }
    let path = input.get("file_path").and_then(Value::as_str)?;
    let got = std::path::Path::new(path);
    if paths_match(&dir.join("dashboard.md"), got) {
        Some("dashboard.md")
    } else if paths_match(&dir.join("memory.md"), got) {
        Some("memory.md")
    } else {
        None
    }
}

fn content_blocks(v: &Value) -> impl Iterator<Item = &Value> {
    v.pointer("/message/content").and_then(Value::as_array).into_iter().flatten()
}

/// Fold one stream-json line into `state`. A file is kept only after its `tool_result`
/// arrives without `is_error`, and only if the run's `result` is not an error.
fn observe_read(state: &mut ReadWatch, line: &str, dir: &std::path::Path) {
    let Ok(v) = serde_json::from_str::<Value>(line) else { return };
    match v.get("type").and_then(Value::as_str) {
        Some("assistant") => {
            for c in content_blocks(&v) {
                if c.get("type").and_then(Value::as_str) != Some("tool_use") || c.get("name").and_then(Value::as_str) != Some("Read") {
                    continue;
                }
                let Some(id) = c.get("id").and_then(Value::as_str) else { continue };
                if let Some(name) = c.get("input").and_then(|i| full_read_of_ours(dir, i)) {
                    state.pending.insert(id.to_string(), name);
                }
            }
        }
        Some("user") => {
            for c in content_blocks(&v) {
                if c.get("type").and_then(Value::as_str) != Some("tool_result") {
                    continue;
                }
                let Some(id) = c.get("tool_use_id").and_then(Value::as_str) else { continue };
                let err = c.get("is_error").and_then(Value::as_bool).unwrap_or(false);
                if err {
                    state.pending.remove(id);
                } else if let Some(name) = state.pending.remove(id) {
                    if !state.done.contains(&name) {
                        state.done.push(name);
                    }
                }
            }
        }
        Some("result") => {
            state.ok = v.get("is_error").and_then(Value::as_bool) != Some(true);
        }
        _ => {}
    }
}

impl ReadWatch {
    /// Files fully read, and only when the run itself succeeded.
    fn kept(&self) -> Vec<&str> {
        if self.ok { self.done.clone() } else { Vec::new() }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct TokenUse {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_input_tokens: u64,
    pub cache_creation_input_tokens: u64,
}

fn usage_field(v: &Value, k: &str) -> u64 {
    v.get(k).and_then(Value::as_u64).unwrap_or(0)
}

/// Token counts from a Claude Code `result` event, when the CLI sent them.
pub(crate) fn usage_from(line: &str) -> Option<TokenUse> {
    let v: Value = serde_json::from_str(line).ok()?;
    if v.get("type").and_then(Value::as_str) != Some("result") {
        return None;
    }
    let u = v.get("usage")?;
    if !u.is_object() {
        return None;
    }
    Some(TokenUse {
        input_tokens: usage_field(u, "input_tokens"),
        output_tokens: usage_field(u, "output_tokens"),
        cache_read_input_tokens: usage_field(u, "cache_read_input_tokens"),
        cache_creation_input_tokens: usage_field(u, "cache_creation_input_tokens"),
    })
}

fn append_usage(dir: &std::path::Path, plan: &Plan, message_bytes: usize, u: &TokenUse) {
    let (day, time) = crate::local_date_time().unwrap_or_default();
    let line = json!({
        "at": format!("{day} {time}"),
        "model": plan.model,
        "resumed": plan.resume.is_some(),
        "prompt_bytes": plan.agents.len(),
        "message_bytes": message_bytes,
        "prompt_tokens_est": plan.agents.len() / 4,
        "message_tokens_est": message_bytes / 4,
        "input_tokens": u.input_tokens,
        "output_tokens": u.output_tokens,
        "cache_read_input_tokens": u.cache_read_input_tokens,
        "cache_creation_input_tokens": u.cache_creation_input_tokens,
    });
    let path = dir.join("tokens.jsonl");
    let existing = std::fs::read_to_string(&path).unwrap_or_default();
    let _ = std::fs::write(&path, keep_last_lines(&existing, &line.to_string(), TOKEN_LOG_KEEP));
}

/// `existing` plus `extra`, keeping the last `keep` non-empty lines.
fn keep_last_lines(existing: &str, extra: &str, keep: usize) -> String {
    let mut lines: Vec<&str> = existing.lines().filter(|l| !l.trim().is_empty()).collect();
    lines.push(extra);
    let from = lines.len().saturating_sub(keep);
    lines[from..].join("\n") + "\n"
}

fn append_archive(path: &std::path::Path, bullets: &[String]) -> Result<(), String> {
    if bullets.is_empty() {
        return Ok(());
    }
    let mut existing = std::fs::read_to_string(path).unwrap_or_default();
    if existing.is_empty() {
        existing.push_str(
            "# Memory archive\n\nBullets moved out of memory.md when it grew past the cap. Grep this file; do not read it whole.\n",
        );
    }
    if !existing.ends_with('\n') {
        existing.push('\n');
    }
    let day = crate::local_date_time().map(|(d, _)| d).unwrap_or_else(|| "unknown".into());
    existing.push_str(&format!("\n## pruned {day}\n"));
    for b in bullets {
        existing.push_str(b);
        existing.push('\n');
    }
    crate::atomic_write(path, &existing)
}

/// `--restricted` ignores ~/.claude/settings.json, so the model is passed explicitly: the
/// app's own setting, else the one pinned in Claude Code's settings, else none.
fn resolve_model(cfg: &Value) -> Option<String> {
    // An explicit assistant model (context.brutusModel) is how a cheaper model answers
    // dashboard questions without changing the model a coding session runs on.
    let pinned = cfg.get("context").and_then(|c| c.get("brutusModel")).and_then(Value::as_str).unwrap_or("").trim();
    if !pinned.is_empty() {
        return Some(pinned.to_string());
    }
    let app = cfg.get("claudeModel").and_then(Value::as_str).unwrap_or("").trim().to_string();
    if !app.is_empty() {
        return Some(app);
    }
    let raw = std::fs::read_to_string(config::home().join(".claude").join("settings.json")).ok()?;
    let v: Value = serde_json::from_str(&raw).ok()?;
    v.get("model").and_then(Value::as_str).map(str::trim).filter(|m| !m.is_empty()).map(str::to_string)
}

/// Days since 1970-01-01 of a civil date, and back (Howard Hinnant's algorithms).
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468
}
fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + i64::from(m <= 2), m, d)
}

/// `YYYY-MM-DD` minus `n` days.
pub(crate) fn days_before(ymd: &str, n: i64) -> Option<String> {
    let mut it = ymd.splitn(3, '-').map(|p| p.parse::<i64>().ok());
    let (y, m, d) = (it.next()??, it.next()??, it.next()??);
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    let (y, m, d) = civil_from_days(days_from_civil(y, m, d) - n);
    Some(format!("{y:04}-{m:02}-{d:02}"))
}

/// The oldest close date the dashboard lists: from the local date when there is one,
/// else from the system clock in UTC. Never a date that lets every closed session in.
fn cutoff_date(today: Option<&str>) -> String {
    if let Some(c) = today.and_then(|t| days_before(t, RECENT_CLOSED_DAYS)) {
        return c;
    }
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let (y, m, d) = civil_from_days(secs.div_euclid(86_400) - RECENT_CLOSED_DAYS);
    format!("{y:04}-{m:02}-{d:02}")
}

fn emit(app: &tauri::AppHandle, ev: &Value) {
    let _ = app.emit("brutus-event", ev);
}

/// Refresh his folder (settings.json, dashboard.md) and build the run. `live` is the
/// dashboard's live list; `with_history` adds the stale and recently closed sessions.
pub(crate) fn prepare(live: Vec<Value>, with_history: bool) -> Result<Plan, String> {
    let dir = brutus_home::ensure()?;
    let cfg = config::load();

    let notes_dirs = brutus_home::category_dirs(&cfg, &config::home());
    std::fs::write(dir.join("settings.json"), brutus_home::settings_json(&dir, &notes_dirs).to_string())
        .map_err(|e| e.to_string())?;
    let read_dirs = brutus_home::read_dirs(&cfg, &config::home());
    let knowledge: Vec<String> = read_dirs
        .iter()
        .filter(|d| cfg.get("roots").and_then(Value::as_array).into_iter().flatten()
            .filter_map(|r| r.get("vaultPath").and_then(Value::as_str))
            .filter_map(|v| std::fs::canonicalize(v).ok())
            .any(|v| v.to_string_lossy() == d.as_str()))
        .cloned()
        .collect();
    let (today, time) = crate::local_date_time().unwrap_or_default();
    let hist = if with_history { crate::reader::get_historical_sessions_all() } else { json!({}) };
    let md = brutus_home::dashboard_md(&live, &hist, &crate::prstatus::get_pr_status(),
        &knowledge, &cutoff_date(Some(today.as_str()).filter(|t| !t.is_empty())), &format!("{today} {time}"));
    std::fs::write(dir.join("dashboard.md"), &md).map_err(|e| e.to_string())?;
    let dashboard_digest = prompt_stamp(&stable_dashboard(&md));

    let memory_path = dir.join("memory.md");
    let memory_text = std::fs::read_to_string(&memory_path).unwrap_or_default();
    // `load()` already clamped this. A missing key is the same default.
    let max = cfg.get("context").and_then(|c| c.get("brutusMemoryMaxBytes")).and_then(Value::as_u64).unwrap_or(4_096) as usize;
    let (kept, archived) = brutus_home::prune_memory(&memory_text, max);
    if memory_text.len() > max && archived.is_empty() && kept == memory_text {
        log::warn!("brutus: memory.md is over the cap and was left as-is; pinned facts and prose already fill it");
    }
    // Archive first: a failed trim leaves the facts in memory.md, not only in a local vec.
    let mut memory_now = memory_text;
    if !archived.is_empty() {
        match append_archive(&dir.join("memory-archive.md"), &archived) {
            Ok(()) => match crate::atomic_write(&memory_path, &kept) {
                Ok(()) => memory_now = kept,
                Err(e) => log::warn!("brutus: could not trim memory.md: {e}"),
            },
            Err(e) => log::warn!("brutus: could not archive trimmed memory: {e}"),
        }
    }
    let memory_digest = prompt_stamp(&memory_now);
    let conv: Value = std::fs::read_to_string(conversation_path())
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or(Value::Null);
    let resume = read_conversation();
    let watched = conv.get("watched").cloned().unwrap_or(Value::Null);

    let a = cfg.get("assistant").cloned().unwrap_or(Value::Null);
    let name = a.get("name").and_then(Value::as_str).unwrap_or("Brutus");
    let style = a.get("style").and_then(Value::as_str).unwrap_or("concise");
    Ok(Plan {
        dir: dir.to_string_lossy().into_owned(),
        agents: brutus_agent::agents_json(name, style),
        read_dirs,
        resume,
        model: resolve_model(&cfg),
        watched,
        memory_empty: brutus_home::memory_count(&memory_now) == 0,
        dashboard_digest,
        memory_digest,
        dashboard_rows: parse_dashboard_rows(&md),
    })
}

/// One run: the message fed to claude from a file, each stream event handed to `on_event` as it arrives,
/// and an `error` event when the stream ends without a result. Returns true, having
/// emitted nothing for it, when the conversation it resumed no longer exists.
pub(crate) fn run(plan: &Plan, message: &str, on_event: impl FnMut(Value)) -> Result<bool, String> {
    let shell = crate::shell::user_shell();
    run_in(&shell, plan, message, on_event)
}

fn run_in(shell: &str, plan: &Plan, message: &str, mut on_event: impl FnMut(Value)) -> Result<bool, String> {
    if CANCELLED.load(Ordering::SeqCst) {
        on_event(json!({ "kind": "error", "message": end_message(true, false, None) }));
        return Ok(false);
    }
    let msg_path = std::path::Path::new(&plan.dir).join(MESSAGE_FILE);
    std::fs::write(&msg_path, message).map_err(|e| format!("could not write the message: {e}"))?;
    let mut child = Command::new(shell)
        .args(["-ilc", &shell_line(plan)])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("could not start claude: {e}"))?;
    let stdout = child.stdout.take().ok_or("no stdout")?;
    let run_id = RUN.fetch_add(1, Ordering::SeqCst) + 1;
    {
        // A Stop that landed between the check above and this point found no child.
        let mut guard = CHILD.lock().unwrap();
        if CANCELLED.load(Ordering::SeqCst) {
            let _ = child.kill();
        }
        *guard = Some((run_id, child));
    }

    // The ceiling: this run's watcher kills this run if it outlives it, and nothing else.
    let started = Instant::now();
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_millis(500));
        let mut guard = CHILD.lock().unwrap();
        match watch(run_id, guard.as_ref().map(|(id, _)| *id), started.elapsed(), TIMEOUT) {
            Watch::Wait => {}
            Watch::Exit => return,
            Watch::Kill => {
                if let Some((_, c)) = guard.as_mut() {
                    let _ = c.kill();
                }
                return;
            }
        }
    });

    let (mut done, mut missing, mut errored) = (false, false, false);
    let mut reads = ReadWatch::default();
    let brutus_dir = std::path::Path::new(&plan.dir);
    for line in BufReader::new(stdout).lines().map_while(Result::ok) {
        observe_read(&mut reads, &line, brutus_dir);
        if let Some(u) = usage_from(&line) {
            append_usage(brutus_dir, plan, message.len(), &u);
        }
        if missing_conversation(&line) {
            missing = true;
            continue;
        }
        for ev in parse_line(&line) {
            if let Event::Init { session_id } = &ev {
                if crate::is_valid_session_id(session_id) {
                    // Not fatal to this answer, but the next message will start a new
                    // conversation: say so in the log rather than nowhere.
                    if let Err(e) = write_conversation_at(&conversation_path(), session_id, plan.resume.is_some()) {
                        log::warn!("brutus: could not save the conversation id: {e}");
                    }
                }
            }
            if let Event::Done { is_error, .. } = &ev {
                done = true;
                errored = *is_error;
            }
            on_event(serde_json::to_value(&ev).unwrap_or(Value::Null));
        }
    }
    // Out of the slot first, then wait — waiting under the lock would block a Stop.
    let taken = {
        let mut guard = CHILD.lock().unwrap();
        match guard.as_ref() {
            Some((id, _)) if *id == run_id => guard.take().map(|(_, c)| c),
            _ => None,
        }
    };
    let status = taken.and_then(|mut c| c.wait().ok());
    let _ = std::fs::remove_file(&msg_path);
    // A tool_use is not a read. Record one only after its result came back clean and the
    // run itself succeeded, and only for his own dashboard.md and memory.md.
    if done && !errored {
        for name in reads.kept() {
            let digest = if name == "memory.md" { &plan.memory_digest } else { &plan.dashboard_digest };
            let rows = if name == "dashboard.md" { Some(plan.dashboard_rows.as_slice()) } else { None };
            if let Err(e) = mark_watched(&conversation_path(), name, digest, rows) {
                log::warn!("brutus: could not record the read of {name}: {e}");
            }
        }
    }
    if missing {
        return Ok(true);
    }
    if !done {
        let why = end_message(CANCELLED.load(Ordering::SeqCst), started.elapsed() > TIMEOUT, status);
        on_event(json!({ "kind": "error", "message": why }));
    }
    Ok(false)
}

/// Asks, and when the resumed conversation is gone, forgets it and asks once more in a
/// new one. Without this, every question after the pruning failed the same way until
/// the conversation was reset by hand.
pub(crate) fn ask(
    mut plan: Plan,
    mut run_once: impl FnMut(&Plan) -> Result<bool, String>,
    forget: impl FnOnce(),
) -> Result<(), String> {
    if run_once(&plan)? && plan.resume.is_some() {
        forget();
        plan.resume = None;
        run_once(&plan)?;
    }
    Ok(())
}

#[tauri::command(async)]
pub fn brutus_ask(
    app: tauri::AppHandle,
    pty_state: tauri::State<pty::PtyManager>,
    message: String,
) -> Result<(), String> {
    let message = check_message(&message)?;
    // The renderer hides him when he is off; this keeps a stray call from running him anyway.
    if !config::assistant_enabled(&config::load()) {
        return Err("The assistant is turned off in Settings → Assistant.".into());
    }
    let _busy = Busy::acquire()?;
    let plan = prepare(crate::reader::get_sessions(pty_state), true)?;
    let mut answer: Option<String> = None;
    ask(plan, |p| {
        // A conversation that starts here knows nothing of the earlier ones: tell it.
        // The turn note is per message and stays out of the cached system prompt.
        let body = if p.resume.is_some() { message.clone() }
            else { with_recap(&std::fs::read_to_string(history_path()).unwrap_or_default(), &message) };
        let sent = with_note(&note_for(p), &body);
        run(p, &sent, |ev| {
            if ev.get("kind").and_then(Value::as_str) == Some("done") && ev.get("is_error").and_then(Value::as_bool) == Some(false) {
                answer = ev.get("result").and_then(Value::as_str).map(str::to_string);
            }
            emit(&app, &ev);
        })
    }, || {
        let _ = std::fs::remove_file(conversation_path());
    })?;
    if let Some(a) = answer.filter(|a| !a.trim().is_empty()) {
        let (day, time) = crate::local_date_time().unwrap_or_default();
        if let Err(e) = append_history_at(&history_path(), &format!("{day} {time}"), &message, &a) {
            log::warn!("brutus: could not save the exchange: {e}");
        }
    }
    Ok(())
}

/// True when a run is in flight, whether or not claude has started yet.
#[tauri::command]
pub fn brutus_cancel() -> bool {
    let mut guard = CHILD.lock().unwrap();
    CANCELLED.store(true, Ordering::SeqCst);
    if let Some((_, c)) = guard.as_mut() {
        let _ = c.kill();
    }
    BUSY.load(Ordering::SeqCst)
}

/// A new conversation with nothing carried over: the history goes too. His memory is untouched.
#[tauri::command]
pub fn brutus_reset() -> Result<(), String> {
    for path in [conversation_path(), history_path()] {
        match std::fs::remove_file(path) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.to_string()),
            _ => {}
        }
    }
    Ok(())
}

/// No file yet is nothing remembered; a file that cannot be read is unknown (null), not 0.
fn memory_count_value(read: std::io::Result<String>) -> Value {
    match read {
        Ok(text) => json!(brutus_home::memory_count(&text)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => json!(0),
        Err(_) => Value::Null,
    }
}

#[tauri::command]
pub fn brutus_status() -> Value {
    json!({
        "memoryCount": memory_count_value(std::fs::read_to_string(brutus_home::dir().join("memory.md"))),
        "running": BUSY.load(Ordering::SeqCst),
        "hasConversation": read_conversation().is_some(),
    })
}

/// Open a document he wrote. An HTML one opens as a sealed copy (brutus_home::sealed_html):
/// it was written from notes other people wrote, so it must not run a script or reach the
/// network once in a browser. Async: it reads, writes and spawns, off the window's thread.
#[tauri::command(async)]
pub fn brutus_open_doc(name: String) -> Result<(), String> {
    if !brutus_home::valid_doc_name(&name) {
        return Err(format!("not one of his documents: {name}"));
    }
    let dir = brutus_home::ensure()?;
    let path = dir.join("docs").join(&name);
    if !path.is_file() {
        return Err(format!("{name} is not in his docs folder"));
    }
    let target = if name.ends_with(".html") {
        let sealed = dir.join("docs").join(".open");
        std::fs::create_dir_all(&sealed).map_err(|e| e.to_string())?;
        let html = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
        let copy = sealed.join(&name);
        crate::atomic_write(&copy, &brutus_home::sealed_html(&html))?;
        copy
    } else {
        path
    };
    let opener = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
    let mut child = Command::new(opener).arg(target).spawn().map_err(|e| e.to_string())?;
    // Reaped once it returns, or each Open would leave a defunct process until the app quits.
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

#[tauri::command]
pub fn brutus_open_memory() -> Result<(), String> {
    let dir = brutus_home::ensure()?;
    let opener = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
    Command::new(opener).arg(dir.join("memory.md")).spawn().map(|_| ()).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    // 0.26 gave him new abilities, and he kept answering "I can only read" because the
    // conversation he resumed was full of that sentence.
    #[test]
    fn a_conversation_started_under_other_instructions_is_not_resumed() {
        let id = "1c5e3b6d-ac67-4d56-ac9d-68251bde5e88";
        let now = prompt_stamp("today's instructions");
        let saved = |stamp: &str| json!({ "sessionId": id, "prompt": stamp }).to_string();
        assert_eq!(conversation_in(&saved(&now), &now).as_deref(), Some(id));
        assert_eq!(conversation_in(&saved(&prompt_stamp("older instructions")), &now), None);
        // A file written before the stamp existed.
        assert_eq!(conversation_in(&json!({ "sessionId": id }).to_string(), &now), None);
        assert_eq!(conversation_in("not json", &now), None);
    }

    #[test]
    fn a_long_conversation_is_replaced_and_the_count_restarts() {
        let id = "1c5e3b6d-ac67-4d56-ac9d-68251bde5e88";
        let now = prompt_stamp("x");
        let saved = |turns: u64| json!({ "sessionId": id, "prompt": now, "turns": turns }).to_string();
        assert_eq!(conversation_in(&saved(ROTATE_AFTER - 1), &now).as_deref(), Some(id));
        assert_eq!(conversation_in(&saved(ROTATE_AFTER), &now), None);

        let dir = std::env::temp_dir().join(format!("ao-brutus-turns-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("conversation.json");
        let turns = || serde_json::from_str::<Value>(&std::fs::read_to_string(&path).unwrap()).unwrap()["turns"].as_u64();
        write_conversation_at(&path, id, false).unwrap();
        assert_eq!(turns(), Some(1));
        write_conversation_at(&path, id, true).unwrap();
        write_conversation_at(&path, id, true).unwrap();
        assert_eq!(turns(), Some(3));
        write_conversation_at(&path, id, false).unwrap();
        assert_eq!(turns(), Some(1));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_new_conversation_opens_on_the_recent_exchanges_only() {
        assert_eq!(with_recap("", "hello"), "hello");
        assert_eq!(with_recap("not json\n", "hello"), "hello");

        let dir = std::env::temp_dir().join(format!("ao-brutus-history-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("history.jsonl");
        for i in 0..HISTORY_KEEP + 5 {
            append_history_at(&path, "2026-11-18 10:00", &format!("question {i}"), &format!("answer {i}\nsecond line")).unwrap();
        }
        let raw = std::fs::read_to_string(&path).unwrap();
        assert_eq!(raw.lines().count(), HISTORY_KEEP);
        assert!(raw.starts_with(r#"{"a":"answer 5\nsecond line""#), "{}", &raw[..60]);

        let sent = with_recap(&raw, "and now?");
        let last = HISTORY_KEEP + 4;
        assert!(sent.contains(&format!("question {last}")) && sent.contains(&format!("answer {last}\nsecond line")));
        assert!(sent.contains(&format!("question {}", last + 1 - RECAP_EXCHANGES)));
        assert!(!sent.contains(&format!("question {}\n", last - RECAP_EXCHANGES)));
        assert!(sent.ends_with("\n\nand now?"));

        let long = json!({ "at": "d", "q": "é".repeat(RECAP_CHARS + 50), "a": "ok" }).to_string();
        let clipped = with_recap(&long, "q");
        assert!(clipped.contains(&("é".repeat(RECAP_CHARS) + " […]")) && !clipped.contains(&"é".repeat(RECAP_CHARS + 1)));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn older_exchanges_in_the_recap_are_clipped_harder_than_the_latest() {
        let line = |ch: char| json!({ "at": "t", "q": ch.to_string().repeat(RECAP_CHARS), "a": "short" }).to_string();
        let history = format!("{}\n{}\n{}\n", line('o'), line('m'), line('n'));
        let sent = with_recap(&history, "now");
        assert!(sent.contains(&"n".repeat(RECAP_CHARS)), "the newest exchange stays at the full cap");
        assert!(sent.contains(&"m".repeat(RECAP_CHARS)), "the previous exchange stays at the full cap");
        assert!(sent.contains(&"o".repeat(RECAP_CHARS_OLDER)));
        assert!(!sent.contains(&"o".repeat(RECAP_CHARS_OLDER + 1)), "the older exchange is the short cap");
    }

    #[test]
    fn an_unchanged_dashboard_is_not_reread_and_a_new_conversation_reads_it() {
        let watched = json!({ "dashboard.md": { "digest": "abc", "read": true } });
        let lines = WatchLines { first: "READ", changed: "CHANGED", same: "SAME", empty: "EMPTY" };
        assert_eq!(watch_note(true, Some(&watched), "dashboard.md", "abc", false, lines), "SAME");
        assert_eq!(watch_note(true, Some(&watched), "dashboard.md", "zzz", false, lines), "CHANGED");
        assert_eq!(watch_note(false, Some(&watched), "dashboard.md", "abc", false, lines), "READ");
        assert_eq!(watch_note(true, Some(&json!({})), "memory.md", "x", true, lines), "EMPTY");
    }

    #[test]
    fn the_dashboard_digest_ignores_the_clock_and_not_the_rows() {
        let row = vec![json!({ "name": "a", "category": "FEAT", "status": "idle", "notesPath": "/n" })];
        let one = brutus_home::dashboard_md(&row, &json!({}), &json!({}), &["/v".into()], "2026-01-01", "2026-09-23 10:00");
        let two = brutus_home::dashboard_md(&row, &json!({}), &json!({}), &["/v".into()], "2026-01-01", "2026-09-23 11:30");
        assert_eq!(prompt_stamp(&stable_dashboard(&one)), prompt_stamp(&stable_dashboard(&two)));
        let other = brutus_home::dashboard_md(&row, &json!({}), &json!({}), &["/w".into()], "2026-01-01", "2026-09-23 10:00");
        assert_ne!(prompt_stamp(&stable_dashboard(&one)), prompt_stamp(&stable_dashboard(&other)));
    }

    #[test]
    fn a_resumed_conversation_keeps_what_it_already_read() {
        let dir = std::env::temp_dir().join(format!("ao-brutus-watched-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("conversation.json");
        let id = "1c5e3b6d-ac67-4d56-ac9d-68251bde5e88";
        std::fs::write(&path, json!({
            "sessionId": id, "prompt": "old", "turns": 2,
            "watched": { "dashboard.md": { "digest": "d", "read": true } }
        }).to_string()).unwrap();
        write_conversation_at(&path, id, true).unwrap();
        let v: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(v["turns"], 3);
        assert_eq!(v["watched"]["dashboard.md"]["read"], true);
        write_conversation_at(&path, id, false).unwrap();
        let v: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(v["turns"], 1);
        assert!(v.get("watched").is_none(), "a new conversation has not read anything");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_token_log_keeps_the_last_lines_only() {
        let existing = (0..5).map(|i| format!("line {i}")).collect::<Vec<_>>().join("\n") + "\n";
        let out = keep_last_lines(&existing, "line 5", 3);
        assert_eq!(out, "line 3\nline 4\nline 5\n");
    }

    #[test]
    fn a_result_line_records_token_usage_including_cache_reads() {
        let u = usage_from(r#"{"type":"result","usage":{"input_tokens":10,"output_tokens":4,"cache_read_input_tokens":80,"cache_creation_input_tokens":2}}"#).unwrap();
        assert_eq!(u, TokenUse { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 80, cache_creation_input_tokens: 2 });
        assert!(usage_from(r#"{"type":"assistant","message":{}}"#).is_none());
        assert!(usage_from(r#"{"type":"result","result":"hi"}"#).is_none());
    }

    #[test]
    fn an_assistant_model_wins_over_the_coding_model() {
        let cfg = json!({ "context": { "brutusModel": "claude-haiku-4-5" }, "claudeModel": "claude-opus-5" });
        assert_eq!(resolve_model(&cfg).as_deref(), Some("claude-haiku-4-5"));
        let cfg = json!({ "context": { "brutusModel": "" }, "claudeModel": "claude-opus-5" });
        assert_eq!(resolve_model(&cfg).as_deref(), Some("claude-opus-5"));
    }

    #[test]
    fn the_stamp_depends_only_on_the_text() {
        assert_eq!(prompt_stamp("a"), prompt_stamp("a"));
        assert_ne!(prompt_stamp("a"), prompt_stamp("b"));
        assert_eq!(prompt_stamp(""), "cbf29ce484222325");
    }

    fn plan() -> Plan {
        Plan {
            dir: "/cfg/brutus".into(),
            agents: r#"{"brutus":{}}"#.into(),
            read_dirs: vec!["/w/BUG".into(), "/v".into()],
            resume: Some("6c985ef4-74a7-4bc7-bd29-c402e13526cb".into()),
            model: Some("claude-opus-5-5[1m]".into()),
            watched: Value::Null,
            memory_empty: true,
            dashboard_digest: String::new(),
            memory_digest: String::new(),
            dashboard_rows: Vec::new(),
        }
    }

    #[test]
    fn every_run_carries_the_whole_sandbox() {
        let a = claude_args(&plan());
        for flag in ["--restricted", "--strict-mcp-config", "-p", "--verbose"] {
            assert!(a.contains(&flag.to_string()), "missing {flag}: {a:?}");
        }
        let after = |f: &str| a[a.iter().position(|x| x == f).unwrap() + 1].clone();
        assert_eq!(after("--agent"), "brutus");
        assert_eq!(after("--tools"), "Read,Glob,Grep,Write,Edit,Bash");
        assert_eq!(after("--permission-mode"), "dontAsk");
        assert_eq!(after("--output-format"), "stream-json");
        assert_eq!(after("--settings"), "/cfg/brutus/settings.json");
        assert_eq!(after("--resume"), "6c985ef4-74a7-4bc7-bd29-c402e13526cb");
        assert_eq!(after("--model"), "claude-opus-5-5[1m]");
        let adds: Vec<_> = a.windows(2).filter(|w| w[0] == "--add-dir").map(|w| w[1].clone()).collect();
        assert_eq!(adds, vec!["/w/BUG", "/v"]);
    }

    #[test]
    fn no_resume_and_no_model_mean_no_flag_not_an_empty_one() {
        let mut p = plan();
        p.resume = None;
        p.model = None;
        let a = claude_args(&p);
        assert!(!a.contains(&"--resume".to_string()) && !a.contains(&"--model".to_string()));
    }

    #[test]
    fn the_shell_line_quotes_every_argument_and_never_holds_the_message() {
        let line = shell_line(&plan());
        // exec: the process that Stop and the ceiling kill must be claude itself. zsh execs
        // the last command on its own; bash keeps itself as the parent, so killing the shell
        // left claude running, its pipe open, and the spinner turning.
        assert!(line.starts_with("cd '/cfg/brutus' && exec env AO_HEADLESS=1 claude '--restricted'"), "{line}");
        assert!(line.contains("'claude-opus-5-5[1m]'"), "brackets are a glob to the shell");
        assert!(line.ends_with(" < '/cfg/brutus/message.txt'"), "the message comes from a file, to claude only: {line}");
    }

    #[test]
    fn the_stream_maps_to_init_steps_text_and_done() {
        let l = |s: &str| parse_line(s);
        assert_eq!(l(r#"{"type":"system","subtype":"init","session_id":"abc"}"#),
            vec![Event::Init { session_id: "abc".into() }]);
        assert_eq!(l(r#"{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"…"},{"type":"tool_use","name":"Read","input":{"file_path":"/w/BUG/x/notes.md"}},{"type":"text","text":"Two need you."}]}}"#),
            vec![Event::Step { tool: "Read".into(), target: "/w/BUG/x/notes.md".into() },
                 Event::Text { text: "Two need you.".into() }]);
        assert_eq!(l(r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Grep","input":{"pattern":"retry","path":"/v"}}]}}"#),
            vec![Event::Step { tool: "Grep".into(), target: "retry".into() }]);
        assert_eq!(l(r#"{"type":"result","subtype":"success","is_error":false,"result":"Teal","session_id":"abc"}"#),
            vec![Event::Done { is_error: false, result: "Teal".into() }]);
        assert_eq!(l(r#"{"type":"result","subtype":"error_during_execution","is_error":true,"result":"Not logged in"}"#),
            vec![Event::Done { is_error: true, result: "Not logged in".into() }]);
    }

    // An error result can carry only `errors[]` (error_max_turns does): the panel then
    // showed "Something went wrong." instead of the reason.
    #[test]
    fn an_error_result_without_a_result_field_reports_its_errors() {
        assert_eq!(parse_line(r#"{"type":"result","subtype":"error_max_turns","is_error":true,"errors":["Reached maximum number of turns (8)","second"]}"#),
            vec![Event::Done { is_error: true, result: "Reached maximum number of turns (8)\nsecond".into() }]);
    }

    #[test]
    fn noise_and_a_truncated_line_are_ignored_not_fatal() {
        assert!(parse_line(r#"{"type":"rate_limit_event"}"#).is_empty());
        assert!(parse_line(r#"{"type":"user","message":{"content":[]}}"#).is_empty());
        assert!(parse_line(r#"{"type":"assistant","message":{"con"#).is_empty());
        assert!(parse_line("Welcome to zsh").is_empty());
    }

    #[test]
    fn a_message_is_refused_when_empty_or_over_8000_characters() {
        assert!(check_message("   ").is_err());
        assert!(check_message(&"é".repeat(8001)).is_err());
        assert_eq!(check_message("  hi  ").unwrap(), "hi");
    }

    /// BUSY and CANCELLED are process-wide: the tests that touch them take turns.
    static GLOBALS: Mutex<()> = Mutex::new(());

    #[test]
    fn a_second_run_is_refused_while_one_is_in_flight() {
        let _g = GLOBALS.lock().unwrap_or_else(|e| e.into_inner());
        let first = Busy::acquire().expect("free");
        assert!(Busy::acquire().is_err(), "second acquire must fail");
        drop(first);
        assert!(Busy::acquire().is_ok(), "released on drop");
    }

    /// The one end-to-end check: a real run of the installed claude, with this machine's
    /// config, through exactly the path brutus_ask takes. Ignored by default — it needs a
    /// logged-in claude and costs one run. `cargo test --lib -- --ignored real_run`
    #[test]
    #[ignore = "runs the real claude"]
    fn real_run_answers_from_the_dashboard() {
        let live = vec![serde_json::json!({ "name": "probe-waiting-session", "category": "BUG", "root": "Work",
            "status": "waiting", "notesPath": "/nowhere/notes.md" })];
        let plan = prepare(live, false).expect("prepare");
        let mut events: Vec<serde_json::Value> = Vec::new();
        run(&plan, "Which session is waiting on me? Answer with its name only, written as [[session:name]].",
            |e| events.push(e)).expect("run");
        let kinds: Vec<&str> = events.iter().filter_map(|e| e["kind"].as_str()).collect();
        eprintln!("events: {kinds:?}");
        assert!(events.iter().any(|e| e["kind"] == "step" && e["target"].as_str().unwrap_or("").ends_with("dashboard.md")),
            "he read the dashboard: {events:?}");
        let text: String = events.iter().filter(|e| e["kind"] == "text").filter_map(|e| e["text"].as_str()).collect();
        assert!(text.contains("[[session:probe-waiting-session]]"), "answer: {text}");
        assert!(events.iter().any(|e| e["kind"] == "done" && e["is_error"] == false));
    }

    /// The same path with a conversation claude no longer has: the question still gets an
    /// answer, from a new conversation. `cargo test --lib -- --ignored real_run`
    #[test]
    #[ignore = "runs the real claude"]
    fn real_run_recovers_from_a_lost_conversation() {
        let mut plan = prepare(Vec::new(), false).expect("prepare");
        plan.resume = Some("1b0c8e0e-2f4a-4c55-9a1e-3d2f5e6a7b8c".into());
        let mut events: Vec<serde_json::Value> = Vec::new();
        let mut forgot = false;
        ask(plan, |p| run(p, "Reply with the single word: pong", |e| events.push(e)), || forgot = true).expect("ask");
        assert!(forgot, "the lost conversation is forgotten");
        assert!(!events.iter().any(|e| e["kind"] == "error"), "no error reaches the panel: {events:?}");
        assert!(events.iter().any(|e| e["kind"] == "done" && e["is_error"] == false), "{events:?}");
    }

    // Shipped: Stop killed claude with SIGKILL, which fell into the "exited with a status"
    // arm and blamed the install: "Is Claude Code installed and logged in?".
    #[test]
    fn the_end_message_names_the_real_reason() {
        use std::os::unix::process::ExitStatusExt;
        let killed = std::process::ExitStatus::from_raw(9);
        let failed = std::process::ExitStatus::from_raw(1 << 8);
        let ok = std::process::ExitStatus::from_raw(0);
        assert_eq!(end_message(true, false, Some(killed)), "Stopped.");
        assert!(end_message(false, true, Some(killed)).contains("3 minutes"));
        assert!(end_message(false, false, Some(failed)).contains("logged in"));
        assert!(end_message(false, false, Some(ok)).contains("without answering"));
    }

    // Shipped: a watcher left from run N could see run N+1's child in the shared slot and
    // kill it on N's clock. A watcher now acts only on the run it was started for.
    #[test]
    fn a_watcher_acts_only_on_its_own_run() {
        let t = Duration::from_secs(180);
        assert_eq!(watch(7, Some(8), Duration::from_secs(500), t), Watch::Exit, "another run's child: leave it");
        assert_eq!(watch(7, None, Duration::from_secs(500), t), Watch::Exit, "run over");
        assert_eq!(watch(7, Some(7), Duration::from_secs(10), t), Watch::Wait);
        assert_eq!(watch(7, Some(7), Duration::from_secs(181), t), Watch::Kill);
    }

    // Shipped: when neither date form worked, the cutoff fell back to "0000-00-00" and the
    // dashboard listed every closed session ever.
    #[test]
    fn the_cutoff_is_computed_in_rust_across_months_years_and_leap_days() {
        assert_eq!(days_before("2026-09-24", 14).as_deref(), Some("2026-09-10"));
        assert_eq!(days_before("2024-03-01", 14).as_deref(), Some("2024-02-16"));
        assert_eq!(days_before("2024-03-01", 1).as_deref(), Some("2024-02-29"));
        assert_eq!(days_before("2026-01-05", 14).as_deref(), Some("2025-12-22"));
        assert_eq!(days_before("not a date", 14), None);
        let c = cutoff_date(None);
        assert!(c.len() == 10 && c.as_str() > "2020-01-01", "from the clock: {c}");
    }

    // Shipped: an unreadable memory file showed "0 memories", and a failed conversation
    // write was dropped in silence, so the next message started a new conversation.
    #[test]
    fn an_unreadable_memory_file_is_not_zero_memories() {
        use std::io::{Error, ErrorKind};
        assert_eq!(memory_count_value(Ok("- a\n- b\n".into())), json!(2));
        assert_eq!(memory_count_value(Err(Error::from(ErrorKind::NotFound))), json!(0), "no file yet: nothing remembered");
        assert_eq!(memory_count_value(Err(Error::from(ErrorKind::PermissionDenied))), Value::Null);
    }

    #[test]
    fn a_failed_conversation_write_is_reported() {
        assert!(write_conversation_at(std::path::Path::new("/nonexistent-ao-dir/conversation.json"), "abc", false).is_err());
    }

    // Shipped: the message went on the stdin of `$SHELL -ilc`, so an rc file that reads
    // stdin swallowed it and claude got an empty question. The rc here does exactly that,
    // and a stand-in claude answers with whatever it received on stdin.
    #[test]
    fn a_shell_rc_that_reads_stdin_cannot_swallow_the_message() {
        let _g = GLOBALS.lock().unwrap_or_else(|e| e.into_inner());
        use std::os::unix::fs::PermissionsExt;
        let Some(zsh) = ["/bin/zsh", "/usr/bin/zsh"].into_iter().find(|z| std::path::Path::new(z).exists()) else { return };
        let t = std::env::temp_dir().join(format!("ao-brutus-rc-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&t);
        for d in ["bin", "zd", "brutus"] {
            std::fs::create_dir_all(t.join(d)).unwrap();
        }
        let t = std::fs::canonicalize(&t).unwrap();
        let script = |path: std::path::PathBuf, body: String| {
            std::fs::write(&path, body).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        };
        script(t.join("bin/claude"), "#!/bin/sh\nmsg=$(cat)\nprintf '{\"type\":\"result\",\"is_error\":false,\"result\":\"%s\"}\\n' \"$msg\"\n".into());
        std::fs::write(t.join("zd/.zshrc"), format!("path=({}/bin $path)\nread -t 1 _swallow\n", t.display())).unwrap();
        script(t.join("shell"), format!("#!/bin/sh\nZDOTDIR={}/zd exec {zsh} \"$@\"\n", t.display()));
        let mut p = plan();
        p.dir = t.join("brutus").to_string_lossy().into_owned();
        let mut events: Vec<Value> = Vec::new();
        run_in(&t.join("shell").to_string_lossy(), &p, "hello brutus", |e| events.push(e)).expect("run");
        let _ = std::fs::remove_dir_all(&t);
        assert!(events.iter().any(|e| e["kind"] == "done" && e["result"] == "hello brutus"), "{events:?}");
    }

    // Shipped: Stop pressed while Brutus was still preparing (no child yet) or between
    // the two runs of a pruned-conversation retry did nothing, and the run went ahead.
    #[test]
    fn a_stop_requested_before_the_child_exists_ends_the_run_unstarted() {
        let _g = GLOBALS.lock().unwrap_or_else(|e| e.into_inner());
        let busy = Busy::acquire().expect("free");
        assert!(brutus_cancel(), "a Stop during a run is received even with no child yet");
        let mut events: Vec<Value> = Vec::new();
        // A shell that does not exist: if the run got as far as spawning, this is an Err.
        let r = run_in("/nonexistent/shell", &plan(), "hi", |e| events.push(e));
        assert_eq!(r, Ok(false));
        assert_eq!(events, vec![json!({ "kind": "error", "message": "Stopped." })]);
        drop(busy);
        let next = Busy::acquire().expect("free");
        assert!(!CANCELLED.load(Ordering::SeqCst), "the next run starts un-cancelled");
        drop(next);
    }

    #[test]
    fn events_serialise_with_a_kind_tag() {
        let v = serde_json::to_value(Event::Step { tool: "Read".into(), target: "/n".into() }).unwrap();
        assert_eq!(v, serde_json::json!({ "kind": "step", "tool": "Read", "target": "/n" }));
    }

    #[test]
    fn a_resume_of_a_conversation_claude_no_longer_has_is_recognised() {
        // Captured from claude 2026-09-23 with a random id: no init, exit 1, this line.
        let gone = r#"{"type":"result","subtype":"error_during_execution","is_error":true,"num_turns":0,"session_id":"1b0c8e0e-2f4a-4c55-9a1e-3d2f5e6a7b8c","errors":["No conversation found with session ID: 1b0c8e0e-2f4a-4c55-9a1e-3d2f5e6a7b8c"]}"#;
        assert!(missing_conversation(gone));
        assert!(!missing_conversation(r#"{"type":"result","is_error":true,"result":"Not logged in"}"#));
        assert!(!missing_conversation(r#"{"type":"system","subtype":"init","session_id":"a"}"#));
    }

    #[test]
    fn a_retried_conversation_is_told_to_read_memory_again() {
        let mut p = plan();
        p.memory_empty = false;
        p.dashboard_digest = "d".into();
        p.memory_digest = "m".into();
        p.watched = json!({
            "dashboard.md": { "digest": "d", "read": true },
            "memory.md": { "digest": "m", "read": true }
        });
        let mut notes = Vec::new();
        ask(p, |plan| {
            notes.push(note_for(plan));
            Ok(notes.len() == 1)
        }, || {}).unwrap();
        assert!(notes[0].contains("unchanged"), "{}", notes[0]);
        assert!(!notes[1].contains("unchanged"), "the fresh conversation must re-read: {}", notes[1]);
        assert!(notes[1].contains("Read memory.md once"), "{}", notes[1]);
        assert!(notes[1].contains("Read it before answering"), "{}", notes[1]);
    }

    #[test]
    fn a_status_only_dashboard_change_is_a_short_note_not_a_reread() {
        let prev = vec![DashRow { name: "checkout".into(), status: "idle".into(), last: "10:00".into(), notes: "/n".into() }];
        let now = vec![DashRow { name: "checkout".into(), status: "waiting".into(), last: "10:05".into(), notes: "/n".into() }];
        let note = dashboard_delta(&prev, &now).unwrap();
        assert!(note.contains("idle → waiting"), "{note}");
        assert!(note.contains("Do not re-read"));
        let added = vec![DashRow { name: "other".into(), status: "idle".into(), last: "".into(), notes: "/o".into() }];
        assert!(dashboard_delta(&prev, &added).is_none(), "a new session is a full read");
    }

    #[test]
    fn a_full_read_of_his_own_files_counts_only_after_a_successful_result() {
        let dir = std::path::Path::new("/cfg/brutus");
        let dash = r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"Read","input":{"file_path":"/cfg/brutus/dashboard.md"}}]}}"#;
        let other = r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t2","name":"Read","input":{"file_path":"/vault/project/memory.md"}}]}}"#;
        let partial = r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t3","name":"Read","input":{"file_path":"/cfg/brutus/memory.md","offset":10}}]}}"#;
        let ok = r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1","is_error":false,"content":"x"}]}}"#;
        let failed = r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1","is_error":true,"content":"too large"}]}}"#;
        let success = r#"{"type":"result","is_error":false,"result":"ok"}"#;
        let mut w = ReadWatch::default();
        for line in [dash, other, partial, ok, success] {
            observe_read(&mut w, line, dir);
        }
        assert_eq!(w.kept(), vec!["dashboard.md"]);

        let mut w = ReadWatch::default();
        observe_read(&mut w, dash, dir);
        observe_read(&mut w, failed, dir);
        observe_read(&mut w, success, dir);
        assert!(w.kept().is_empty(), "an errored read is not a read");

        let mut w = ReadWatch::default();
        observe_read(&mut w, dash, dir);
        observe_read(&mut w, ok, dir);
        observe_read(&mut w, r#"{"type":"result","is_error":true,"result":"no"}"#, dir);
        assert!(w.kept().is_empty(), "a failed run does not record the read");
    }

    #[test]
    fn a_lost_conversation_is_forgotten_and_the_question_asked_once_afresh() {
        let mut seen: Vec<Option<String>> = Vec::new();
        let mut forgot = 0;
        ask(plan(), |p| { seen.push(p.resume.clone()); Ok(p.resume.is_some()) }, || forgot += 1).unwrap();
        assert_eq!(seen, vec![Some("6c985ef4-74a7-4bc7-bd29-c402e13526cb".into()), None]);
        assert_eq!(forgot, 1);

        // A fresh run is never retried, whatever it reports.
        let (mut runs, mut p) = (0, plan());
        p.resume = None;
        ask(p, |_| { runs += 1; Ok(true) }, || panic!("nothing to forget")).unwrap();
        assert_eq!(runs, 1);
    }
}
