//! Read-only projection of ~/.claude (port of data/reader.js).
//! Running sessions (sessions/*.json + active-sessions.json) + historical
//! sessions (notes.md scan). Transcript-derived fields come with the terminal pass.
use crate::config::home;
use crate::git;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::{SystemTime};

// Transcript fold cache, keyed by sessionId and validated by the file's (len, mtime).
// The poll re-reads transcripts every 5s; for idle/historical sessions the file is
// unchanged so this returns the cached fold (and skips the projects-dir scan too).
// A running session appends, so its (len/mtime) changes: the fold then goes on from the
// offset it had reached (the last field), instead of reading the whole file again — a busy
// session with a 300 MB transcript otherwise cost ~0.6 s on every poll.
type TranscriptEntry = (PathBuf, u64, Option<SystemTime>, Transcript, u64);
// Read back from disk at the first use, so a launch does not fold every transcript again
// (1.3 s for 737 MB); each entry is still checked against the file's (len, mtime) before use.
static TRANSCRIPT_CACHE: LazyLock<Mutex<HashMap<String, TranscriptEntry>>> =
    LazyLock::new(|| Mutex::new(load_folds(&folds_path())));
// Set when a fold changes the cache; the next poll writes it, at most every FOLDS_SAVE_EVERY.
static FOLDS_DIRTY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static FOLDS_SAVED_AT: Mutex<Option<std::time::Instant>> = Mutex::new(None);
const FOLDS_SAVE_EVERY: std::time::Duration = std::time::Duration::from_secs(30);

fn folds_path() -> PathBuf {
    crate::config::config_dir().join("transcript-folds.json")
}

/// The cached folds on disk; an absent or damaged file is an empty cache.
fn load_folds(path: &Path) -> HashMap<String, TranscriptEntry> {
    fs::read_to_string(path).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
}

fn save_folds(path: &Path, map: &HashMap<String, TranscriptEntry>) -> Result<(), String> {
    let body = serde_json::to_string(map).map_err(|e| e.to_string())?;
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    crate::atomic_write(path, &body)
}

/// Write the folds if they changed and the last write is old enough. Called at the end of a
/// poll, never while the cache lock is held.
fn flush_folds() {
    use std::sync::atomic::Ordering;
    if !FOLDS_DIRTY.load(Ordering::Relaxed) {
        return;
    }
    {
        let mut at = FOLDS_SAVED_AT.lock().unwrap();
        if at.is_some_and(|t| t.elapsed() < FOLDS_SAVE_EVERY) {
            return;
        }
        *at = Some(std::time::Instant::now());
    }
    FOLDS_DIRTY.store(false, Ordering::Relaxed);
    let snapshot = TRANSCRIPT_CACHE.lock().unwrap().clone();
    if save_folds(&folds_path(), &snapshot).is_err() {
        FOLDS_DIRTY.store(true, Ordering::Relaxed);
    }
}

use crate::{is_safe_slug, is_valid_session_id};

/// A `~/.claude/sessions/<pid>.json`, parsed. Only the leading object counts: Claude Code
/// has been seen rewriting one shorter without truncating it, leaving a stray `}` behind,
/// and a strict parse then dropped a live session from the board, greyed out.
pub(crate) fn parse_pidfile(text: &str) -> Option<Value> {
    let d: Value = serde_json::Deserializer::from_str(text).into_iter::<Value>().next()?.ok()?;
    d.is_object().then_some(d)
}

pub(crate) fn read_pidfile(path: &Path) -> Option<Value> {
    parse_pidfile(&fs::read_to_string(path).ok()?)
}

/// Whether `pid` is a running Claude Code process. A pidfile left by a crash names a pid
/// the kernel reuses after a reboot, and a reused pid owned by root answers EPERM, so an
/// answer to kill(pid, 0) alone made dead sessions read as Running and their pidfiles
/// impossible to clean. The process must also be named `claude` or `node` by `ps`.
pub(crate) fn alive(pid: i64) -> bool {
    // The pid comes from a sessions/*.json written by another process — clamp it to
    // pid_t's range before the cast. An oversized value would wrap negative, and
    // kill(-pgid, 0) queries a whole PROCESS GROUP: a dead session could then read
    // as alive because some unrelated group member answered.
    if pid <= 0 || pid > libc::pid_t::MAX as i64 {
        return false;
    }
    // kill(pid, 0) is the cheap negative: a pid nobody holds costs no `ps` spawn, which
    // matters because the board polls every pidfile every few seconds.
    let exists = unsafe {
        libc::kill(pid as libc::pid_t, 0) == 0
            || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    };
    let mut seen = IDENTITY.lock().unwrap_or_else(|e| e.into_inner());
    remember_identity(&mut seen, pid, exists, || identify(pid))
}

/// A pid's identity, asked once while it lives. The poll runs every few seconds over
/// every pidfile, and a `ps` spawn per live session per poll adds up; a process does not
/// change what it is while it runs. A pid that is gone is dropped, so the kernel handing
/// the number to someone else later gets asked afresh.
static IDENTITY: LazyLock<Mutex<HashMap<i64, bool>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

pub(crate) fn remember_identity(
    seen: &mut HashMap<i64, bool>,
    pid: i64,
    exists: bool,
    identify: impl FnOnce() -> bool,
) -> bool {
    if !exists {
        seen.remove(&pid);
        return false;
    }
    *seen.entry(pid).or_insert_with(identify)
}

fn identify(pid: i64) -> bool {
    let ps = |field: &str| {
        std::process::Command::new("ps")
            .args(["-o", field, "-p", &pid.to_string()])
            .stderr(std::process::Stdio::null())
            .output()
            .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_string())
    };
    match ps("comm=") {
        // `ps` exits non-zero with no output when the pid vanished in between.
        Ok(comm) if comm.is_empty() => false,
        Ok(comm) if is_session_comm(&comm) => true,
        // Linux reports the kernel task name, which for the native installer is the
        // version-named binary alone (`2.1.278`); its command line still starts `claude`.
        Ok(comm) => is_session_process(&comm, &ps("args=").unwrap_or_default()),
        // No `ps` to ask: nothing better than the signal check is available.
        Err(_) => true,
    }
}

/// Whether a `ps -o comm=` value names Claude Code. macOS reports the launch path or a
/// retitled name (`claude`, `…/bin/claude`, `claude bg-pty-host`), and the native
/// installer's binary is named for its version (`…/claude/versions/2.1.278`). An npm
/// install runs as `node`.
pub(crate) fn is_session_comm(comm: &str) -> bool {
    let comm = comm.trim();
    if comm.contains("/claude/versions/") {
        return true;
    }
    let head = comm.split_whitespace().next().unwrap_or("");
    matches!(head.rsplit('/').next(), Some("claude" | "node"))
}

/// [`is_session_comm`] with the command line as a second chance, for a `comm` that is
/// only the binary's version-named basename. A bare version is not trusted on its own.
pub(crate) fn is_session_process(comm: &str, args: &str) -> bool {
    if is_session_comm(comm) {
        return true;
    }
    let version_named = !comm.is_empty() && comm.chars().all(|c| c.is_ascii_digit() || c == '.');
    version_named && is_session_comm(args.split_whitespace().next().unwrap_or(""))
}

/// Fields pulled from a session's transcript (jsonl). The transcript is the
/// source of truth for where a session actually works + its branch + last reply.
#[derive(Default, Clone, serde::Serialize, serde::Deserialize)]
struct Transcript {
    git_branch: Option<String>,
    pr_link: Option<String>,
    // Every GitHub PR URL pasted into the conversation (with duplicates, so the
    // picker can break ties by frequency). REVIEW sessions get their PR link from
    // here when the frontmatter has none — you paste it to ask Claude to review.
    pr_urls: Vec<String>,
    last_activity: Option<String>,
    last_activity_at: Option<String>,
    // Last cwd seen — where the session was working most recently (used for the
    // live git branch/worktree on running sessions).
    cwd: Option<String>,
    // First cwd seen — the directory `claude` was launched from. Claude Code keys
    // `--resume` by this directory, so it's what a resume must cd into (a session
    // that cd'd into a subdir mid-run still resumes from its launch dir).
    launch_cwd: Option<String>,
    // Whether the transcript .jsonl was actually found+read. A closed/archived
    // session whose transcript was deleted/rotated CANNOT be `--resume`d (the
    // conversation no longer exists anywhere) — only `/ao:restart-session`ed from notes.
    found: bool,
    // Last-modified time of the transcript file — used to detect a session that was
    // reopened (resumed) and worked on after its last /ao:close-session (transcript touched on a
    // later day) → reclassify closed → stale.
    mtime: Option<SystemTime>,
    // Set when Claude Code moved this conversation into another one (its last line is
    // `{"type":"continued-in","continuedInSessionId":…}`). This transcript is then finished
    // and the process behind it is parked — everything live belongs to the session named here.
    continued_in: Option<String>,
}

/// Parse ~/.claude/active-sessions.json (the skills' session registry). `{}` when
/// absent or unparseable — every consumer treats the registry as best-effort. The one
/// place the file is read+parsed (it was inlined four times, incl. once per notes.md
/// inside the poll scan).
pub(crate) fn load_active_sessions() -> Value {
    fs::read_to_string(home().join(".claude").join("active-sessions.json"))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_else(|| json!({}))
}

/// All GitHub PR URLs in raw transcript text (with duplicates, so the picker can use
/// frequency). Scans for the `https://github.com/` needle + validates the `/pull/<n>`
/// shape — the user pastes the PR link when asking Claude to review it.
fn extract_pr_urls(text: &str) -> Vec<String> {
    const NEEDLE: &str = "https://github.com/";
    let mut out = Vec::new();
    let mut from = 0;
    while let Some(rel) = text[from..].find(NEEDLE) {
        let start = from + rel;
        let tail = &text[start..];
        let end = tail
            .find(|c: char| {
                c.is_whitespace()
                    || matches!(c, '"' | '\'' | '\\' | '(' | ')' | '[' | ']' | '{' | '}' | '<' | '>' | '|' | '`')
            })
            .unwrap_or(tail.len());
        let url = tail[..end].trim_end_matches(['.', ',', ';', ':', '!']);
        if pull_number(url).is_some() {
            out.push(url.to_string());
        }
        from = start + NEEDLE.len();
    }
    out
}

/// The PR number of a `…/pull/<n>…` URL (leading digits after `/pull/`), if any.
fn pull_number(url: &str) -> Option<&str> {
    let after = url.split("/pull/").nth(1)?;
    let end = after.find(|c: char| !c.is_ascii_digit()).unwrap_or(after.len());
    (end > 0).then_some(&after[..end])
}

/// True if `n` appears as a standalone number in `name` ("(PR 35)" matches "35",
/// not "350").
fn name_has_number(name: &str, n: &str) -> bool {
    name.split(|c: char| !c.is_ascii_digit()).any(|tok| tok == n)
}

/// Pick a session's PR URL: prefer one whose number also appears in the name (so the
/// reviewed PR wins over others mentioned in the conversation), else most frequent.
fn pick_pr_url(urls: &[String], name: &str) -> Option<String> {
    for u in urls {
        if pull_number(u).is_some_and(|n| name_has_number(name, n)) {
            return Some(u.clone());
        }
    }
    let mut best: Option<(&String, usize)> = None;
    for u in urls {
        let c = urls.iter().filter(|x| x.as_str() == u.as_str()).count();
        if best.as_ref().is_none_or(|(_, bc)| c > *bc) {
            best = Some((u, c));
        }
    }
    best.map(|(u, _)| u.clone())
}

/// Read ~/.claude/projects/*/<sid>.jsonl (located by scanning project dirs, which
/// avoids the lossy cwd→folder encoding) and fold the events into the last seen
/// gitBranch / prLink / cwd and the last assistant text.
fn read_transcript(sid: &str) -> Transcript {
    // Allowlist the sid before it builds a file path (`{sid}.jsonl`). Most callers
    // already validate, but get_sessions() folds the sid straight from a
    // sessions/*.json written by another process — a `..`-laden sid would otherwise
    // let read_dir + join escape ~/.claude/projects. Guarding here covers every caller
    // in one place (matches resolve_session_cwd / resolve_slug_cwd).
    if !is_valid_session_id(sid) {
        return Transcript::default();
    }
    // Cache hit: cached path still exists and its (len, mtime) is unchanged. This
    // also skips the projects-dir scan below.
    let cached = TRANSCRIPT_CACHE.lock().unwrap().get(sid).cloned();
    if let Some((path, len, mtime, tr, folded)) = cached {
        if let Ok(meta) = fs::metadata(&path) {
            if meta.len() == len && meta.modified().ok() == mtime {
                return tr;
            }
            // Grown (or rewritten): fold_file goes on from `folded`, or starts over if the
            // file is now shorter than what was folded.
            if let Some((folded, t)) = fold_file(&path, Some((folded, tr))) {
                return remember(sid, path, folded, t);
            }
        }
    }

    let t = Transcript::default();
    // KNOWN OVERHEAD (audit, deferred): a miss below is not cached, so every poll
    // re-runs this read_dir + per-subdir stat for each sid whose .jsonl is gone
    // (rotated/deleted historical sessions). Measured cost is small (one dir scan,
    // VFS-cached), so it's left as-is. If it ever matters, the fix is a per-poll
    // sid→path index built once (one read_dir, one pass) — NOT a TTL negative cache,
    // which would hide a transcript that appears mid-session for up to the TTL.
    let projects = home().join(".claude").join("projects");
    let dirs = match fs::read_dir(&projects) {
        Ok(d) => d,
        Err(_) => return t,
    };
    let mut path = None;
    for d in dirs.flatten() {
        let p = d.path().join(format!("{sid}.jsonl"));
        if p.is_file() {
            path = Some(p);
            break;
        }
    }
    let path = match path {
        Some(p) => p,
        None => return t,
    };
    match fold_file(&path, None) {
        Some((folded, t)) => remember(sid, path, folded, t),
        None => t,
    }
}

/// Cache a fold, keyed by the file's current (len, mtime), with the offset it reached.
fn remember(sid: &str, path: PathBuf, folded: u64, mut t: Transcript) -> Transcript {
    let meta = fs::metadata(&path).ok();
    let len = meta.as_ref().map(|m| m.len()).unwrap_or(0);
    let mtime = meta.and_then(|m| m.modified().ok());
    t.mtime = mtime;
    TRANSCRIPT_CACHE.lock().unwrap().insert(sid.to_string(), (path, len, mtime, t.clone(), folded));
    FOLDS_DIRTY.store(true, std::sync::atomic::Ordering::Relaxed);
    t
}

/// Fold a transcript from `prev`'s offset on (from the start without one, or when the file is
/// now shorter than that offset), returning the offset reached and the fold. Only whole lines
/// are folded: a line still being written is left for the next call. A last line with no
/// newline is folded when it already parses, and the offset then covers it.
fn fold_file(path: &std::path::Path, prev: Option<(u64, Transcript)>) -> Option<(u64, Transcript)> {
    use std::io::{Read, Seek, SeekFrom};
    let mut f = fs::File::open(path).ok()?;
    let len = f.metadata().ok()?.len();
    let (start, mut t) = match prev {
        Some((off, t)) if off <= len => (off, t),
        _ => (0, Transcript::default()),
    };
    f.seek(SeekFrom::Start(start)).ok()?;
    let mut buf = Vec::new();
    f.read_to_end(&mut buf).ok()?;
    let whole = buf.iter().rposition(|&b| b == b'\n').map(|i| i + 1).unwrap_or(0);
    let tail = &buf[whole..];
    let tail_parses = !tail.is_empty() && serde_json::from_slice::<Value>(tail).is_ok();
    let upto = if tail_parses { buf.len() } else { whole };
    let content = String::from_utf8_lossy(&buf[..upto]);
    t.found = true;
    fold_lines(&mut t, &content);
    Some((start + upto as u64, t))
}

/// Fold transcript lines into `t`, in order: the last value of each field wins, the first cwd
/// is the launch dir, and PR links accumulate.
fn fold_lines(t: &mut Transcript, content: &str) {
    t.pr_urls.extend(extract_pr_urls(content));
    for line in content.lines() {
        if line.is_empty() {
            continue;
        }
        let ev: Value = match serde_json::from_str(line) {
            Ok(v) => v,
            Err(_) => continue,
        };
        if let Some(b) = ev.get("gitBranch").and_then(Value::as_str) {
            t.git_branch = Some(b.to_string());
        }
        if let Some(pr) = ev.get("prLink").and_then(Value::as_str) {
            t.pr_link = Some(pr.to_string());
        }
        if let Some(c) = ev.get("cwd").and_then(Value::as_str) {
            if t.launch_cwd.is_none() {
                t.launch_cwd = Some(c.to_string()); // first = launch dir (resume key)
            }
            t.cwd = Some(c.to_string()); // last = current work dir (git info)
        }
        if ev.get("type").and_then(Value::as_str) == Some("continued-in") {
            t.continued_in = ev
                .get("continuedInSessionId")
                .and_then(Value::as_str)
                .map(str::to_string);
        }
        if ev.get("type").and_then(Value::as_str) == Some("assistant") {
            // Collect all text blocks from this assistant message
            let blocks: Vec<&str> = ev
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter(|c| c.get("type").and_then(Value::as_str) == Some("text"))
                        .filter_map(|c| c.get("text").and_then(Value::as_str))
                        .collect()
                })
                .unwrap_or_default();
            // Extract the last meaningful block (not the first), cleaning markdown
            if let Some(last_block) = extract_last_activity_block(&blocks) {
                t.last_activity = Some(last_block.chars().take(200).collect());
                t.last_activity_at = ev.get("timestamp").and_then(Value::as_str).map(String::from);
            }
        }
    }
}

/// The directory `claude` was launched from for a session — what `--resume` and
/// `/ao:restart-session` must cd into (Claude Code keys resume by launch dir). Mirrors the
/// Electron resolveSessionCwd (which returned the transcript's first cwd).
pub fn resolve_session_cwd(sid: &str) -> Option<String> {
    if !is_valid_session_id(sid) {
        return None;
    }
    read_transcript(sid).launch_cwd
}

/// Fall-back launch dir for a slug when its transcript cwd is gone (closed/archived
/// sessions usually have no live transcript): find its `notes.md` under a configured
/// scanDir and return that SPACE's root — the scanDir base's parent, i.e. `<space>` in
/// `<space>/<CATEGORY>/<slug>`. So a Work session restarts in Work, not in $HOME.
pub fn resolve_slug_cwd(slug: &str) -> Option<String> {
    let (notes, base) = slug_notes(slug)?;
    restart_dir(&notes, &base)
}

/// The notes.md of the session folder `slug` under a configured category, and that base.
fn slug_notes(slug: &str) -> Option<(PathBuf, PathBuf)> {
    if !is_safe_slug(slug) {
        return None;
    }
    let cfg = crate::config::load();
    let dirs = cfg.get("scanDirs").and_then(Value::as_array)?;
    for sd in dirs {
        let base = match sd.get("base").and_then(Value::as_str) {
            Some(b) => b,
            None => continue,
        };
        let notes = std::path::Path::new(base).join(slug).join("notes.md");
        if notes.is_file() {
            return Some((notes, PathBuf::from(base)));
        }
    }
    None
}

pub(crate) fn notes_for_slug(slug: &str) -> Option<PathBuf> {
    slug_notes(slug).map(|(n, _)| n)
}

/// Where a session restarted from its notes opens: the Start-in folder they record, else
/// the space root (the category folder's parent).
fn restart_dir(notes: &std::path::Path, base: &std::path::Path) -> Option<String> {
    let start_in = fs::read_to_string(notes).ok().and_then(|c| parse_frontmatter(&c).get("start_in").cloned());
    session_dir(start_in.as_deref(), None, base.parent().map(|p| p.to_string_lossy().into_owned()))
}

/// Claude Code prepends machine context to the first user turn — skill bodies,
/// slash-command echoes, system reminders, CLAUDE.md dumps, tool results. None of
/// those make a useful session title, so skip them and take the first genuine prompt.
fn is_title_noise(s: &str) -> bool {
    let t = s.trim_start();
    t.is_empty()
        || t.starts_with('<') // <command-name> / <system-reminder> / <local-command-stdout> …
        || t.starts_with("Caveat:")
        || t.starts_with("Base directory for this skill")
        || t.starts_with("Contents of ")
        || t.to_lowercase().contains("system-reminder")
        // Injected by the harness, not typed by anyone: a resumed session opens with the
        // first, and an interrupted turn leaves the second. Both were being taken as the
        // session's title, which is how a real session came to be listed as
        // "Continue from where you left off."
        || t.starts_with("Continue from where you left off")
        || t.starts_with("[Request interrupted")
}

/// A transcript's title + launch dir + whether to skip it. The title is the first
/// genuine user prompt (past the injected noise above); `skip` is set for transcripts
/// that aren't real interactive sessions — slash-command / skill one-off runs (the
/// first user turn carries `<command-name>` markup) and sub-agent sidechains. Iterator-
/// based + early-return so we don't load a huge .jsonl just for the header.
fn discover_meta_lines<I: Iterator<Item = String>>(lines: I) -> (Option<String>, Option<String>, bool) {
    let mut title: Option<String> = None;
    let mut cwd: Option<String> = None;
    let mut skip = false;
    let mut opened_by_command = false;
    let mut seen_user = false;
    for line in lines {
        if line.is_empty() {
            continue;
        }
        let ev: Value = match serde_json::from_str(&line) {
            Ok(v) => v,
            Err(_) => continue,
        };
        if ev.get("isSidechain").and_then(Value::as_bool) == Some(true) {
            skip = true; // sub-agent transcript, not a user session
        }
        if cwd.is_none() {
            if let Some(c) = ev.get("cwd").and_then(Value::as_str) {
                cwd = Some(c.to_string());
            }
        }
        if ev.get("type").and_then(Value::as_str) == Some("user") {
            let content = ev.get("message").and_then(|m| m.get("content"));
            // A user turn can be a string or an array of blocks; the real prompt may
            // sit AFTER an injected block, so scan all text for the first non-noise one.
            let texts: Vec<&str> = match content {
                Some(Value::String(s)) => vec![s.as_str()],
                Some(Value::Array(arr)) => arr
                    .iter()
                    .filter(|c| c.get("type").and_then(Value::as_str) == Some("text"))
                    .filter_map(|c| c.get("text").and_then(Value::as_str))
                    .collect(),
                _ => Vec::new(),
            };
            // A command in the first turn means the session was OPENED by a skill — which
            // is true of every `/ao:start-session` as much as of a headless `/ao:sync-refs` run.
            // It is not on its own a reason to hide it; what separates an automation run
            // from a session is whether a person went on to type in it, which the title
            // below answers. Remember it and decide at the end.
            if !seen_user {
                seen_user = true;
                if texts.iter().any(|t| t.contains("<command-name>") || t.contains("<command-message>")) {
                    opened_by_command = true;
                }
                // A turn 0.21.0's headless collab ran (`claude -p`), not a session.
                if texts.iter().any(|t| t.contains(LEGACY_COLLAB_TURN_MARK)) {
                    skip = true;
                }
            }
            if title.is_none() {
                if let Some(t) = texts.into_iter().map(str::trim).find(|t| !is_title_noise(t)) {
                    title = Some(t.chars().take(100).collect());
                }
            }
        }
        if title.is_some() && cwd.is_some() && seen_user {
            break;
        }
    }
    // A skill-opened transcript with no human prompt in it is an automation run — the Sync
    // button's `/ao:sync-refs`, a scheduled job. One WITH a prompt is a session someone worked
    // in, whatever command opened it.
    if opened_by_command && title.is_none() {
        skip = true;
    }
    (title, cwd, skip)
}

fn discover_meta(path: &std::path::Path) -> (Option<String>, Option<String>, bool) {
    use std::io::{BufRead, BufReader};
    match fs::File::open(path) {
        Ok(f) => discover_meta_lines(BufReader::new(f).lines().map_while(Result::ok)),
        Err(_) => (None, None, false),
    }
}

/// sessionIds the app already manages — registered in active-sessions.json OR carried
/// in a notes.md frontmatter under the configured roots (covers running/closed/archived).
/// Used to exclude already-managed transcripts from the import picker.
fn managed_session_ids() -> HashSet<String> {
    let mut ids = HashSet::new();
    if let Value::Object(m) = load_active_sessions() {
        ids.extend(m.into_iter().map(|(k, _)| k));
    }
    let cfg = crate::config::load();
    if let Some(dirs) = cfg.get("scanDirs").and_then(Value::as_array) {
        for sd in dirs {
            let base = match sd.get("base").and_then(Value::as_str) {
                Some(b) => b,
                None => continue,
            };
            if let Ok(entries) = fs::read_dir(base) {
                for e in entries.flatten() {
                    if let Ok(c) = fs::read_to_string(e.path().join("notes.md")) {
                        if let Some(sid) = parse_frontmatter(&c).get("session_id") {
                            ids.insert(sid.clone());
                        }
                    }
                }
            }
        }
    }
    ids
}

/// One candidate transcript for `discover_sessions`: (mtime, sessionId, title, cwd, skip).
/// Named because the tuple repeats three times and clippy's type_complexity (an error
/// under CI's `-D warnings`) rightly objects to spelling it out.
type UnmanagedRow = (u64, String, Option<String>, Option<String>, bool);


/// Every surviving row, newest first — the shared core of the capped and paginated views.
fn sorted_unmanaged(
    rows: Vec<UnmanagedRow>,
    managed: &std::collections::HashSet<String>,
) -> Vec<Value> {
    let mut kept: Vec<(u64, Value)> = rows
        .into_iter()
        .filter(|(_, sid, _, cwd, skip)| {
            !skip
                && !managed.contains(sid)
                // His runs are Claude Code transcripts too; they are not sessions to import.
                && !cwd.as_deref().is_some_and(crate::brutus_home::is_brutus_cwd)
        })
        .map(|(mtime, sid, title, cwd, _)| {
            (mtime, json!({ "sessionId": sid, "title": title, "cwd": cwd, "mtime": mtime }))
        })
        .collect();
    kept.sort_by_key(|(mtime, _)| std::cmp::Reverse(*mtime));
    kept.into_iter().map(|(_, v)| v).collect()
}

/// One page of unmanaged sessions plus the FULL count, so the caller knows whether a
/// "load more" is worth offering without fetching everything. An offset past the end
/// yields an empty page rather than an error.
fn select_unmanaged_page(
    rows: Vec<UnmanagedRow>,
    managed: &std::collections::HashSet<String>,
    limit: usize,
    offset: usize,
) -> Value {
    // Report what was left out, not just what is shown. Someone who counts their
    // transcripts and sees a smaller number in the wizard has no way to tell a filter from
    // a cap, and will read it as a cap — which is exactly what happened on a 123-transcript
    // store: 49 already tracked, 47 automation runs, 27 importable.
    let scanned = rows.len();
    let already = rows.iter().filter(|(_, sid, _, _, _)| managed.contains(sid)).count();
    let all = sorted_unmanaged(rows, managed);
    let total = all.len();
    let page: Vec<Value> = all.into_iter().skip(offset).take(limit).collect();
    json!({
        "sessions": page,
        "total": total,
        "scanned": scanned,
        "alreadyManaged": already,
        // Sidechains and skill runs nobody typed in — the Sync button, a scheduled job.
        "automationRuns": scanned.saturating_sub(already).saturating_sub(total),
    })
}

/// One page of ALL unmanaged sessions (newest first) + the full count — what the import
/// picker browses when 30 isn't enough. `limit` is clamped so a bad caller can't ask the
/// renderer to paint tens of thousands of rows.
#[tauri::command(async)]
pub fn discover_sessions_page(limit: Option<usize>, offset: Option<usize>) -> Value {
    let limit = limit.unwrap_or(20).clamp(1, 200);
    let (rows, managed) = scan_unmanaged_rows();
    select_unmanaged_page(rows, &managed, limit, offset.unwrap_or(0))
}

/// Walk `~/.claude/projects/**/<id>.jsonl` once, returning the raw rows + the managed set.
/// Shared by both commands so the scan (and its skip rules) lives in one place.
fn scan_unmanaged_rows() -> (Vec<UnmanagedRow>, std::collections::HashSet<String>) {
    let projects = home().join(".claude").join("projects");
    let managed = managed_session_ids();
    let mut rows: Vec<UnmanagedRow> = Vec::new();
    let dirs = match fs::read_dir(&projects) {
        Ok(d) => d,
        Err(_) => return (rows, managed),
    };
    for d in dirs.flatten() {
        let pdir = d.path();
        if !pdir.is_dir() {
            continue;
        }
        let files = match fs::read_dir(&pdir) {
            Ok(f) => f,
            Err(_) => continue,
        };
        for f in files.flatten() {
            let path = f.path();
            if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                continue;
            }
            let sid = match path.file_stem().and_then(|s| s.to_str()) {
                Some(s) => s.to_string(),
                None => continue,
            };
            let mtime = fs::metadata(&path)
                .ok()
                .and_then(|m| m.modified().ok())
                .and_then(|m| m.duration_since(SystemTime::UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let (title, cwd, skip) = discover_meta(&path);
            rows.push((mtime, sid, title, cwd, skip));
        }
    }
    (rows, managed)
}

/// Extract a markdown section body: text between "## <heading>\n" and the next "## ".
fn extract_section(content: &str, heading: &str) -> Option<String> {
    let marker = format!("## {heading}\n");
    let start = content.find(&marker)? + marker.len();
    let rest = &content[start..];
    let end = rest.find("\n## ").unwrap_or(rest.len());
    let body = rest[..end].trim();
    if body.is_empty() {
        None
    } else {
        Some(body.to_string())
    }
}


/// What a running session's notes.md contributes to its card. The link fields are
/// LISTS (a task can span several PRs / tickets — see frontmatter_values); pr_links
/// comes from the frontmatter, the durable source, which the caller prefers over the
/// (vestigial) transcript prLink.
#[derive(Default)]
struct NotesMeta {
    goal: Value,
    next_steps: Value,
    pr_links: Vec<String>,
    tickets: Vec<String>,
    ticket_states: Vec<String>,
    last_summary: Value,
    // The Start-in folder +New recorded, when the session was not started at its space root.
    start_in: Option<String>,
}

fn read_notes_meta(notes_path: &str) -> NotesMeta {
    match fs::read_to_string(notes_path) {
        Ok(c) => NotesMeta {
            goal: extract_section(&c, "Goal").map(Value::String).unwrap_or(Value::Null),
            next_steps: extract_section(&c, "Next steps").map(Value::String).unwrap_or(Value::Null),
            pr_links: frontmatter_values(&c, "pr_link", "pr_links"),
            tickets: frontmatter_values(&c, "ticket", "tickets"),
            // `ID: Status` entries written by the session skills — valid YAML, and the
            // list parser already returns each one whole, so no map parser is needed.
            ticket_states: frontmatter_values(&c, "ticket_state", "ticket_states"),
            last_summary: last_history_summary(&c).map(Value::String).unwrap_or(Value::Null),
            start_in: parse_frontmatter(&c).get("start_in").cloned().filter(|v| !v.trim().is_empty()),
        },
        Err(_) => NotesMeta::default(),
    }
}

/// Merge two ordered link lists, keeping the first list's order and dropping repeats.
/// Used to fold the active-sessions.json registry ticket in front of the notes.md list.
fn merge_links(primary: Vec<String>, extra: Vec<String>) -> Vec<String> {
    let mut out = primary;
    for v in extra {
        let v = v.trim().to_string();
        if !v.is_empty() && !out.iter().any(|x| x == &v) {
            out.push(v);
        }
    }
    out
}

/// (running sids, their notes_paths) — a CHEAP scan for the historical-tab exclusion:
/// reads sessions/*.json (sid + non-bg + alive pid) and active-sessions.json only,
/// with NO transcript reads or git spawns (unlike get_sessions, which this replaces
/// inside get_historical_sessions).
fn running_session_ids() -> (HashSet<String>, HashSet<String>) {
    let claude = home().join(".claude");
    let active = load_active_sessions();
    let mut ids = HashSet::new();
    let mut notes = HashSet::new();
    let entries = match fs::read_dir(claude.join("sessions")) {
        Ok(e) => e,
        Err(_) => return (ids, notes),
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let data: Value = match read_pidfile(&path) {
            Some(d) => d,
            None => continue,
        };
        if data.get("kind").and_then(Value::as_str) == Some("bg") {
            continue;
        }
        if !alive(data.get("pid").and_then(Value::as_i64).unwrap_or(0)) {
            continue;
        }
        if let Some(sid) = data.get("sessionId").and_then(Value::as_str) {
            if let Some(np) = active.get(sid).and_then(|m| m.get("notes_path")).and_then(Value::as_str) {
                notes.insert(np.to_string());
            }
            ids.insert(sid.to_string());
        }
    }
    (ids, notes)
}

/// The root name a notes.md belongs to, matched by the longest scanDir `base` it
/// sits under. Null when no configured root contains it (e.g. an ad-hoc session
/// outside every root) — the renderer treats Null as "shown under every root".
fn root_for_notes_path(cfg: &Value, notes_path: &str) -> Value {
    let mut best: Option<(usize, Value)> = None;
    if let Some(dirs) = cfg.get("scanDirs").and_then(Value::as_array) {
        for sd in dirs {
            if let Some(base) = sd.get("base").and_then(Value::as_str) {
                // Component-aware: `/w/FEAT` must NOT match `/w/FEAT-bug/…`. A plain
                // string prefix would (mirrors notes_md_under_root in lib.rs).
                if std::path::Path::new(notes_path).starts_with(base)
                    && best.as_ref().map(|(l, _)| base.len() > *l).unwrap_or(true)
                {
                    best = Some((base.len(), sd.get("root").cloned().unwrap_or(Value::Null)));
                }
            }
        }
    }
    best.map(|(_, r)| r).unwrap_or(Value::Null)
}

/// Where a session's terminal opens: the root of the space the session belongs to.
///
/// One rule, no exceptions worth the name — a session's working directory is decided by
/// its space, not by wherever `claude` happened to be started the first time. That earlier
/// behaviour made the directory a property of history rather than of configuration: move a
/// space in Settings and old sessions kept opening at the old place, which is impossible to
/// explain and impossible to fix from the UI.
///
/// `None` when the session belongs to no configured space — an unmanaged session, or one
/// whose notes sit outside every root. The caller then keeps the recorded directory, which
/// is the only thing known about it.
fn space_root_for_notes(cfg: &Value, notes_path: &str) -> Option<String> {
    let root_name = root_for_notes_path(cfg, notes_path);
    let root_name = root_name.as_str()?;
    cfg.get("roots")?
        .as_array()?
        .iter()
        .find(|r| r.get("name").and_then(Value::as_str) == Some(root_name))
        .and_then(|r| r.get("path").and_then(Value::as_str))
        .map(String::from)
}

/// The folder a session works in, and so the one Resume, Restart and "open in terminal"
/// cd into: the Start-in folder its notes.md records, else its space root. The folder its
/// conversation started in is not a choice the user made, so it only counts when there is
/// no space root to use. A recorded folder that no longer exists is skipped, so a moved
/// space still opens its sessions somewhere real.
pub(crate) fn session_dir(start_in: Option<&str>, launch_cwd: Option<&str>, space_root: Option<String>) -> Option<String> {
    let usable = |d: &&str| !d.trim().is_empty() && std::path::Path::new(d).is_dir();
    start_in
        .filter(usable)
        .map(String::from)
        .or(space_root)
        .or_else(|| launch_cwd.or(start_in).filter(|d| !d.trim().is_empty()).map(String::from))
}

/// PR links for a session: the explicit frontmatter list wins (a task can span several
/// PRs); with none, a REVIEW session falls back to the PR URL pasted into the
/// transcript, disambiguated by the number in the session name. That fallback stays
/// SINGLE — one guessed link is a helpful default, a pile of every URL mentioned in the
/// conversation is noise. Shared by get_sessions (owned Transcript) and scan_historical
/// (Option<Transcript>); callers pass the pr_urls slice (empty when there's no transcript).
fn resolve_pr_links(explicit_fm: Vec<String>, category: &str, pr_urls: &[String], name: &str) -> Vec<String> {
    if !explicit_fm.is_empty() {
        explicit_fm
    } else if category == "REVIEW" {
        pick_pr_url(pr_urls, name).into_iter().collect()
    } else {
        Vec::new()
    }
}

/// A link list as the renderer consumes it: `link` = the primary (first) value or null
/// for the card label, `links` = the whole ordered list for the picker popover. Emitting
/// both keeps every existing single-link consumer working untouched.
fn link_fields(values: Vec<String>) -> (Value, Value) {
    let first = values.first().cloned().map(Value::String).unwrap_or(Value::Null);
    (first, Value::from(values))
}

/// The session that actually lives now, following `continued-in` hops.
///
/// When a conversation is continued into another one, the old process stays alive but
/// PARKED: Claude Code stops updating its pidfile, so its `status` freezes at whatever it
/// last was — a green/idle dot for ever, however hard the user works in the session that
/// took over (seen on a real session whose pidfile had not moved in 14.7 hours). Bounded to
/// a few hops, with a visited set: a chain longer than that is a defect, and a cycle would
/// hang every poll.
pub(crate) fn live_session_of(sid: &str) -> String {
    follow_continued(sid, |s| read_transcript(s).continued_in)
}

/// The walk itself, with the lookup passed in so the part that can loop for ever is
/// provable without a filesystem.
fn follow_continued(sid: &str, next_of: impl Fn(&str) -> Option<String>) -> String {
    let mut cur = sid.to_string();
    let mut seen = std::collections::HashSet::new();
    for _ in 0..4 {
        if !seen.insert(cur.clone()) {
            break;
        }
        match next_of(&cur) {
            Some(next) if next != cur && !next.is_empty() => cur = next,
            _ => break,
        }
    }
    cur
}

/// How long a Codex or Copilot session the app started may go without a transcript before
/// its card says it needs you. Neither writes one until the user has answered what it asks
/// first — to trust a folder it does not know (both), to review hooks (Codex); observed on
/// Codex 0.158.0 and Copilot 1.0.89 — so a session still without one is waiting, not working.
const FIRST_WRITE: std::time::Duration = std::time::Duration::from_secs(10);

/// A live Claude Code session whose notes it has itself closed: `/ao:close-session` run in the
/// session (an agent told "close when you are done" does that) writes the close line, and
/// the process lives on, so the card would stay in Running. True only when the newest
/// Session history entry is a close stamped (`YYYY-MM-DD HH:MM`) at or after the process
/// started, the notes were written after it started — which leaves alone a closed session
/// resumed later — and the session is idle with a still transcript, so the agent has
/// finished printing its answer.
pub(crate) fn closed_while_live(content: &str, notes_mtime_ms: f64, started_ms: f64, start_stamp: &str, status: &str, recently_active: bool) -> bool {
    if status != "idle" || recently_active || notes_mtime_ms <= started_ms {
        return false;
    }
    let (state, date) = session_history_info(content);
    state == "closed" && date.is_some_and(|d| d.len() == 16 && d.as_str() >= start_stamp)
}

/// A Codex or Copilot session running in an embedded terminal, shaped like a running
/// Claude Code session plus `agent`. The homes are parameters so a test can point them
/// at a folder of its own.
/// Returns the session and, for a new Codex session, the id just found for it, which the
/// caller records on its terminal. `taken`: the ids the other terminals hold.
pub(crate) fn agent_session(cfg: &Value, a: &crate::pty::AgentPty, codex_home: &Path, copilot_home: &Path, taken: &[String]) -> (Value, Option<String>) {
    use crate::agents::{codex, copilot, AgentId};
    let content = fs::read_to_string(&a.notes_path).unwrap_or_default();
    let fm = parse_frontmatter(&content);
    let noted = fm.get("session_id").cloned().filter(|s| crate::is_valid_session_id(s));
    let mut sid = a.session_id.clone().or(noted.clone()).unwrap_or_default();
    let mut found = None;
    let mut unmatched = None;
    // Looked for as long as the terminal lives: the walk covers the two newest day
    // folders only, and the user may take any time to answer Codex's first questions.
    let searching = sid.is_empty() && a.agent == AgentId::Codex;
    if searching {
        match codex::find_started(codex_home, &a.cwd, a.spawned_at, taken) {
            Ok(Some(id)) => {
                sid = id.clone();
                found = Some(id);
            }
            Ok(None) => {}
            // Two sessions started in one folder at once: say so, the card cannot guess.
            Err(e) => unmatched = Some(e),
        }
    }
    // The terminal's id is the truth while it runs; the notes get it back if the agent's
    // own edit of the file (it is told to fill in the Goal) dropped it.
    if !sid.is_empty() && noted.as_deref() != Some(sid.as_str()) {
        let _ = crate::agents::session::record_id(&a.notes_path, &sid);
    }
    let transcript = match a.agent {
        AgentId::Codex => codex::transcript_path(codex_home, &sid),
        AgentId::Copilot => copilot::transcript_path(copilot_home, &sid),
        AgentId::Claude => None,
    };
    let fold = transcript
        .as_deref()
        .and_then(|p| crate::agents::read_tail(p, 64 * 1024))
        .map(|t| if a.agent == AgentId::Codex { codex::fold(&t) } else { copilot::fold(&t) })
        .unwrap_or_default();
    // No transcript yet: starting (busy), then asking the user something before it starts
    // (waiting) — both tools ask to trust a folder they do not know before writing one.
    let starting = transcript.is_none();
    let asking = starting && a.spawned_at.elapsed().is_ok_and(|e| e >= FIRST_WRITE);
    let status = if asking || fold.waiting { "waiting" } else if fold.busy || starting { "busy" } else { "idle" };
    let last_activity = match (&fold.last_activity, &unmatched) {
        (Some(t), _) => Value::String(t.clone()),
        (None, Some(e)) => Value::String(format!("Its conversation cannot be told apart: {e}. It will not be resumable once this terminal closes.")),
        (None, None) if asking => Value::String(format!("{} is asking something in its terminal", crate::agents::session::display_name(a.agent))),
        (None, None) => Value::Null,
    };
    let NotesMeta { goal, next_steps, pr_links, tickets: tickets_fm, ticket_states, last_summary, start_in: _ } =
        read_notes_meta(&a.notes_path);
    let registry_ticket = fm.get("ticket").map(|t| t.trim().to_string()).filter(|t| !t.is_empty());
    let (ticket, tickets) = link_fields(merge_links(registry_ticket.into_iter().collect(), tickets_fm));
    let (pr_link, pr_links) = link_fields(pr_links);
    let (branch, worktree) = git::git_info(&a.cwd);
    (json!({
        "sessionId": sid,
        "agent": a.agent.as_str(),
        "name": fm.get("name").cloned().unwrap_or_default(),
        "cwd": a.cwd,
        "pid": a.pid,
        "status": status,
        "continuedIn": Value::Null,
        "entrypoint": "",
        "state": "active",
        "updatedAt": Value::Null,
        "notesPath": a.notes_path,
        "root": root_for_notes_path(cfg, &a.notes_path),
        "category": fm.get("category").cloned().map(Value::String).unwrap_or(Value::Null),
        "ticket": ticket,
        "tickets": tickets,
        "ticketStates": ticket_states,
        "goal": goal,
        "nextSteps": next_steps,
        "gitBranch": branch,
        "worktree": worktree,
        "lastActivity": last_activity,
        "lastActivityAt": fold.last_activity_at.map(Value::String).unwrap_or(Value::Null),
        "lastSummary": last_summary,
        "prLink": pr_link,
        "prLinks": pr_links,
    }), found)
}

#[tauri::command(async)]
pub fn get_sessions(pty: tauri::State<crate::pty::PtyManager>) -> Vec<Value> {
    let mut out = sessions_now(&pty);
    crate::advisors::annotate(&mut out);
    out
}

fn sessions_now(pty: &crate::pty::PtyManager) -> Vec<Value> {
    // Reap first: an embedded child that exited since the last poll is still a zombie
    // until waited on, and a zombie answers `kill(pid, 0)` — it would be listed as a
    // running session with no terminal behind it.
    pty.reap_exited();
    let claude = home().join(".claude");
    let cfg = crate::config::load();
    let active = load_active_sessions();

    // sessionId -> the status its own pidfile reports. Built once, so a session whose
    // conversation was continued elsewhere can read the status of the one that took over.
    let live_status: std::collections::HashMap<String, String> =
        fs::read_dir(claude.join("sessions"))
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|e| read_pidfile(&e.path()))
            .filter_map(|d| {
                let sid = d.get("sessionId").and_then(Value::as_str)?.to_string();
                let st = d.get("status").and_then(Value::as_str).unwrap_or("idle").to_string();
                Some((sid, st))
            })
            .collect();

    // Codex and Copilot sessions first, and before anything that can return early: a
    // machine with no Claude Code has no ~/.claude/sessions at all.
    let (codex_home, copilot_home) = (crate::agents::codex::home(), crate::agents::copilot::home());
    let agents = pty.agent_sessions();
    let mut out: Vec<Value> = Vec::new();
    for a in &agents {
        let taken: Vec<String> = agents
            .iter()
            .filter(|o| o.notes_path != a.notes_path)
            .filter_map(|o| o.session_id.clone())
            .collect();
        let (s, found) = agent_session(&cfg, a, &codex_home, &copilot_home, &taken);
        if let Some(id) = found {
            pty.record_agent_id(&a.notes_path, &id);
        }
        out.push(s);
    }
    // An invited model's `claude -p` writes a pidfile like a session; it is a consultation,
    // not one (advisors.rs keeps their process groups).
    let advisor_groups = crate::advisors::registered_groups();
    let entries = match fs::read_dir(claude.join("sessions")) {
        Ok(e) => e,
        Err(_) => return out,
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let data: Value = match read_pidfile(&path) {
            Some(d) => d,
            None => continue,
        };
        let sid = match data.get("sessionId").and_then(Value::as_str) {
            Some(s) => s.to_string(),
            None => continue,
        };
        // Skip Claude Code background jobs (kind:"bg") and dead processes.
        if data.get("kind").and_then(Value::as_str) == Some("bg") {
            continue;
        }
        let pid = data.get("pid").and_then(Value::as_i64).unwrap_or(0);
        if !alive(pid) {
            continue;
        }
        if crate::advisors::is_advisor_pid(&advisor_groups, pid) {
            continue;
        }
        let launch_cwd = data.get("cwd").and_then(Value::as_str).unwrap_or("");
        // Brutus's runs are live Claude Code processes too; they are not sessions.
        if crate::brutus_home::is_brutus_cwd(launch_cwd) {
            continue;
        }

        let entry_meta = active.get(&sid).cloned().unwrap_or_else(|| json!({}));
        let notes_path = entry_meta.get("notes_path").and_then(Value::as_str).map(String::from);
        let notes_meta = match &notes_path {
            Some(p) => read_notes_meta(p),
            None => NotesMeta::default(),
        };
        let NotesMeta {
            goal, next_steps, pr_links: pr_links_fm, tickets: tickets_fm, ticket_states, last_summary, start_in
        } = notes_meta;
        // The transcript records where the session actually works (it cd's into a
        // repo/worktree); the launch cwd is just where `claude` started. Use the
        // transcript's latest cwd for the live git worktree + branch, and pull the
        // last activity / PR link from it too.
        let tr = read_transcript(&sid);
        let work_cwd = tr.cwd.clone().unwrap_or_else(|| launch_cwd.to_string());
        let (branch_git, worktree) = git::git_info(&work_cwd);
        let git_branch = if branch_git.is_null() {
            tr.git_branch.map(Value::String).unwrap_or(Value::Null)
        } else {
            branch_git
        };

        // PR links: explicit frontmatter wins; else (REVIEW only) the PR URL pasted
        // into the transcript, disambiguated by the number in the session name.
        let category = entry_meta.get("category").and_then(Value::as_str).unwrap_or("");
        let name_str = data.get("name").and_then(Value::as_str).unwrap_or("");
        let (pr_link, pr_links) =
            link_fields(resolve_pr_links(pr_links_fm, category, &tr.pr_urls, name_str));
        // Tickets: the registry's ticket is the primary (it's what /ao:start-session
        // registered and what the session was renamed with), then any extras the
        // notes.md declares — a task that grew a sub-task gets both.
        let registry_ticket = entry_meta
            .get("ticket")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        let (ticket, tickets) =
            link_fields(merge_links(registry_ticket.into_iter().collect(), tickets_fm));

        let root = notes_path
            .as_deref()
            .map(|p| root_for_notes_path(&cfg, p))
            .unwrap_or(Value::Null);

        // Claude Code's pidfile `status` can lag — it stays `idle` while the main loop is
        // actually working (the dashboard then shows a green/idle dot on a busy session).
        // A transcript touched in the last few seconds means live output, so override a
        // stale `idle` with `busy`. Leave `waiting` (needs-you) and `shell` untouched —
        // those are meaningful signals, not lag.
        let status_raw = data.get("status").and_then(Value::as_str).unwrap_or("idle");
        // If the conversation moved on, THIS pidfile is frozen — read the live one instead.
        let live_sid = live_session_of(&sid);
        let followed = live_sid != sid;
        let status_raw = if followed {
            live_status.get(&live_sid).map(String::as_str).unwrap_or(status_raw)
        } else {
            status_raw
        };
        let active_mtime = if followed { read_transcript(&live_sid).mtime } else { tr.mtime };
        let recently_active =
            active_mtime.and_then(|m| m.elapsed().ok()).is_some_and(|e| e.as_secs() < 10);
        let status = if status_raw == "idle" && recently_active { "busy" } else { status_raw };

        // Closed by /ao:close-session from inside the session: end the process, so the close
        // is one (the terminal ends and the card moves to Closed). The dashboard's own
        // Close button does this itself.
        if let (Some(np), Some(started)) = (notes_path.as_deref(), data.get("startedAt").and_then(Value::as_f64)) {
            let notes_mtime = fs::metadata(np).and_then(|m| m.modified()).ok()
                .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as f64).unwrap_or(0.0);
            let start_stamp = crate::local_stamp_at((started / 1000.0) as i64).unwrap_or_default();
            let content = fs::read_to_string(np).unwrap_or_default();
            if !start_stamp.is_empty() && closed_while_live(&content, notes_mtime, started, &start_stamp, status, recently_active) {
                // SAFETY: kill(2) on the pid `alive` has just identified as this Claude Code session.
                unsafe { libc::kill(pid as i32, libc::SIGTERM) };
                eprintln!("[ai-agents-orchestrator] {sid} closed itself; ended its process {pid}");
                continue;
            }
        }

        out.push(json!({
            "sessionId": sid,
            // Prefer the registered name (active-sessions.json, set by /ao:start-session's
            // rename) — same source as category/ticket below. Claude Code often leaves the
            // pidfile `name` empty, which showed managed sessions as "unnamed". Fall back to
            // the pidfile title for unmanaged live sessions.
            "name": entry_meta.get("name").and_then(Value::as_str).filter(|s| !s.is_empty())
                .or_else(|| data.get("name").and_then(Value::as_str))
                .unwrap_or(""),
            // Where it was started — see session_dir. The pidfile's cwd is where the latest
            // resume ran, so the transcript's first cwd stands for the launch folder.
            "cwd": session_dir(
                start_in.as_deref(),
                tr.launch_cwd.as_deref().or(Some(launch_cwd)),
                notes_path.as_deref().and_then(|p| space_root_for_notes(&cfg, p)),
            ).unwrap_or_else(|| launch_cwd.to_string()),
            "pid": pid,
            "status": status,
            // The session this conversation was continued into, when it was. The notes still
            // name the old id, so Doctor offers to repoint them.
            "continuedIn": tr.continued_in.clone().map(Value::String).unwrap_or(Value::Null),
            // "cli" (Claude Code terminal) or "claude-desktop" (the Claude Desktop app) —
            // lets an unmanaged claude-desktop session group as "Claude Desktop" in the
            // renderer instead of falling into the catch-all "OTHER".
            "entrypoint": data.get("entrypoint").and_then(Value::as_str).unwrap_or(""),
            "state": "active",   // lifecycle state: live pid (vs stale/closed/archived)
            "updatedAt": data.get("updatedAt").cloned().unwrap_or(Value::Null),
            "notesPath": notes_path,
            "root": root,
            "category": entry_meta.get("category").cloned().unwrap_or(Value::Null),
            "ticket": ticket,
            "tickets": tickets,
            "ticketStates": ticket_states,
            "goal": goal,
            "nextSteps": next_steps,
            "gitBranch": git_branch,
            "worktree": worktree,
            "lastActivity": tr.last_activity.map(Value::String).unwrap_or(Value::Null),
            "lastActivityAt": tr.last_activity_at.map(Value::String).unwrap_or(Value::Null),
            "lastSummary": last_summary,
            "prLink": pr_link,
            "prLinks": pr_links,
        }));
    }

    // Recover identity for LIVE sessions that aren't in active-sessions.json — e.g. an
    // archived/closed session resumed directly. The Running tab keys category/notes/root
    // off active-sessions, so without this they'd show uncategorised ("OTHER") with no
    // workspace. The notes.md records the live id in its history, so relink via that.
    // Only scans when something is actually unregistered → the common poll pays nothing.
    let needs_recovery =
        |s: &Value| s.get("category").and_then(Value::as_str).is_none_or(str::is_empty);
    let missing: HashSet<String> = out
        .iter()
        .filter(|s| needs_recovery(s))
        .filter_map(|s| s.get("sessionId").and_then(Value::as_str).map(String::from))
        .collect();
    if !missing.is_empty() {
        let recovered = recover_unregistered(&cfg, &missing);
        for s in out.iter_mut() {
            if !needs_recovery(s) {
                continue;
            }
            let sid = s.get("sessionId").and_then(Value::as_str).unwrap_or("").to_string();
            if let Some(meta) = recovered.get(&sid) {
                s["category"] = meta["category"].clone();
                s["ticket"] = meta["ticket"].clone();
                s["notesPath"] = meta["notesPath"].clone();
                s["root"] = meta["root"].clone();
                if s.get("name").and_then(Value::as_str).unwrap_or("").is_empty() {
                    s["name"] = meta["name"].clone();
                }
            }
        }
    }
    flush_folds();
    out
}

/// Does this notes.md record `session=<sid>` in its history? Links a live session id to
/// its managed notes.md when active-sessions.json has no entry — a resumed archived/closed
/// session is de-registered but still records every session in its lineage as a
/// `session=<id>` history line. (Session ids are full UUIDs, so a substring match can't
/// collide with a different id.)
fn notes_records_session(content: &str, sid: &str) -> bool {
    !sid.is_empty() && content.contains(&format!("session={sid}"))
}

/// A real Claude session id (UUID-ish: hex + hyphens, ≥32 chars). Filters out
/// `/ao:start-session` placeholders like `to fill (open the parallel session, …)`.
pub(crate) fn is_resumable_sid(s: &str) -> bool {
    s.len() >= 32 && s.contains('-') && s.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
}

/// Which id Resume should use for a workspace: the frontmatter `session_id` when its
/// conversation is still on disk, else the newest id registered to that notes.md whose
/// conversation is.
///
/// Both halves matter. A `/ao:start-session` stub leaves `session_id` as a "to fill (…)"
/// placeholder — that is the case `is_resumable_sid` was written for. But an id can also
/// be well-formed and DEAD: its transcript deleted, or the frontmatter hand-edited or
/// copied from another session. Gating the fallback on shape alone let such an id shadow
/// the registered ids that DO have a transcript, so the dashboard offered Restart and
/// never Resume for that workspace again.
///
/// When nothing resumable exists at all, the frontmatter id is kept (it still identifies
/// the session in the UI); only `resumable` goes false. `newest_registered` is a closure
/// so the active-sessions scan is skipped on the common path where the frontmatter id is
/// live. `has_transcript` is injected to keep the choice unit-testable.
fn pick_resumable_sid<F, G>(fm_sid: Option<&str>, has_transcript: F, newest_registered: G) -> Option<String>
where
    F: Fn(&str) -> bool,
    G: FnOnce() -> Option<String>,
{
    match fm_sid.filter(|s| is_resumable_sid(s)) {
        Some(s) if has_transcript(s) => Some(s.to_string()),
        Some(s) => newest_registered().or_else(|| Some(s.to_string())),
        None => newest_registered(),
    }
}

/// When a notes.md carries no real frontmatter session_id (a stub/placeholder), find the
/// most-recently-active session id registered to it in `active` (the parsed
/// active-sessions.json — the caller loads it ONCE per scan, not once per notes.md)
/// whose transcript still exists — so the dashboard can offer Resume, not only Restart.
pub(crate) fn latest_resumable_sid(notes_path: &str, active: &Value) -> Option<String> {
    let mut best: Option<(String, SystemTime)> = None;
    for (sid, e) in active.as_object()? {
        if e.get("notes_path").and_then(Value::as_str) != Some(notes_path) || !is_resumable_sid(sid) {
            continue;
        }
        let tr = read_transcript(sid);
        if !tr.found {
            continue;
        }
        let mt = tr.mtime.unwrap_or(std::time::UNIX_EPOCH);
        if best.as_ref().is_none_or(|(_, bm)| mt > *bm) {
            best = Some((sid.clone(), mt));
        }
    }
    best.map(|(sid, _)| sid)
}


/// Does this session id still have a conversation on disk? The one bit Doctor needs
/// from a transcript, so it does not pull the whole cached record for a yes/no.
/// Locate `~/.claude/projects/*/<sid>.jsonl`. Same scan `read_transcript` does, lifted so
/// the preview can reach a transcript without folding the whole file into a `Transcript`.
fn transcript_path(sid: &str) -> Option<std::path::PathBuf> {
    if !is_valid_session_id(sid) {
        return None;
    }
    let projects = home().join(".claude").join("projects");
    fs::read_dir(&projects).ok()?.flatten().find_map(|d| {
        let p = d.path().join(format!("{sid}.jsonl"));
        p.is_file().then_some(p)
    })
}

/// The text of a user turn, skipping the injected blocks `is_title_noise` already knows
/// about. Shared by both ends of the preview.
fn user_text(line: &str) -> Option<String> {
    let ev: Value = serde_json::from_str(line).ok()?;
    if ev.get("type").and_then(Value::as_str) != Some("user") {
        return None;
    }
    let content = ev.get("message").and_then(|m| m.get("content"));
    let texts: Vec<&str> = match content {
        Some(Value::String(s)) => vec![s.as_str()],
        Some(Value::Array(arr)) => arr
            .iter()
            .filter(|c| c.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|c| c.get("text").and_then(Value::as_str))
            .collect(),
        _ => Vec::new(),
    };
    texts.into_iter().map(str::trim).find(|t| !is_title_noise(t)).map(str::to_string)
}

/// First and last real user turn of a transcript. Pure over the two ends so the tail
/// slicing is testable without a 12 MB fixture.
fn preview_ends(head: &[String], tail: &[String], cap: usize) -> (String, String) {
    let clip = |s: String| -> String { s.chars().take(cap).collect() };
    let first = head.iter().find_map(|l| user_text(l)).map(clip).unwrap_or_default();
    let last = tail.iter().rev().find_map(|l| user_text(l)).map(clip).unwrap_or_default();
    (first, last)
}

/// What a session was about and where it got to, without reading the file twice over.
///
/// Both reads are bounded on purpose. The head stops at the first real user turn, the way
/// `discover_meta` already does. The tail seeks to the last 64 KB rather than streaming —
/// a long session's `.jsonl` runs to tens of megabytes, and a preview that costs a full
/// read is a preview nobody opens twice.
/// Lines from the start of a transcript, stopping at the first real user turn — and at
/// `cap` bytes whatever happens.
///
/// The cap is the point. Without it, a transcript whose first user turn is missing (a
/// truncated file, a format we don't recognise, a session that never received a message)
/// reads entirely into memory: the largest `.jsonl` on this machine is 165 MB, and a
/// preview is not worth an allocation that size.
fn head_until_user_turn(r: impl std::io::Read, cap: u64) -> Vec<String> {
    use std::io::{BufRead, BufReader};
    let mut head = Vec::new();
    for line in BufReader::new(r.take(cap)).lines().map_while(Result::ok) {
        let done = user_text(&line).is_some();
        head.push(line);
        if done {
            break;
        }
    }
    head
}

#[tauri::command]
pub fn preview_session(session_id: String) -> Value {
    use std::io::{Read, Seek, SeekFrom};
    const TAIL: u64 = 64 * 1024;
    const HEAD: u64 = 256 * 1024;
    const CAP: usize = 600;

    let Some(path) = transcript_path(&session_id) else {
        return json!({ "found": false });
    };
    let Ok(meta) = fs::metadata(&path) else {
        return json!({ "found": false });
    };

    let head: Vec<String> = match fs::File::open(&path) {
        Ok(f) => head_until_user_turn(f, HEAD),
        Err(_) => Vec::new(),
    };

    // Tail: the last TAIL bytes, first (probably partial) line dropped.
    let mut tail: Vec<String> = Vec::new();
    if let Ok(mut f) = fs::File::open(&path) {
        let len = meta.len();
        let from = len.saturating_sub(TAIL);
        if f.seek(SeekFrom::Start(from)).is_ok() {
            let mut buf = String::new();
            if f.take(TAIL + 1).read_to_string(&mut buf).is_ok() {
                let mut it = buf.lines();
                if from > 0 {
                    it.next(); // the seek landed mid-line
                }
                tail = it.map(str::to_string).collect();
            }
        }
    }

    let (first, last) = preview_ends(&head, &tail, CAP);
    json!({
        "found": true,
        "first": first,
        // A short session fits entirely in the tail window, so both ends resolve to the
        // same turn. Say nothing rather than print it twice.
        "last": if last == first { String::new() } else { last },
        "bytes": meta.len(),
    })
}

pub(crate) fn has_transcript(sid: &str) -> bool {
    read_transcript(sid).found
}

/// For live session ids with no active-sessions.json entry, find the managed notes.md
/// whose history records each id and recover its category / ticket / root / notesPath.
/// Scans the category dirs ONCE; the caller only invokes it when `want` is non-empty.
/// An unmanaged id (in no notes.md) is simply absent from the result → stays "OTHER".
fn recover_unregistered(cfg: &Value, want: &HashSet<String>) -> HashMap<String, Value> {
    let mut found: HashMap<String, Value> = HashMap::new();
    if want.is_empty() {
        return found;
    }
    let scan_dirs = cfg.get("scanDirs").and_then(Value::as_array).cloned().unwrap_or_default();
    for sd in &scan_dirs {
        let Some(base) = sd.get("base").and_then(Value::as_str) else { continue };
        let category = sd.get("category").and_then(Value::as_str).unwrap_or("");
        let root = sd.get("root").cloned().unwrap_or(Value::Null);
        let Ok(entries) = fs::read_dir(base) else { continue };
        for entry in entries.flatten() {
            if found.len() == want.len() {
                return found; // every wanted id recovered — stop early
            }
            let dir = entry.path();
            if !dir.is_dir() {
                continue;
            }
            let notes = dir.join("notes.md");
            let Ok(content) = fs::read_to_string(&notes) else { continue };
            let hits: Vec<String> = want
                .iter()
                .filter(|s| !found.contains_key(*s) && notes_records_session(&content, s))
                .cloned()
                .collect();
            if hits.is_empty() {
                continue;
            }
            let fm = parse_frontmatter(&content);
            let meta = json!({
                "category": category,
                "ticket": fv(&fm, "ticket"),
                "name": fv(&fm, "name"),
                "notesPath": notes.to_string_lossy().into_owned(),
                "root": root.clone(),
            });
            for sid in hits {
                found.insert(sid, meta.clone());
            }
        }
    }
    found
}

/// The raw text between the leading `---\n` and its closing `\n---`. None when the
/// content has no complete frontmatter block. Shared by the scalar + list parsers.
pub(crate) fn frontmatter_block(content: &str) -> Option<&str> {
    let stripped = content.strip_prefix("---\n")?;
    let end = stripped.find("\n---")?;
    Some(&stripped[..end])
}

/// The line 0.21.0's headless collab put in every turn's prompt. Its transcripts are still
/// on disk; this keeps them out of Import.
const LEGACY_COLLAB_TURN_MARK: &str = "Work in this repository only. Do not commit, push, or change git configuration.";

/// Parse the leading `---\n…\n---` YAML-ish frontmatter into key→value pairs
/// (stripping surrounding quotes; empty values are dropped = treated as absent).
/// Block-list item lines (`  - value`) are skipped — they belong to the list key
/// above them (see frontmatter_values), and a URL item would otherwise split on its
/// `https:` colon into a junk `- https` key.
pub(crate) fn parse_frontmatter(content: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    if let Some(stripped) = content.strip_prefix("---\n") {
        if let Some(end) = stripped.find("\n---") {
            for line in stripped[..end].lines() {
                if is_frontmatter_list_item(line) {
                    continue;
                }
                if let Some(idx) = line.find(':') {
                    let key = line[..idx].trim();
                    let val = line[idx + 1..]
                        .trim()
                        .trim_matches(|c| c == '"' || c == '\'' || c == '\\')
                        .trim();
                    if !key.is_empty() && !val.is_empty() {
                        out.insert(key.to_string(), val.to_string());
                    }
                }
            }
        }
    }
    out
}

/// A YAML block-list item line: `- value` at any indent. Used to skip these lines in
/// the scalar parser, to collect them in frontmatter_values, and (from lib.rs) to drop
/// the old block when rewriting a link list — one definition of "is this an item".
pub(crate) fn is_frontmatter_list_item(line: &str) -> bool {
    let t = line.trim_start();
    t.strip_prefix('-').is_some_and(|r| r.starts_with(' ') || r.is_empty())
}

/// Strip a list item's `- ` prefix and surrounding quotes → the bare value.
fn list_item_value(line: &str) -> &str {
    line.trim_start()
        .trim_start_matches('-')
        .trim()
        .trim_matches(|c| c == '"' || c == '\'')
        .trim()
}

/// Every value a session declares for one link kind, in display order.
///
/// The frontmatter shape is ADDITIVE, so nothing that already writes these keys had
/// to change: `singular` (`pr_link:` / `ticket:`) stays the PRIMARY value — the one
/// the skills fill and the one shown as the card's label — and the optional
/// `plural` key (`pr_links:` / `tickets:`) carries the EXTRAS:
///
/// ```yaml
/// pr_link: https://github.com/o/r/pull/12    # primary, first in the list
/// pr_links:                                  # extras, in order
///   - https://github.com/o/r/pull/15
/// ```
///
/// The plural key also accepts a flow list (`pr_links: [a, b]`) and a lone scalar,
/// so a hand-edited notes.md reads fine either way. Result is deduped (a value
/// repeated in both keys appears once) with order preserved.
pub(crate) fn frontmatter_values(content: &str, singular: &str, plural: &str) -> Vec<String> {
    let Some(fm) = frontmatter_block(content) else {
        return Vec::new();
    };
    let mut out: Vec<String> = Vec::new();
    let mut push = |v: &str| {
        let v = v.trim();
        if !v.is_empty() && !out.iter().any(|x| x == v) {
            out.push(v.to_string());
        }
    };
    // Primary first, so it stays the head of the list regardless of key order.
    if let Some(v) = parse_frontmatter(content).get(singular) {
        push(v);
    }
    let mut in_plural = false;
    for line in fm.lines() {
        if in_plural {
            if is_frontmatter_list_item(line) {
                push(list_item_value(line));
                continue;
            }
            // A non-item line ends the block (blank lines are tolerated inside it).
            if !line.trim().is_empty() {
                in_plural = false;
            }
        }
        let Some(idx) = line.find(':') else { continue };
        if line[..idx].trim() != plural {
            continue;
        }
        let rest = line[idx + 1..].trim();
        if let Some(flow) = rest.strip_prefix('[').and_then(|r| r.strip_suffix(']')) {
            for item in flow.split(',') {
                push(item.trim().trim_matches(|c| c == '"' || c == '\''));
            }
        } else if rest.is_empty() {
            in_plural = true; // block list — items follow on the next lines
        } else {
            push(rest.trim_matches(|c| c == '"' || c == '\''));
        }
    }
    out
}

/// Days since the Unix epoch for a proleptic-Gregorian Y/M/D (Hinnant's algorithm).
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = (if y >= 0 { y } else { y - 399 }) / 400;
    let yoe = y - era * 400;
    let mp = if m > 2 { m - 3 } else { m + 9 };
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

/// Parse a leading `YYYY-MM-DD` into days-since-epoch.
fn date_to_days(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    if b.len() < 10 || b[4] != b'-' || b[7] != b'-' {
        return None;
    }
    let y: i64 = s.get(0..4)?.parse().ok()?;
    let m: i64 = s.get(5..7)?.parse().ok()?;
    let d: i64 = s.get(8..10)?.parse().ok()?;
    Some(days_from_civil(y, m, d))
}

/// True when a session filed as closed was reopened (resumed) and worked on without a
/// fresh `/ao:close-session`. Two independent signals, either one enough:
///
/// **(a) The transcript kept growing after the notes were last written.** Both are
/// filesystem instants off the same clock, which is the entire point — no timezone
/// conversion is involved, so none can be wrong. `/ao:close-session` writes notes.md as it
/// closes, so a transcript still growing well after that is work done since.
///
/// **(b) The old day-granularity rule, kept as a floor.** `close_date` is a LOCAL calendar
/// day (`/ao:close-session` stamps `date +%Y-%m-%d`) while `tr.mtime` is a UTC instant, and
/// bucketing one into the other is off by up to a day at the boundary: in a
/// negative-UTC-offset zone an evening close writes today's local date while the UTC mtime
/// has already rolled to tomorrow, so a plain `mtime_day > close_day` fired the moment a
/// session was closed and flipped it Closed→Stale. Demanding a gap of more than one day
/// absorbs the skew in every timezone. It stays because it needs no notes.md on disk.
///
/// (b) alone used to be the whole rule, and its documented cost — "a genuine same-/next-day
/// reopen isn't flagged stale until the following day, an acceptable, self-healing lag" —
/// turned out not to be acceptable: a session closed at 11:49 and worked in until 19:03 the
/// same day sat in **Closed** all afternoon, out of the group its owner had put it in, with
/// nothing she could do but wait two days. (a) fixes that without loosening (b).
///
/// The margin on (a) covers the close turn itself: `/ao:close-session` writes notes.md
/// mid-turn and the transcript keeps growing for the rest of it — the tool result, the
/// closing message, whatever the user types before quitting. Thirty minutes swallows that
/// and still beats the old rule by two orders of magnitude.
fn reopened_after_close(tr: &Transcript, close_date: &str, notes_path: &str) -> bool {
    const CLOSE_TURN_MARGIN: std::time::Duration = std::time::Duration::from_secs(30 * 60);
    let Some(t_mtime) = tr.mtime else {
        return false;
    };
    // (a) transcript touched meaningfully after the notes themselves.
    if let Ok(n_mtime) = fs::metadata(notes_path).and_then(|m| m.modified()) {
        if t_mtime
            .duration_since(n_mtime)
            .is_ok_and(|gap| gap > CLOSE_TURN_MARGIN)
        {
            return true;
        }
    }
    // (b) more than a full day past the close stamp, whatever the timezone.
    let Some(close_days) = date_to_days(close_date) else {
        return false;
    };
    let Some(mtime_days) = t_mtime
        .duration_since(SystemTime::UNIX_EPOCH)
        .ok()
        .map(|d| (d.as_secs() / 86400) as i64)
    else {
        return false;
    };
    mtime_days > close_days + 1
}

/// First `YYYY-MM-DD` (optionally ` HH:MM`) found in a line.
fn lead_date(line: &str) -> Option<String> {
    let c: Vec<char> = line.chars().collect();
    let d = |i: usize| c.get(i).is_some_and(|ch| ch.is_ascii_digit());
    for i in 0..c.len() {
        if d(i) && d(i + 1) && d(i + 2) && d(i + 3) && c.get(i + 4) == Some(&'-')
            && d(i + 5) && d(i + 6) && c.get(i + 7) == Some(&'-') && d(i + 8) && d(i + 9)
        {
            if c.get(i + 10) == Some(&' ') && d(i + 11) && d(i + 12)
                && c.get(i + 13) == Some(&':') && d(i + 14) && d(i + 15)
            {
                return Some(c[i..i + 16].iter().collect());
            }
            return Some(c[i..i + 10].iter().collect());
        }
    }
    None
}

/// Work-lifecycle status from the `## Session history` section + the relevant date:
/// - `archived`: an ARCHIVED line.
/// - `closed`: wrapped up via `/ao:close-session` — the LAST entry is a completed line (`/ao:save-session`
///   marks its entries `(in progress)`, `/ao:close-session` does not).
/// - `stale`: open work whose terminal is gone — last entry still `(in progress)`, or
///   the section is empty/absent (never saved/closed). These belong in the Running
///   tab, not Closed.
pub(crate) fn session_history_info(content: &str) -> (String, Option<String>) {
    let history = match extract_section(content, "Session history") {
        Some(h) => h,
        None => return ("stale".into(), None),
    };
    let lines: Vec<&str> = history.lines().filter(|l| l.trim_start().starts_with('-')).collect();
    if lines.is_empty() {
        return ("stale".into(), None);
    }
    // A genuine archive is the pipe-delimited `| ARCHIVED |` token that
    // /ao:archive-session writes — NOT the word "archived" appearing in summary prose
    // (the dashboard's own project notes discuss archiving constantly, which used to
    // false-positive the whole session as Archived).
    if let Some(a) = lines.iter().find(|l| l.split('|').any(|seg| seg.trim() == "ARCHIVED")) {
        return ("archived".into(), lead_date(a));
    }
    // The NEWEST-dated entry decides the state — not the last physical line. A session
    // worked across several days can end up with history lines out of order (a later
    // edit inserting an earlier-dated entry); taking the last physical line then reads
    // a stale older date, which `reopened_after_close` mistakes for a post-close reopen
    // and wrongly flips closed→stale. Ties (same day) → the later physical line.
    let latest = lines[(0..lines.len())
        .max_by_key(|&i| (lead_date(lines[i]).as_deref().and_then(date_to_days), i))
        .unwrap()]; // lines is non-empty (checked above)
    if is_wrapped_up(latest) {
        ("closed".into(), lead_date(latest))
    } else {
        ("stale".into(), lead_date(latest))
    }
}

/// Extract the summary segment (last `|`-delimited field) from a Session-history line.
/// Used to populate lastSummary in historical session cards.
/// Returns None if the line has no `|` delimiter (or fewer than 3 fields).
fn extract_history_summary(line: &str) -> Option<String> {
    let trimmed = line.trim_start();
    if !trimmed.starts_with('-') {
        return None;
    }
    let content = trimmed.trim_start_matches('-').trim();
    let segments: Vec<&str> = content.split('|').collect();
    // Expect at least 3 segments: date | field2 | summary.
    if segments.len() >= 3 {
        let summary = segments[segments.len() - 1].trim();
        if !summary.is_empty() {
            return Some(summary.to_string());
        }
    }
    None
}

/// The summary segment of the NEWEST-dated `## Session history` line (the same line
/// `session_history_info` picks for the state). `None` when no history line carries a
/// summary yet — callers then show NO summary at all (never raw transcript output). This
/// is what a session's card/detail shows as its one-line "what was done", written by
/// `/ao:save-session` (in-progress) and `/ao:close-session`.
fn last_history_summary(content: &str) -> Option<String> {
    let hist = extract_section(content, "Session history")?;
    let lines: Vec<&str> = hist.lines().filter(|l| l.trim_start().starts_with('-')).collect();
    if lines.is_empty() {
        return None;
    }
    let latest = lines[(0..lines.len())
        .max_by_key(|&i| (lead_date(lines[i]).as_deref().and_then(date_to_days), i))
        .unwrap()];
    extract_history_summary(latest)
}

/// Extract the last text block from an assistant message, cleaning markdown and filtering noise.
/// Strips headers (`#`), code fences (```), collapses whitespace, and skips blocks < ~15 chars.
/// Used for live activity display on running sessions.
fn extract_last_activity_block(blocks: &[&str]) -> Option<String> {
    for block in blocks.iter().rev() {
        let cleaned = clean_markdown_block(block);
        if cleaned.len() >= 15 {
            return Some(cleaned);
        }
    }
    None
}

/// Clean markdown from a text block: strip headers (`#...`), code fences, collapse whitespace.
fn clean_markdown_block(text: &str) -> String {
    let mut result = String::new();
    for line in text.lines() {
        let trimmed = line.trim();
        // Skip header lines and code fences
        if trimmed.starts_with('#') || trimmed.starts_with("```") {
            continue;
        }
        if !trimmed.is_empty() {
            if !result.is_empty() {
                result.push(' ');
            }
            result.push_str(trimmed);
        }
    }
    // Collapse multiple spaces into one
    result.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Does a `## Session history` line mark a wrap-up (`/ao:close-session`)?
///
/// `/ao:close-session` stamps a summary entry tagged `… | session=<id> | …` with NO in-progress
/// marker. `/ao:save-session` writes the same shape but flagged `(in progress)` (still open), and
/// `/ao:start-session` writes a bootstrap line without `session=` — both stay `stale`. Older
/// `/ao:close-session` output used a `HH:MM → HH:MM` (or `?? → HH:MM`) time range instead of the
/// `session=` tag; still honoured for back-compat. (A `→` buried in a free-text summary
/// like "ADR 0028→0026" isn't preceded by HH:MM, so it doesn't false-positive.)
fn is_wrapped_up(line: &str) -> bool {
    // `/ao:save-session` checkpoints are explicitly mid-session — never a close.
    if line.contains("(in progress)") {
        return false;
    }
    // Current `/ao:close-session` format: a summary entry carrying `session=<id>`.
    if line.contains("session=") {
        return true;
    }
    // Legacy `/ao:close-session` format: a "HH:MM → HH:MM" (or "?? → HH:MM") time range.
    // Require the arrow to sit BETWEEN two clock tokens — left ends with HH:MM (or the
    // `??` placeholder), AND right STARTS with HH:MM. Checking only the left side let a
    // free-text line like "… 14:30 → discuss next steps" false-positive as a close.
    let Some(pos) = line.find('→') else {
        return false;
    };
    let left = line[..pos].trim_end();
    let right = line[pos + '→'.len_utf8()..].trim_start();
    (left.ends_with("??") || ends_with_hhmm(left)) && starts_with_hhmm(right)
}

/// The first 5 bytes read as `HH:MM` (two digits, colon, two digits).
fn starts_with_hhmm(s: &str) -> bool {
    is_hhmm(s.as_bytes())
}

/// The last 5 bytes read as `HH:MM`.
fn ends_with_hhmm(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() >= 5 && is_hhmm(&b[b.len() - 5..])
}

fn is_hhmm(b: &[u8]) -> bool {
    b.len() >= 5
        && b[0].is_ascii_digit()
        && b[1].is_ascii_digit()
        && b[2] == b':'
        && b[3].is_ascii_digit()
        && b[4].is_ascii_digit()
}

fn fv(fm: &HashMap<String, String>, key: &str) -> Value {
    fm.get(key).map(|s| Value::String(s.clone())).unwrap_or(Value::Null)
}

/// One pass over every category dir → all historical (non-running) sessions, each
/// tagged with its `historyStatus` bucket. Callers filter (one status) or partition
/// (all three) — doing the scan ONCE is the win: boot's badge-seed and every board
/// poll need all three buckets at once (previously 3 separate full scans each time).
fn scan_historical() -> Vec<Value> {
    let cfg = crate::config::load();
    let scan_dirs = cfg.get("scanDirs").and_then(Value::as_array).cloned().unwrap_or_default();

    // Exclude sessions that are currently live (running tab owns them). Cheap scan —
    // no transcript/git work (was a full get_sessions() that duplicated the running poll).
    let (running_ids, active_notes) = running_session_ids();
    // Codex and Copilot sessions running in the app's terminal, by canonical notes path.
    let live_agent: HashSet<String> = crate::pty::live_agent_notes().into_iter().collect();
    // Parsed once for the whole scan; latest_resumable_sid needs it per stub notes.md.
    let active_registry = load_active_sessions();

    let mut out = Vec::new();
    for sd in &scan_dirs {
        let base = match sd.get("base").and_then(Value::as_str) {
            Some(b) => b,
            None => continue,
        };
        let category = sd.get("category").and_then(Value::as_str).unwrap_or("");
        let root = sd.get("root").cloned().unwrap_or(Value::Null);
        let entries = match fs::read_dir(base) {
            Ok(e) => e,
            Err(_) => continue,
        };
        for entry in entries.flatten() {
            let dir = entry.path();
            if !dir.is_dir() {
                continue;
            }
            let notes = dir.join("notes.md");
            let content = match fs::read_to_string(&notes) {
                Ok(c) => c,
                Err(_) => continue,
            };
            let (mut hist_status, hist_date) = session_history_info(&content);
            let fm = parse_frontmatter(&content);
            let notes_path = notes.to_string_lossy().into_owned();
            // Effective resumable id: the frontmatter session_id when its conversation is
            // still on disk, else the latest id registered to this notes.md in
            // active-sessions.json. Both halves matter — a /ao:start-session stub leaves
            // session_id as a "to fill (…)" placeholder, and an id can also be well-formed
            // but DEAD (its transcript deleted, or a hand-edited/copied frontmatter).
            // Gating the fallback on shape alone let a dead-but-well-formed id shadow the
            // registered ids that do have a transcript, so Resume was never offered for
            // that workspace again — only Restart, permanently.
            // A Codex or Copilot session is resumed by its own CLI from its own transcript;
            // an agent value the app does not know is listed but never offered Resume.
            let agent = crate::agents::AgentId::parse(fm.get("agent").map(String::as_str));
            if !live_agent.is_empty() {
                let canon = fs::canonicalize(&notes).map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
                if live_agent.contains(&canon) || live_agent.contains(&notes_path) {
                    continue;
                }
            }
            let (eff_sid, agent_resumable) = match agent {
                Ok(crate::agents::AgentId::Claude) => (
                    pick_resumable_sid(
                        fm.get("session_id").map(String::as_str),
                        |s| read_transcript(s).found,
                        || latest_resumable_sid(&notes_path, &active_registry),
                    ),
                    None,
                ),
                Ok(a) => {
                    let sid = fm.get("session_id").filter(|s| is_resumable_sid(s)).cloned();
                    let found = sid.as_deref().is_some_and(|s| match a {
                        crate::agents::AgentId::Codex => crate::agents::codex::transcript_path(&crate::agents::codex::home(), s).is_some(),
                        _ => crate::agents::copilot::transcript_path(&crate::agents::copilot::home(), s).is_some(),
                    });
                    (sid, Some(found))
                }
                Err(_) => (fm.get("session_id").cloned(), Some(false)),
            };
            let tr = if agent_resumable.is_some() { None } else { eff_sid.as_deref().map(read_transcript) };
            // A "closed" session whose transcript kept growing after the close was
            // reopened (resumed) + worked on without re-closing → surface it as stale
            // (open work) rather than closed. Resume/restart-session don't write the notes,
            // so the transcript is the only reliable signal; genuinely-closed sessions,
            // untouched since, stay closed.
            if hist_status == "closed" {
                if let (Some(t), Some(date)) = (tr.as_ref(), hist_date.as_deref()) {
                    if reopened_after_close(t, date, &notes_path) {
                        hist_status = "stale".to_string();
                    }
                }
            }
            // Lifecycle bucket (closed | stale | archived) is carried on each session
            // as `historyStatus`; the caller filters/partitions. Exclude live sessions
            // (the Running tab owns them) regardless of bucket.
            if let Some(sid) = eff_sid.as_ref() {
                if running_ids.contains(sid) {
                    continue;
                }
            }
            if active_notes.contains(&notes_path) {
                continue;
            }
            // A managed session that's currently LIVE belongs to the Running tab — even
            // when it's de-registered from active-sessions.json (e.g. an archived/closed
            // session resumed directly). get_sessions recovers it into Running via the
            // same `session=<id>` history link, so exclude it here to avoid double-listing.
            if running_ids.iter().any(|sid| notes_records_session(&content, sid)) {
                continue;
            }

            let updated_at = fs::metadata(&notes)
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| Value::from(d.as_millis() as f64))
                .unwrap_or(Value::Null);
            let name = fm.get("name").cloned().unwrap_or_else(|| {
                dir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
            });
            let cat = fm.get("category").cloned().unwrap_or_else(|| category.to_string());

            // Resume is keyed by the dir `claude` was LAUNCHED from (not where it
            // later cd'd to) — use the transcript's first cwd. Fall back to the
            // category's root (the parent of <root>/<CAT>) so a session resumes
            // from the configured root, not the home directory.
            let root_dir = std::path::Path::new(base)
                .parent()
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_default();
            // Resumable only if the transcript still exists (else --resume can't
            // find the conversation — the UI should offer Restart instead).
            let resumable = agent_resumable.unwrap_or_else(|| tr.as_ref().map(|t| t.found).unwrap_or(false));
            // PR links: explicit frontmatter wins; else (REVIEW only) the PR URL pasted
            // into the transcript, disambiguated by the number in the session name.
            let pr_urls = tr.as_ref().map(|t| t.pr_urls.as_slice()).unwrap_or(&[]);
            let (pr_link, pr_links) = link_fields(resolve_pr_links(
                frontmatter_values(&content, "pr_link", "pr_links"),
                &cat,
                pr_urls,
                name.as_str(),
            ));
            let (ticket, tickets) =
                link_fields(frontmatter_values(&content, "ticket", "tickets"));
            // Last real activity from the transcript (e.g. Pause kills the pty without
            // touching notes.md, so its mtime can be a stale prior save/close — the
            // renderer takes the MORE RECENT of updatedAt vs lastActivityAt for the age
            // pill, so a same-day Pause doesn't display a days-old "last activity").
            let last_activity_at = tr.as_ref().and_then(|t| t.last_activity_at.clone());
            let start_in = parse_frontmatter(&content).get("start_in").cloned();
            let launch = tr.as_ref().and_then(|t| t.launch_cwd.clone());
            let cwd = session_dir(start_in.as_deref(), launch.as_deref(), space_root_for_notes(&cfg, &notes_path))
                .unwrap_or(root_dir);

            let last_summary = last_history_summary(&content);

            out.push(json!({
                "notesPath": notes_path,
                "sessionId": eff_sid.clone().map(Value::String).unwrap_or(Value::Null),
                "agent": fm.get("agent").map(|a| a.trim()).filter(|a| !a.is_empty()).unwrap_or("claude"),
                // A collab session: no terminal, so no Resume, Restart or pinned skills.
                "collab": fm.get("collab_mode").cloned().map(Value::String).unwrap_or(Value::Null),
                "collabThread": fm.get("collab_mode").and_then(|_| extract_section(&content, "Collab thread")).map(Value::String).unwrap_or(Value::Null),
                "cwd": cwd,
                "resumable": resumable,
                "category": cat,
                "root": root.clone(),
                "ticket": ticket,
                "tickets": tickets,
                "ticketStates": frontmatter_values(&content, "ticket_state", "ticket_states"),
                "name": name,
                "branch": fv(&fm, "branch"),
                "prLink": pr_link,
                "prLinks": pr_links,
                "startedAt": fv(&fm, "started_at"),
                "updatedAt": updated_at,
                "lastActivityAt": last_activity_at,
                "state": hist_status.clone(),   // stale | closed | archived
                "historyStatus": hist_status,
                "historyDate": hist_date,
                "goal": extract_section(&content, "Goal").map(Value::String).unwrap_or(Value::Null),
                "nextSteps": extract_section(&content, "Next steps").map(Value::String).unwrap_or(Value::Null),
                "lastSummary": last_summary.map(Value::String).unwrap_or(Value::Null),
            }));
        }
    }
    flush_folds();
    out
}

/// Sessions in a single lifecycle bucket (stale | closed | archived). One scan,
/// filtered — used when a single tab is visited.
#[tauri::command(async)]
pub fn get_historical_sessions(status: String) -> Vec<Value> {
    annotated(scan_historical())
        .into_iter()
        .filter(|s| s.get("historyStatus").and_then(Value::as_str) == Some(status.as_str()))
        .collect()
}

/// All three buckets from ONE scan: `{ stale, closed, archived }`. Used by the boot
/// badge-seed and the board index, which both need every bucket at once — replaces
/// three separate full directory scans with one.
#[tauri::command(async)]
pub fn get_historical_sessions_all() -> Value {
    bucket_by_status(annotated(scan_historical()))
}

fn annotated(mut v: Vec<Value>) -> Vec<Value> {
    crate::advisors::annotate(&mut v);
    v
}

/// Partition tagged historical sessions into `{ stale, closed, archived }`. Pure (no
/// I/O) → unit-tested. `stale` is the default bucket (open work, terminal gone).
fn bucket_by_status(all: Vec<Value>) -> Value {
    let (mut stale, mut closed, mut archived) = (Vec::new(), Vec::new(), Vec::new());
    for s in all {
        match s.get("historyStatus").and_then(Value::as_str) {
            Some("closed") => closed.push(s),
            Some("archived") => archived.push(s),
            _ => stale.push(s),
        }
    }
    json!({ "stale": stale, "closed": closed, "archived": archived })
}

#[cfg(test)]
mod tests {

    // Claude Code has been seen leaving a stray `}` after a pidfile's object (a shorter
    // rewrite over a longer one). The session must still read as running.
    #[test]
    fn a_pidfile_with_trailing_bytes_still_parses() {
        use super::parse_pidfile;
        let d = parse_pidfile(r#"{"pid":7,"sessionId":"s","status":"busy"}}"#).unwrap();
        assert_eq!(d["sessionId"], "s");
        assert!(parse_pidfile(r#"{"pid":7,"sessionId":"s"}"#).is_some());
        assert!(parse_pidfile(r#"{"pid":7,"sess"#).is_none());
        assert!(parse_pidfile("").is_none());
        assert!(parse_pidfile("[1]").is_none());
    }

    // The folds survive a restart: launch reads them back instead of folding 700 MB again.
    #[test]
    fn folds_are_kept_on_disk_and_read_back() {
        let dir = std::env::temp_dir().join(format!("ao-fold-disk-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("t.jsonl");
        std::fs::write(&path, (0..6).map(line).collect::<String>()).unwrap();
        let (folded, t) = super::fold_file(&path, None).unwrap();
        let meta = std::fs::metadata(&path).unwrap();
        let mut map = std::collections::HashMap::new();
        map.insert("sid-1".to_string(), (path.clone(), meta.len(), meta.modified().ok(), t.clone(), folded));
        let store = dir.join("cache.json");
        super::save_folds(&store, &map).unwrap();
        let back = super::load_folds(&store);
        let (p2, len2, m2, t2, f2) = back.get("sid-1").unwrap();
        assert_eq!((p2, *len2, *m2, *f2), (&path, meta.len(), meta.modified().ok(), folded));
        assert_eq!(fold_key(t2), fold_key(&t));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_damaged_fold_store_is_an_empty_cache() {
        let dir = std::env::temp_dir().join(format!("ao-fold-bad-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let store = dir.join("cache.json");
        std::fs::write(&store, "{not json").unwrap();
        assert!(super::load_folds(&store).is_empty());
        assert!(super::load_folds(&dir.join("absent.json")).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    // A transcript that grows is folded from where the last fold stopped. The fold of the
    // pieces must equal the fold of the whole: every field, the PR links with their repeats.
    fn fold_key(t: &super::Transcript) -> String {
        format!("{:?}", (&t.git_branch, &t.pr_link, &t.pr_urls, &t.last_activity, &t.last_activity_at, &t.cwd, &t.launch_cwd, &t.continued_in, t.found))
    }

    fn line(i: usize) -> String {
        format!(
            "{{\"type\":\"assistant\",\"cwd\":\"/w/{i}\",\"gitBranch\":\"b{i}\",\"timestamp\":\"t{i}\",\"message\":{{\"content\":[{{\"type\":\"text\",\"text\":\"Opened https://github.com/o/r/pull/{} and done {i}.\"}}]}}}}\n",
            i % 3
        )
    }

    #[test]
    fn a_growing_transcript_folds_in_pieces_to_the_same_result() {
        let dir = std::env::temp_dir().join(format!("ao-fold-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("t.jsonl");
        let all: String = (0..40).map(line).collect();
        std::fs::write(&path, &all).unwrap();
        let (_, whole) = super::fold_file(&path, None).unwrap();

        std::fs::write(&path, (0..10).map(line).collect::<String>()).unwrap();
        let mut prev = super::fold_file(&path, None).unwrap();
        // A line caught half written is not folded until it is whole.
        let rest: String = (10..40).map(line).collect();
        let (head, tail) = rest.split_at(rest.len() / 2 + 7);
        std::fs::write(&path, format!("{}{}", (0..10).map(line).collect::<String>(), head)).unwrap();
        prev = super::fold_file(&path, Some(prev)).unwrap();
        std::fs::write(&path, &all).unwrap();
        let _ = tail;
        let (end, pieces) = super::fold_file(&path, Some(prev)).unwrap();
        assert_eq!(fold_key(&pieces), fold_key(&whole));
        assert_eq!(end, all.len() as u64);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_transcript_that_shrank_is_folded_again_from_the_start() {
        let dir = std::env::temp_dir().join(format!("ao-fold-shrink-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("t.jsonl");
        std::fs::write(&path, (0..20).map(line).collect::<String>()).unwrap();
        let prev = super::fold_file(&path, None).unwrap();
        std::fs::write(&path, (100..103).map(line).collect::<String>()).unwrap();
        let (_, again) = super::fold_file(&path, Some(prev)).unwrap();
        let (_, fresh) = super::fold_file(&path, None).unwrap();
        assert_eq!(fold_key(&again), fold_key(&fresh));
        assert_eq!(again.launch_cwd.as_deref(), Some("/w/100"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_last_line_without_a_newline_is_folded_once() {
        let dir = std::env::temp_dir().join(format!("ao-fold-nl-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("t.jsonl");
        let body: String = (0..5).map(line).collect();
        std::fs::write(&path, body.trim_end_matches('\n')).unwrap();
        let prev = super::fold_file(&path, None).unwrap();
        assert_eq!(prev.1.last_activity_at.as_deref(), Some("t4"));
        std::fs::write(&path, format!("{}{}", body, line(5))).unwrap();
        let (_, t) = super::fold_file(&path, Some(prev)).unwrap();
        let (_, whole) = super::fold_file(&path, None).unwrap();
        assert_eq!(fold_key(&t), fold_key(&whole));
        let _ = std::fs::remove_dir_all(&dir);
    }
    use super::remember_identity;
    use super::session_dir;

    // Restart with the transcript gone read the space root only, so a session started in a
    // chosen folder restarted outside it.
    #[test]
    fn a_restart_from_notes_goes_back_to_the_recorded_folder() {
        let tmp = std::env::temp_dir().join(format!("ao-slug-dir-{}", std::process::id()));
        let base = tmp.join("space").join("FEAT");
        let chosen = tmp.join("code");
        std::fs::create_dir_all(base.join("s1")).unwrap();
        std::fs::create_dir_all(&chosen).unwrap();
        let notes = base.join("s1").join("notes.md");
        std::fs::write(&notes, format!("---\nname: s1\nstart_in: {}\n---\n", chosen.display())).unwrap();
        assert_eq!(super::restart_dir(&notes, &base), Some(chosen.to_string_lossy().to_string()));
        std::fs::write(&notes, "---\nname: s1\n---\n").unwrap();
        assert_eq!(super::restart_dir(&notes, &base), Some(tmp.join("space").to_string_lossy().to_string()));
        let _ = std::fs::remove_dir_all(&tmp);
    }

    // A session works in its space root unless the user chose a Start-in folder; the
    // folder its conversation started in is not a choice.
    #[test]
    fn a_session_resumes_in_its_start_in_folder_else_its_space_root() {
        let tmp = std::env::temp_dir().join(format!("ao-session-dir-{}", std::process::id()));
        let chosen = tmp.join("repo");
        std::fs::create_dir_all(&chosen).unwrap();
        let chosen = chosen.to_string_lossy().to_string();
        let gone = tmp.join("moved-away").to_string_lossy().to_string();
        let space = Some("/w".to_string());
        // The recorded Start-in folder wins.
        assert_eq!(session_dir(Some(&chosen), None, space.clone()), Some(chosen.clone()));
        // No Start-in folder: the space root, wherever the conversation happened to start.
        assert_eq!(session_dir(None, Some(&chosen), space.clone()), space);
        let home = tmp.to_string_lossy().to_string();
        assert_eq!(session_dir(None, Some(&home), space.clone()), space);
        // A Start-in folder that no longer exists falls back to the space root.
        assert_eq!(session_dir(Some(&gone), Some(&gone), space.clone()), space);
        // With no space either, whatever folder is known.
        assert_eq!(session_dir(None, Some(&chosen), None), Some(chosen.clone()));
        assert_eq!(session_dir(Some(&gone), None, None), Some(gone.clone()));
        assert_eq!(session_dir(None, None, None), None);
        let _ = std::fs::remove_dir_all(&tmp);
    }
    use std::collections::HashMap;
    #[test]
    fn a_pid_is_identified_once_while_it_lives_and_forgotten_when_it_dies() {
        let mut seen: HashMap<i64, bool> = HashMap::new();
        let mut asked = 0;
        assert!(remember_identity(&mut seen, 41, true, || { asked += 1; true }));
        assert!(remember_identity(&mut seen, 41, true, || { asked += 1; true }));
        assert_eq!(asked, 1, "a live pid already identified is not asked again");
        assert!(!remember_identity(&mut seen, 41, false, || { asked += 1; true }));
        assert!(!seen.contains_key(&41), "a dead pid is forgotten, so a reused one is asked afresh");
        assert!(!remember_identity(&mut seen, 41, true, || { asked += 1; false }));
        assert_eq!(asked, 2);
    }


    // A pidfile left by a crash names a pid the kernel hands out again after a reboot. The
    // process now behind it answers kill(pid, 0) but is not Claude Code, so it is not alive.
    #[test]
    fn a_live_process_that_is_not_claude_code_is_not_a_live_session() {
        let mut child = std::process::Command::new("sleep").arg("30").spawn().unwrap();
        let verdict = super::alive(child.id() as i64);
        let _ = child.kill();
        let _ = child.wait();
        assert!(!verdict, "a `sleep` that reused the pid must not read as a running session");
    }

    #[test]
    fn claude_code_is_recognised_from_every_comm_ps_reports_for_it() {
        use super::is_session_comm;
        // As observed on macOS for real sessions, plus Linux's 15-char comm for an npm install.
        for comm in [
            "claude",
            "/Users/me/.local/bin/claude",
            "/Users/me/.local/share/claude/ClaudeCode.app/Contents/MacOS/claude",
            "/Users/me/.local/share/claude/versions/2.1.278",
            "claude bg-pty-host",
            "node",
            "/usr/local/bin/node",
        ] {
            assert!(is_session_comm(comm), "{comm} is Claude Code");
        }
        for comm in ["", "sleep", "/bin/bash", "2.1.278", "claudette", "/opt/claude-tools/python3", "launchd"] {
            assert!(!is_session_comm(comm), "{comm} is not Claude Code");
        }
    }

    #[test]
    fn a_version_named_comm_is_claude_code_only_when_its_command_line_says_so() {
        use super::is_session_process;
        assert!(is_session_process("2.1.278", "claude --resume abc"), "Linux native installer");
        assert!(is_session_process("2.1.278", "/home/me/.local/bin/claude"));
        assert!(!is_session_process("2.1.278", "python3 serve.py"));
        assert!(!is_session_process("sleep", "claude"), "only a version-named comm gets the second chance");
        assert!(!is_session_process("", "claude"));
    }

    // A conversation continued elsewhere leaves its process parked and its pidfile frozen:
    // the dot stayed green for ever on a real session whose status had not moved in 14.7 h.
    #[test]
    fn following_continued_in_lands_on_the_conversation_that_lives() {
        let chain = |s: &str| match s {
            "a" => Some("b".to_string()),
            _ => None,
        };
        assert_eq!(follow_continued("a", chain), "b");
        assert_eq!(follow_continued("b", chain), "b", "a live session follows nothing");
    }

    #[test]
    fn a_chain_of_several_hops_is_followed_to_its_end() {
        let chain = |s: &str| match s {
            "a" => Some("b".to_string()),
            "b" => Some("c".to_string()),
            _ => None,
        };
        assert_eq!(follow_continued("a", chain), "c");
    }

    #[test]
    fn a_cycle_stops_instead_of_hanging_every_poll() {
        let cycle = |s: &str| Some(if s == "a" { "b" } else { "a" }.to_string());
        let out = follow_continued("a", cycle);
        assert!(out == "a" || out == "b", "bounded, whatever it settles on: {out}");
    }

    #[test]
    fn a_self_reference_or_an_empty_id_is_not_followed() {
        assert_eq!(follow_continued("a", |_| Some("a".to_string())), "a");
        assert_eq!(follow_continued("a", |_| Some(String::new())), "a");
    }

    #[test]
    fn a_chain_longer_than_the_bound_stops_rather_than_walking_for_ever() {
        // every id points at the next number; without the bound this never returns
        let endless = |s: &str| s.parse::<u32>().ok().map(|n| (n + 1).to_string());
        assert_eq!(follow_continued("0", endless), "4", "four hops, then it stops");
    }

    use super::{
        follow_continued, head_until_user_turn,
        bucket_by_status, date_to_days, discover_meta_lines, extract_pr_urls, frontmatter_values,
        lead_date, is_resumable_sid, merge_links, notes_records_session, parse_frontmatter,
        preview_ends,
        pick_pr_url, pick_resumable_sid, reopened_after_close, resolve_pr_links, root_for_notes_path,
        space_root_for_notes,
        session_history_info, Transcript, UnmanagedRow,
    };
    use crate::is_valid_session_id;
    use serde_json::json;

    #[test]
    fn select_unmanaged_page_paginates_and_reports_the_full_total() {
        use std::collections::HashSet;
        let mut managed = HashSet::new();
        managed.insert("managed-1".to_string());

        // 50 candidates (ascending mtime) + one managed + one skipped.
        let mut rows: Vec<UnmanagedRow> = Vec::new();
        for i in 0..50u64 {
            rows.push((i, format!("sid-{i}"), Some(format!("title {i}")), Some("/tmp/x".into()), false));
        }
        rows.push((999, "managed-1".to_string(), Some("m".into()), Some("/tmp".into()), false));
        rows.push((998, "skipme".to_string(), Some("s".into()), Some("/tmp".into()), true));

        // First page: newest first, and `total` counts every survivor — not the page.
        let p0 = super::select_unmanaged_page(rows.clone(), &managed, 20, 0);
        assert_eq!(p0["total"], 50);
        let a = p0["sessions"].as_array().unwrap();
        assert_eq!(a.len(), 20);
        assert_eq!(a[0]["sessionId"], "sid-49");

        // Second page continues where the first stopped (no overlap, no gap).
        let p1 = super::select_unmanaged_page(rows.clone(), &managed, 20, 20);
        let b = p1["sessions"].as_array().unwrap();
        assert_eq!(b.len(), 20);
        assert_eq!(b[0]["sessionId"], "sid-29");

        // Last page is short, and an offset past the end yields an empty page, not an error.
        assert_eq!(super::select_unmanaged_page(rows.clone(), &managed, 20, 40)["sessions"].as_array().unwrap().len(), 10);
        assert_eq!(super::select_unmanaged_page(rows, &managed, 20, 999)["sessions"].as_array().unwrap().len(), 0);
    }

    #[test]
    fn sid_validator_blocks_path_traversal() {
        // The shared validator also guards the `{sid}.jsonl` path built here — the
        // path-shaped rejections are THIS module's contract, so they're locked here.
        assert!(is_valid_session_id("b59fd8e8-fe1e-4ac5-bf6d-9a242a7f900f"));
        assert!(is_valid_session_id("abc_123-XYZ"));
        assert!(!is_valid_session_id("../../.ssh/id_rsa")); // slashes + dots → traversal
        assert!(!is_valid_session_id("a.b")); // a dot would let `{sid}.jsonl` climb dirs
        assert!(!is_valid_session_id("a/b")); // path separator
    }

    #[test]
    fn is_resumable_sid_accepts_uuid_rejects_placeholder() {
        assert!(is_resumable_sid("b59fd8e8-fe1e-4ac5-bf6d-9a242a7f900f"));
        // /ao:start-session "to fill (…)" stub is not a resumable id → UI offers Restart only.
        assert!(!is_resumable_sid("to fill (open the parallel session, then /ao:restart-session X)"));
        assert!(!is_resumable_sid(""));
        assert!(!is_resumable_sid("short"));
    }

    #[test]
    fn pick_resumable_sid_falls_back_when_the_frontmatter_transcript_is_gone() {
        let live = "5b5c37b2-1c78-4486-beaf-261648f212b8";
        let dead = "20d009c0-225e-45f8-8b69-903843fa755c";
        let alive = |s: &str| s == live;

        // Regression: a well-formed frontmatter id whose transcript was deleted must not
        // shadow a registered id that still has one — that left the workspace offering
        // Restart and never Resume, permanently.
        assert_eq!(
            pick_resumable_sid(Some(dead), alive, || Some(live.to_string())),
            Some(live.to_string())
        );

        // A live frontmatter id wins, and the registered scan is never run.
        assert_eq!(
            pick_resumable_sid(Some(live), alive, || panic!("must not scan when fm id is live")),
            Some(live.to_string())
        );

        // The /ao:start-session placeholder case the fallback was originally written for.
        assert_eq!(
            pick_resumable_sid(Some("to fill (open the parallel session)"), alive, || Some(
                live.to_string()
            )),
            Some(live.to_string())
        );

        // Nothing resumable anywhere: keep the frontmatter id so the UI can still name the
        // session, even though `resumable` will end up false for it.
        assert_eq!(pick_resumable_sid(Some(dead), alive, || None), Some(dead.to_string()));

        // No frontmatter id at all (a stub with the key omitted) and nothing registered.
        assert_eq!(pick_resumable_sid(None, alive, || None), None);
    }

    #[test]
    fn brutus_runs_are_not_offered_for_import() {
        let mine = crate::brutus_home::dir().to_string_lossy().into_owned();
        let rows = vec![
            (2, "a".to_string(), Some("t".to_string()), Some(mine), false),
            (1, "b".to_string(), Some("t".to_string()), Some("/w/x".to_string()), false),
        ];
        let kept = super::sorted_unmanaged(rows, &std::collections::HashSet::new());
        let ids: Vec<_> = kept.iter().map(|v| v["sessionId"].as_str().unwrap().to_string()).collect();
        assert_eq!(ids, vec!["b"]);
    }

    #[test]
    fn frontmatter_values_reads_primary_then_extras() {
        // The documented shape: primary scalar + a block list of extras.
        let fm = "---\nname: x\npr_link: https://github.com/o/r/pull/12\npr_links:\n  - https://github.com/o/r/pull/15\n  - https://github.com/o/r/pull/18\nbranch: b\n---\nbody";
        assert_eq!(
            frontmatter_values(fm, "pr_link", "pr_links"),
            vec![
                "https://github.com/o/r/pull/12",
                "https://github.com/o/r/pull/15",
                "https://github.com/o/r/pull/18"
            ]
        );
        // The block ends at the next key — `branch` must not be swallowed as an item.
        assert_eq!(parse_frontmatter(fm).get("branch").map(String::as_str), Some("b"));
        // A list item's URL colon must not register as a key (the junk `- https` case).
        assert!(!parse_frontmatter(fm).contains_key("- https"));
    }

    #[test]
    fn frontmatter_values_tolerates_hand_written_shapes() {
        // Extras only, no primary → still a list (someone hand-edited the file).
        let only_plural = "---\ntickets:\n  - FEAT-1\n  - FEAT-2\n---\nbody";
        assert_eq!(frontmatter_values(only_plural, "ticket", "tickets"), vec!["FEAT-1", "FEAT-2"]);
        // Flow list, quoted items, and a plural written as a lone scalar.
        let flow = "---\ntickets: [FEAT-1, \"FEAT-2\"]\n---\nbody";
        assert_eq!(frontmatter_values(flow, "ticket", "tickets"), vec!["FEAT-1", "FEAT-2"]);
        let scalar_plural = "---\ntickets: FEAT-9\n---\nbody";
        assert_eq!(frontmatter_values(scalar_plural, "ticket", "tickets"), vec!["FEAT-9"]);
        // A value repeated across both keys appears once, primary order kept.
        let dup = "---\nticket: FEAT-1\ntickets:\n  - FEAT-1\n  - FEAT-2\n---\nbody";
        assert_eq!(frontmatter_values(dup, "ticket", "tickets"), vec!["FEAT-1", "FEAT-2"]);
        // Legacy single-key notes.md (every session written before this feature).
        let legacy = "---\nticket: FEAT-7\n---\nbody";
        assert_eq!(frontmatter_values(legacy, "ticket", "tickets"), vec!["FEAT-7"]);
        // Nothing declared, and no frontmatter at all → empty, never a panic.
        assert!(frontmatter_values("---\nname: x\n---\nbody", "ticket", "tickets").is_empty());
        assert!(frontmatter_values("# plain\n", "ticket", "tickets").is_empty());
    }

    #[test]
    fn resolve_pr_links_prefers_frontmatter_then_review_transcript() {
        let fm = vec!["https://github.com/o/r/pull/1".to_string()];
        let urls = vec!["https://github.com/o/r/pull/9".to_string()];
        // Frontmatter wins outright, whatever the category.
        assert_eq!(resolve_pr_links(fm.clone(), "FEAT", &urls, "x"), fm);
        // No frontmatter: REVIEW guesses ONE link from the transcript, others get none.
        assert_eq!(resolve_pr_links(vec![], "REVIEW", &urls, "x"), urls);
        assert!(resolve_pr_links(vec![], "FEAT", &urls, "x").is_empty());
    }

    #[test]
    fn merge_links_keeps_primary_order_and_drops_repeats() {
        let out = merge_links(vec!["FEAT-1".into()], vec!["FEAT-2".into(), "FEAT-1".into()]);
        assert_eq!(out, vec!["FEAT-1", "FEAT-2"]);
        // Blank extras are dropped, not emitted as empty entries.
        assert_eq!(merge_links(vec![], vec!["  ".into(), "FEAT-3".into()]), vec!["FEAT-3"]);
    }

    #[test]
    fn notes_records_session_links_live_id_via_history_line() {
        let content = "## Session history\n- 2026-06-04 | ARCHIVED | archived via /archive\n\
            - 2026-06-08 | session=b96f3fd7-2b41-4ba9-b584-fad5dcb850f8 | handoff written\n";
        // The exact live id recorded in a `session=` line is found…
        assert!(notes_records_session(content, "b96f3fd7-2b41-4ba9-b584-fad5dcb850f8"));
        // …an unrelated id is not, and an empty id never matches.
        assert!(!notes_records_session(content, "deadbeef-0000-0000-0000-000000000000"));
        assert!(!notes_records_session(content, ""));
    }

    // The rule: a session opens at the root of ITS space. Not where claude was first
    // started — that made the directory a property of history, so moving a space in
    // Settings left old sessions opening at the old place.
    #[test]
    fn space_root_is_resolved_from_the_session_notes() {
        let cfg = json!({
            "roots": [{"name": "Work", "path": "/w"}, {"name": "Perso", "path": "/p"}],
            "scanDirs": [
                {"category": "BUG", "base": "/w/BUG", "root": "Work"},
                {"category": "PERSO", "base": "/p/PERSO", "root": "Perso"},
            ],
        });
        assert_eq!(space_root_for_notes(&cfg, "/w/BUG/T-1/notes.md"), Some("/w".into()));
        assert_eq!(space_root_for_notes(&cfg, "/p/PERSO/thing/notes.md"), Some("/p".into()));
    }

    #[test]
    fn space_root_is_none_outside_every_space() {
        // An unmanaged session, or notes parked outside the configured roots: nothing to
        // resolve, so the caller keeps what it recorded.
        let cfg = json!({
            "roots": [{"name": "Work", "path": "/w"}],
            "scanDirs": [{"category": "BUG", "base": "/w/BUG", "root": "Work"}],
        });
        assert_eq!(space_root_for_notes(&cfg, "/elsewhere/x/notes.md"), None);
    }

    #[test]
    fn space_root_survives_a_root_that_lost_its_definition() {
        // scanDirs names a root that `roots` no longer lists (a hand-edited config).
        let cfg = json!({
            "roots": [{"name": "Work", "path": "/w"}],
            "scanDirs": [{"category": "OLD", "base": "/gone/OLD", "root": "Ghost"}],
        });
        assert_eq!(space_root_for_notes(&cfg, "/gone/OLD/x/notes.md"), None);
    }

    #[test]
    fn root_for_notes_path_matches_longest_base_and_handles_unknown() {
        let cfg = json!({
            "scanDirs": [
                { "category": "FEAT", "base": "/w/FEAT", "root": "Work" },
                { "category": "PERSO", "base": "/p/PERSO", "root": "Perso" },
                // Same category name under a second root — the longer base must win.
                { "category": "AI-SYSTEM", "base": "/w/AI-SYSTEM", "root": "Work" },
                { "category": "AI-SYSTEM", "base": "/p/AI-SYSTEM", "root": "Perso" },
            ]
        });
        let root = |p: &str| root_for_notes_path(&cfg, p);
        assert_eq!(root("/w/FEAT/my-slug/notes.md"), json!("Work"));
        assert_eq!(root("/p/PERSO/x/notes.md"), json!("Perso"));
        assert_eq!(root("/p/AI-SYSTEM/x/notes.md"), json!("Perso"));
        assert_eq!(root("/w/AI-SYSTEM/x/notes.md"), json!("Work"));
        // Component-aware: a sibling that merely shares a string prefix with a base
        // (FEAT vs FEAT-bug) must NOT be tagged — only a real path-component match counts.
        assert_eq!(root("/w/FEAT-bug/x/notes.md"), json!(null));
        // Outside every configured root → Null (renderer shows it under all roots).
        assert_eq!(root("/tmp/elsewhere/notes.md"), json!(null));
    }

    #[test]
    fn parse_frontmatter_strips_quotes_drops_empty_requires_closing() {
        let fm = "---\nname: \"My Session\"\ncategory: FEAT\nempty: \nticket: 'ABC-1'\n---\nbody";
        let m = parse_frontmatter(fm);
        assert_eq!(m.get("name").map(String::as_str), Some("My Session"));
        assert_eq!(m.get("category").map(String::as_str), Some("FEAT"));
        assert_eq!(m.get("ticket").map(String::as_str), Some("ABC-1"));
        assert!(!m.contains_key("empty")); // empty value → dropped (treated as absent)
        assert!(parse_frontmatter("---\nname: x\nno closing marker").is_empty()); // no closing ---
        assert!(parse_frontmatter("# just a heading\n").is_empty()); // no frontmatter
    }

    #[test]
    fn lead_date_finds_first_date_with_optional_time() {
        assert_eq!(lead_date("- 2026-06-10 14:43 | x").as_deref(), Some("2026-06-10 14:43"));
        assert_eq!(lead_date("- 2026-06-10 | x").as_deref(), Some("2026-06-10"));
        assert_eq!(lead_date("no date here"), None);
    }

    #[test]
    fn session_history_info_recognises_close_save_start_archive() {
        let status = |hist: &str| {
            let content = format!("## Goal\nx\n\n## Session history\n{hist}\n");
            session_history_info(&content).0
        };
        // /ao:close-session — current format: `… | session=<id> | summary`, no (in progress)
        assert_eq!(
            status("- 2026-06-19 21:11 | session=abc | transcript=/p.jsonl | Merged the fix"),
            "closed"
        );
        // /ao:save-session checkpoint — same shape but explicitly mid-session
        assert_eq!(
            status("- 2026-06-19 19:22 (in progress) | session=abc | transcript=/p.jsonl | Triaged"),
            "stale"
        );
        // /ao:start-session bootstrap — no session= marker
        assert_eq!(status("- 2026-06-18 16:53 — session started (BUG | slug | TICKET)."), "stale");
        // legacy /ao:close-session — leading "HH:MM → HH:MM" time range
        assert_eq!(status("- 2026-06-10 | 09:00 → 11:30 | wrapped up"), "closed");
        // a /ao:save-session AFTER a close (reopened, last line in progress) → stale
        assert_eq!(
            status("- 2026-06-18 | session=abc | closed it\n- 2026-06-19 (in progress) | session=abc | back at it"),
            "stale"
        );
        // the genuine "| ARCHIVED |" marker wins regardless of position
        assert_eq!(
            status("- 2026-06-19 | session=abc | done\n- 2026-06-20 | ARCHIVED | archived via /ao:archive-session"),
            "archived"
        );
        // the WORD "archived" in summary prose must NOT classify the session as archived
        assert_eq!(
            status("- 2026-06-19 | session=abc | archived the old branch and shipped the fix"),
            "closed"
        );
        // no history section → stale
        assert_eq!(session_history_info("## Goal\nx\n").0, "stale");
    }

    #[test]
    fn legacy_arrow_close_needs_a_clock_on_both_sides() {
        let status = |hist: &str| {
            let content = format!("## Session history\n{hist}\n");
            session_history_info(&content).0
        };
        // genuine legacy close range → closed
        assert_eq!(status("- 2026-06-10 | 09:00 → 11:30 | wrapped up"), "closed");
        // dashboard close_session fallback shape "?? → HH:MM" → closed
        assert_eq!(status("- 2026-06-10 ?? → 14:30 | closed from the dashboard"), "closed");
        // free-text with a clock time BEFORE an arrow → NOT a close (was the false positive)
        assert_eq!(status("- 2026-06-11 | synced at 14:30 → follow up tomorrow"), "stale");
        // clock on the left but prose on the right → NOT a close
        assert_eq!(status("- 2026-06-11 10:45 → ship it"), "stale");
        // `??` on the left but no clock on the right → NOT a close
        assert_eq!(status("- 2026-06-11 ?? → ship it"), "stale");
    }

    #[test]
    fn session_history_info_uses_newest_dated_entry_not_last_physical_line() {
        // Out-of-order history: the close (06-20) sits ABOVE an older entry (06-18).
        // The state + date must come from the newest-dated line, else the stale 06-18
        // date trips reopened_after_close and the session wrongly reads as stale.
        let content = "## Session history\n\
            - 2026-06-20 00:03 | session=abc | Closed for the weekend\n\
            - 2026-06-18 16:01 | session=abc | earlier CI rerun note\n";
        let (status, date) = session_history_info(content);
        assert_eq!(status, "closed");
        assert_eq!(date.as_deref(), Some("2026-06-20 00:03"));
    }

    #[test]
    fn a_legacy_collab_turn_is_not_offered_for_import() {
        use super::LEGACY_COLLAB_TURN_MARK;
        let prompt = format!("You are the author in a collab.\n{LEGACY_COLLAB_TURN_MARK}\nadd a retry");
        let line = serde_json::json!({ "type": "user", "cwd": "/w/app", "message": { "content": prompt } }).to_string();
        let (_, _, skip) = discover_meta_lines(vec![line].into_iter());
        assert!(skip, "a turn the app ran is not a session to import");
    }

    #[test]
    fn discover_meta_lines_takes_first_real_user_msg_and_first_cwd() {
        let lines = vec![
            r#"{"type":"user","cwd":"/Users/dev/proj","message":{"content":"<system-reminder>ctx</system-reminder>"}}"#.to_string(),
            r#"{"type":"assistant","cwd":"/Users/dev/proj","message":{"content":[{"type":"text","text":"working"}]}}"#.to_string(),
            r#"{"type":"user","cwd":"/Users/dev/elsewhere","message":{"content":"Fix the checkout bug"}}"#.to_string(),
        ];
        let (title, cwd, skip) = discover_meta_lines(lines.into_iter());
        assert_eq!(title.as_deref(), Some("Fix the checkout bug")); // injected noise skipped
        assert_eq!(cwd.as_deref(), Some("/Users/dev/proj")); // FIRST cwd (launch dir)
        assert!(!skip); // a plain session (no command markup) is kept
        // A skill-opened transcript with NOTHING a person typed is an automation run — the
        // Sync button's /ao:sync-refs, a scheduled job. Skipped.
        let auto = vec![
            r#"{"type":"user","message":{"content":"<command-name>/ao:sync-refs</command-name>\n<command-args></command-args>"}}"#.to_string(),
            r#"{"type":"user","message":{"content":"Base directory for this skill is /x"}}"#.to_string(),
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"synced"}]}}"#.to_string(),
        ];
        assert!(discover_meta_lines(auto.into_iter()).2);
        // The SAME opening with a prompt someone typed is a session they worked in, and must
        // be importable. Every /ao:start-session opens this way; hiding it on the command alone
        // buried two real sessions on a 123-transcript store.
        let worked_in = vec![
            r#"{"type":"user","message":{"content":"<command-name>/ao:start-session</command-name>\n<command-args>FEAT x</command-args>"}}"#.to_string(),
            r#"{"type":"user","message":{"content":"Base directory for this skill is /x"}}"#.to_string(),
            r#"{"type":"user","message":{"content":"can you change the opening hours to 8h30"}}"#.to_string(),
        ];
        let (t, _, sk) = discover_meta_lines(worked_in.into_iter());
        assert!(!sk, "a command-opened session with a human prompt is kept");
        assert_eq!(t.as_deref(), Some("can you change the opening hours to 8h30"));
        // Two harness injections that were being taken as the title, which is how a real
        // session came to be listed as "Continue from where you left off."
        let injected = vec![
            r#"{"type":"user","message":{"content":"<command-name>/ao:restart-session</command-name>"}}"#.to_string(),
            r#"{"type":"user","message":{"content":"Continue from where you left off."}}"#.to_string(),
            r#"{"type":"user","message":{"content":"[Request interrupted by user]"}}"#.to_string(),
            r#"{"type":"user","message":{"content":"the duplicate session, can you shut it down"}}"#.to_string(),
        ];
        let (t2, _, sk2) = discover_meta_lines(injected.into_iter());
        assert!(!sk2);
        assert_eq!(t2.as_deref(), Some("the duplicate session, can you shut it down"));
        // sub-agent sidechain → skipped
        let side = vec![r#"{"type":"user","isSidechain":true,"message":{"content":"do a thing"}}"#.to_string()];
        assert!(discover_meta_lines(side.into_iter()).2);
        // injected noise (skill body, system-reminder) is skipped; real prompt wins
        let noisy = vec![
            r#"{"type":"user","message":{"content":"Base directory for this skill is /x"}}"#.to_string(),
            r#"{"type":"user","message":{"content":"Generate the release notes"}}"#.to_string(),
        ];
        assert_eq!(discover_meta_lines(noisy.into_iter()).0.as_deref(), Some("Generate the release notes"));
        // array with an injected block THEN the real prompt → picks the real one
        let arr = vec![r#"{"type":"user","message":{"content":[{"type":"text","text":"<system-reminder>x</system-reminder>"},{"type":"text","text":"hello there"}]}}"#.to_string()];
        assert_eq!(discover_meta_lines(arr.into_iter()).0.as_deref(), Some("hello there"));
        // no real user message → no title
        let none = vec![r#"{"type":"assistant","message":{"content":[{"type":"text","text":"x"}]}}"#.to_string()];
        assert_eq!(discover_meta_lines(none.into_iter()).0, None);
    }

    // Signal (b), the day-granularity floor, on its own: no notes.md on disk, so only the
    // close stamp is available. Unchanged semantics — it still absorbs the local/UTC skew.
    #[test]
    fn reopened_after_close_day_floor_still_absorbs_the_timezone_skew() {
        use std::time::{Duration, UNIX_EPOCH};
        let close = "2026-06-10";
        let day = date_to_days(close).unwrap() as u64;
        let gone = "/nonexistent/notes.md"; // forces the fallback: signal (a) can't apply
        let with_mtime = |secs: u64| Transcript {
            mtime: Some(UNIX_EPOCH + Duration::from_secs(secs)),
            ..Default::default()
        };
        // same calendar day (a few hours later) → NOT reopened on this signal alone
        assert!(!reopened_after_close(&with_mtime(day * 86400 + 5 * 3600), close, gone));
        // next UTC day → NOT reopened: exactly the local-vs-UTC-day skew a negative-offset
        // (Americas) evening close produces, and it must not flip Closed→Stale.
        assert!(!reopened_after_close(&with_mtime((day + 1) * 86400 + 2 * 3600), close, gone));
        // two days later → genuinely reopened
        assert!(reopened_after_close(&with_mtime((day + 2) * 86400), close, gone));
        // no transcript mtime → false
        assert!(!reopened_after_close(&Transcript::default(), close, gone));
    }

    // The case that sent this rule back to the drawing board: a session closed at 11:49 and
    // worked in until 19:03 THE SAME DAY sat in Closed all afternoon, because the day floor
    // cannot see inside a day. Signal (a) compares two filesystem mtimes, so it can.
    #[test]
    fn a_same_day_reopen_is_seen_now_not_two_days_later() {
        use std::fs;
        use std::time::Duration;
        let dir = std::env::temp_dir().join(format!("ao-reopen-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let notes = dir.join("notes.md");
        fs::write(&notes, b"# notes").unwrap();
        let notes_s = notes.to_string_lossy().to_string();
        let n_mtime = fs::metadata(&notes).unwrap().modified().unwrap();
        let tr = |offset: Duration| Transcript { mtime: Some(n_mtime + offset), ..Default::default() };
        // A close stamp far in the future pins the day floor to false for every case here,
        // so any `true` below can only have come from signal (a).
        let never = "2999-01-01";

        // 7h14m of work after the close → reopened, the same afternoon.
        assert!(reopened_after_close(&tr(Duration::from_secs(7 * 3600 + 14 * 60)), never, &notes_s));
        // Three minutes: the close turn still writing itself into the transcript → NOT a reopen.
        assert!(!reopened_after_close(&tr(Duration::from_secs(3 * 60)), never, &notes_s));
        // A transcript OLDER than the notes is a genuinely closed session → not reopened.
        let older = Transcript { mtime: Some(n_mtime - Duration::from_secs(3600)), ..Default::default() };
        assert!(!reopened_after_close(&older, never, &notes_s));
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn bucket_by_status_partitions_and_defaults_unknown_to_stale() {
        let all = vec![
            json!({ "name": "a", "historyStatus": "closed" }),
            json!({ "name": "b", "historyStatus": "archived" }),
            json!({ "name": "c", "historyStatus": "stale" }),
            json!({ "name": "d", "historyStatus": "closed" }),
            json!({ "name": "e" }), // no status → defaults to stale
        ];
        let out = bucket_by_status(all);
        assert_eq!(out["closed"].as_array().unwrap().len(), 2);
        assert_eq!(out["archived"].as_array().unwrap().len(), 1);
        assert_eq!(out["stale"].as_array().unwrap().len(), 2); // c + the untagged e
        // every input lands in exactly one bucket (no loss, no dupes)
        let total = ["stale", "closed", "archived"]
            .iter()
            .map(|k| out[*k].as_array().unwrap().len())
            .sum::<usize>();
        assert_eq!(total, 5);
    }

    #[test]
    fn date_to_days_is_monotonic_and_parses() {
        let d10 = date_to_days("2026-06-10 14:43").unwrap();
        let d18 = date_to_days("2026-06-18").unwrap();
        assert!(d18 > d10, "later date → more days");
        assert_eq!(date_to_days("2026-06-10"), date_to_days("2026-06-10 09:00"));
        assert!(date_to_days("nope").is_none());
        // 8 days apart
        assert_eq!(d18 - d10, 8);
    }

    fn state_of(notes: &str) -> String {
        session_history_info(notes).0
    }

    #[test]
    fn history_closed_when_last_entry_is_a_completed_line() {
        let n = "## Session history\n- 2026-06-10 09:00 → 09:40 | session=x | wrapped up\n";
        assert_eq!(state_of(n), "closed");
    }

    #[test]
    fn history_stale_when_last_entry_is_in_progress() {
        // /ao:save-session leaves an "(in progress)" line; killing the terminal never closes it.
        let n = "## Session history\n- 2026-06-10 09:00 (in progress) | session=x | saved\n";
        assert_eq!(state_of(n), "stale");
    }

    #[test]
    fn history_stale_when_never_saved() {
        assert_eq!(state_of("## Session history\n"), "stale");
        assert_eq!(state_of("# Title\nno history section"), "stale");
    }

    #[test]
    fn history_archived_takes_precedence() {
        let n = "## Session history\n- 2026-06-10 09:00 → 09:40 | did stuff\n- 2026-06-11 | ARCHIVED | from dashboard\n";
        assert_eq!(state_of(n), "archived");
    }

    #[test]
    fn history_stale_when_last_entry_is_a_start_bootstrap_line() {
        // A /ao:start-session bootstrap line is NOT a wrap-up (no HH:MM → time range).
        let n = "## Session history\n- 2026-06-11: /ao:start-session — workspace bootstrapped, context imported.\n";
        assert_eq!(state_of(n), "stale");
    }

    #[test]
    fn history_stale_when_arrow_is_free_text_not_a_time_range() {
        // A "→" inside the summary must not be read as the /ao:close-session time-range arrow.
        let n = "## Session history\n- 2026-06-11: note about ADR 0028→0026 migration\n";
        assert_eq!(state_of(n), "stale");
    }

    #[test]
    fn history_closed_with_unknown_start_time() {
        // /ao:close-session fallback "?? → HH:MM" still counts as wrapped up.
        let n = "## Session history\n- 2026-06-11 ?? → 16:30 | session=x | wrapped up\n";
        assert_eq!(state_of(n), "closed");
    }

    #[test]
    fn history_closed_after_saves_then_close() {
        // Several /ao:save-session (in progress) lines, then a final /ao:close-session completed line → closed.
        let n = "## Session history\n- 2026-06-09 (in progress) | s1\n- 2026-06-10 (in progress) | s2\n- 2026-06-11 10:00 → 10:30 | wrapped up\n";
        assert_eq!(state_of(n), "closed");
    }

    #[test]
    fn extracts_pr_urls_and_ignores_non_pr_github_links() {
        let text = r#"please review https://github.com/o/r/pull/35 and also
            see https://github.com/o/r/issues/9 plus "https://github.com/a/b/pull/4966/files""#;
        let urls = extract_pr_urls(text);
        assert!(urls.contains(&"https://github.com/o/r/pull/35".to_string()));
        assert!(urls.contains(&"https://github.com/a/b/pull/4966/files".to_string()));
        assert!(!urls.iter().any(|u| u.contains("/issues/")));
    }

    #[test]
    fn pick_prefers_url_matching_the_name_number() {
        let urls = vec![
            "https://github.com/o/r/pull/4966".to_string(),
            "https://github.com/o/r/pull/35".to_string(),
            "https://github.com/o/r/pull/4966".to_string(),
        ];
        // Name says PR 35 → that wins even though 4966 is more frequent.
        assert_eq!(
            pick_pr_url(&urls, "review vespa-skill (PR 35)").as_deref(),
            Some("https://github.com/o/r/pull/35")
        );
    }

    #[test]
    fn pick_falls_back_to_most_frequent_without_name_hint() {
        let urls = vec![
            "https://github.com/o/r/pull/10".to_string(),
            "https://github.com/o/r/pull/20".to_string(),
            "https://github.com/o/r/pull/20".to_string(),
        ];
        assert_eq!(pick_pr_url(&urls, "no number here").as_deref(), Some("https://github.com/o/r/pull/20"));
        assert_eq!(pick_pr_url(&[], "x"), None);
    }

    #[test]
    fn name_number_match_is_standalone_not_substring() {
        let urls = vec!["https://github.com/o/r/pull/35".to_string()];
        // "350" must NOT match "35"; with no other candidate, falls back to frequency.
        assert_eq!(
            pick_pr_url(&urls, "ticket 350 something").as_deref(),
            Some("https://github.com/o/r/pull/35") // fallback (only candidate), not a name match
        );
    }

    #[test]
    fn extracts_history_summary_from_pipe_delimited_line() {
        use super::extract_history_summary;
        // Normal close-session format: date | session=id | summary
        assert_eq!(
            extract_history_summary("- 2026-06-10 | session=abc | implemented feature X"),
            Some("implemented feature X".to_string())
        );
        // With leading whitespace
        assert_eq!(
            extract_history_summary("  - 2026-06-10 | session=abc | fixed bug Y"),
            Some("fixed bug Y".to_string())
        );
        // No pipe delimiters → None
        assert_eq!(extract_history_summary("- 2026-06-10 no pipes here"), None);
        // Fewer than 3 segments → None
        assert_eq!(extract_history_summary("- 2026-06-10 | session=abc"), None);
        // Empty summary segment → None
        assert_eq!(extract_history_summary("- 2026-06-10 | session=abc |"), None);
        assert_eq!(extract_history_summary("- 2026-06-10 | session=abc |   "), None);
    }

    #[test]
    fn extracts_last_activity_block_with_markdown_cleanup() {
        use super::extract_last_activity_block;
        // Filters markdown headers and code fences, keeps normal text blocks
        let blocks = vec![
            "# Header line",
            "```rust\ncode block\n```",
            "Real content with multiple words",
        ];
        assert_eq!(
            extract_last_activity_block(&blocks),
            Some("Real content with multiple words".to_string())
        );
        // Collects from last non-trivial block
        let blocks = vec![
            "Setup complete.",
            "Finished the implementation with success",
        ];
        assert_eq!(
            extract_last_activity_block(&blocks),
            Some("Finished the implementation with success".to_string())
        );
        // Skips blocks that are too short (< ~15 chars) after cleanup
        let blocks = vec![
            "Short",
            "Also short",
            "This is a real block with enough content",
        ];
        assert_eq!(
            extract_last_activity_block(&blocks),
            Some("This is a real block with enough content".to_string())
        );
        // All blocks too short → None
        let blocks = vec!["Hi", "OK", "Short"];
        assert_eq!(extract_last_activity_block(&blocks), None);
        // Empty list → None
        assert_eq!(extract_last_activity_block(&[]), None);
    }

    fn u(text: &str) -> String {
        serde_json::json!({ "type": "user", "message": { "content": text } }).to_string()
    }

    /// The preview must skip the same injected blocks the title does, or every session
    /// previews as a system reminder instead of as what the person actually asked.
    #[test]
    fn preview_ends_takes_the_first_and_last_real_user_turn() {
        let head = vec![
            serde_json::json!({ "type": "system" }).to_string(),
            u("<command-name>/ao:start-session</command-name>"),
            u("  "),
            u("the tile cache serves stale tiles after backgrounding"),
        ];
        let tail = vec![
            u("ok that fixes it"),
            serde_json::json!({ "type": "assistant", "message": { "content": "done" } }).to_string(),
            u("<system-reminder>ignore me</system-reminder>"),
        ];
        let (first, last) = preview_ends(&head, &tail, 600);
        assert_eq!(first, "the tile cache serves stale tiles after backgrounding");
        assert_eq!(last, "ok that fixes it", "the reminder after it is not a user turn");
    }

    #[test]
    fn preview_ends_handles_blocks_emptiness_and_the_cap() {
        // A turn can be an array of blocks, and the real prompt may sit after an injected one.
        let blocks = serde_json::json!({ "type": "user", "message": { "content": [
            { "type": "text", "text": "<system-reminder>x</system-reminder>" },
            { "type": "text", "text": "the actual question" },
        ] } }).to_string();
        assert_eq!(preview_ends(&[blocks], &[], 600).0, "the actual question");
        // Nothing usable → empty, never a panic.
        assert_eq!(preview_ends(&[], &[], 600), (String::new(), String::new()));
        assert_eq!(preview_ends(&[u("<command-name>x</command-name>")], &[], 600).0, "");
        // The cap counts CHARS, so a multibyte prompt cannot split a code point.
        assert_eq!(preview_ends(&[u("éé")], &[], 1).0, "é");
    }

    /// A short transcript fits entirely in the tail window, so both ends land on the same
    /// turn. The caller prints `last` only when it differs — assert the halves agree.
    #[test]
    fn preview_ends_reports_the_same_turn_at_both_ends_of_a_one_turn_session() {
        let only = vec![u("just the one prompt")];
        let (first, last) = preview_ends(&only, &only, 600);
        assert_eq!(first, last);
    }

    #[test]
    fn the_head_stops_at_the_first_user_turn() {
        let jsonl = concat!(
            r#"{"type":"summary","summary":"x"}"#, "\n",
            r#"{"type":"assistant","message":{"content":"hi"}}"#, "\n",
            r#"{"type":"user","message":{"content":"the first real prompt"}}"#, "\n",
            r#"{"type":"assistant","message":{"content":"after"}}"#, "\n",
        );
        let head = head_until_user_turn(jsonl.as_bytes(), 256 * 1024);
        assert_eq!(head.len(), 3, "reads up to and including the user turn, no further");
        assert!(head[2].contains("the first real prompt"));
    }

    #[test]
    fn a_transcript_with_no_user_turn_stops_at_the_cap_instead_of_reading_it_all() {
        // The failure this guards: a 165 MB .jsonl whose first user turn never comes
        // used to land in memory whole, because the loop's only exit was finding one.
        let line = format!("{}\n", r#"{"type":"assistant","message":{"content":"noise"}}"#);
        let big: String = line.repeat(20_000); // ~1 MB, no user turn anywhere
        assert!(big.len() > 900_000, "fixture must exceed the cap");
        let head = head_until_user_turn(big.as_bytes(), 64 * 1024);
        let read: usize = head.iter().map(|l| l.len() + 1).sum();
        assert!(read <= 64 * 1024 + line.len(), "read {read} bytes past a 64 KB cap");
    }

    // A Codex or Copilot card comes from the embedded terminal the app spawned, its notes
    // and its transcript: none of it goes through Claude Code's pidfiles.
    #[test]
    fn a_codex_or_copilot_terminal_is_a_running_session() {
        use super::{agent_session, parse_frontmatter};
        use crate::agents::{session, AgentId};
        use serde_json::json;
        use std::fs;
        let t = std::env::temp_dir().join(format!("ao-agent-session-{}", std::process::id()));
        let _ = fs::remove_dir_all(&t);
        let (codex_home, copilot_home, work) = (t.join("codex"), t.join("copilot"), t.join("work"));
        fs::create_dir_all(&work).unwrap();
        let cfg = json!({});
        let notes = |dir: &str, agent: AgentId, sid: &'static str| {
            let p = t.join(dir).join("notes.md");
            session::create(&p, &session::notes_text(&session::NewNotes {
                agent, session_id: sid, category: "FEAT", ticket: "ABC-1", name: "try it",
                pr_link: "", start_in: "", started_at: "2026-09-29 00:40", today: "2026-09-29",
            })).unwrap();
            p.to_string_lossy().into_owned()
        };
        let pty = |agent, notes_path: String| crate::pty::AgentPty {
            agent, notes_path, cwd: work.to_string_lossy().into_owned(),
            spawned_at: std::time::SystemTime::now() - std::time::Duration::from_secs(1), pid: 42, session_id: None,
        };

        // Copilot: the id is in the notes from the start; its turn is still open.
        let cid = "fceb338b-f100-471c-9ed5-3975070c0ba2";
        let events = copilot_home.join("session-state").join(cid);
        fs::create_dir_all(&events).unwrap();
        fs::write(events.join("events.jsonl"), concat!(
            r#"{"type":"assistant.message","data":{"content":"reading the notes"},"timestamp":"2026-09-29T00:41:00Z"}"#, "\n",
            r#"{"type":"assistant.turn_start","data":{"turnId":"1"}}"#, "\n")).unwrap();
        let (s, _) = agent_session(&cfg, &pty(AgentId::Copilot, notes("cp", AgentId::Copilot, cid)), &codex_home, &copilot_home, &[]);
        assert_eq!((s["agent"].as_str(), s["sessionId"].as_str(), s["status"].as_str()), (Some("copilot"), Some(cid), Some("busy")));
        assert_eq!(s["lastActivity"], "reading the notes");
        assert_eq!((s["name"].as_str(), s["category"].as_str(), s["ticket"].as_str()), (Some("try it"), Some("FEAT"), Some("ABC-1")));
        assert_eq!(s["state"], "active");
        // Asking permission, as Copilot does before an edit: the card says it needs you.
        fs::write(events.join("events.jsonl"), concat!(
            r#"{"type":"assistant.turn_start","data":{"turnId":"1"}}"#, "\n",
            r#"{"type":"tool.execution_start","data":{}}"#, "\n",
            r#"{"type":"permission.requested","data":{}}"#, "\n")).unwrap();
        let (s, _) = agent_session(&cfg, &pty(AgentId::Copilot, notes("cp-ask", AgentId::Copilot, cid)), &codex_home, &copilot_home, &[]);
        assert_eq!(s["status"], "waiting");

        // Codex: starting, no rollout yet → busy with no id; then its rollout appears and
        // the id is found and written into the notes.
        let np = notes("cx", AgentId::Codex, "");
        let a = pty(AgentId::Codex, np.clone());
        let (s, _) = agent_session(&cfg, &a, &codex_home, &copilot_home, &[]);
        assert_eq!((s["sessionId"].as_str(), s["status"].as_str()), (Some(""), Some("busy")));
        // Two new Codex sessions in one folder at once cannot be told apart: the card says
        // so, instead of claiming Codex is asking something.
        let work2 = t.join("work2");
        fs::create_dir_all(&work2).unwrap();
        let mut twin = pty(AgentId::Codex, notes("cx2", AgentId::Codex, ""));
        twin.cwd = work2.to_string_lossy().into_owned();
        let day2 = codex_home.join("sessions/2026/09/29");
        fs::create_dir_all(&day2).unwrap();
        for id in ["01a0e9da-aaaa-7c12-882e-57b7554edd81", "01a0e9da-bbbb-7c12-882e-57b7554edd81"] {
            fs::write(day2.join(format!("rollout-x-{id}.jsonl")), format!(concat!(
                r#"{{"type":"session_meta","payload":{{"id":"{}","cwd":"{}","timestamp":"{}"}}}}"#, "\n"),
                id, work2.display(), crate::agents::codex::utc_rfc3339(std::time::SystemTime::now()))).unwrap();
        }
        let (s, _) = agent_session(&cfg, &twin, &codex_home, &copilot_home, &[]);
        assert!(s["lastActivity"].as_str().unwrap_or("").contains("two Codex sessions"), "{}", s["lastActivity"]);
        // Still no rollout after a while: Codex is asking something first (it asks to trust
        // a new folder, and to review hooks, before it writes anything). That needs the
        // user — and the search goes on, however long they take to answer.
        let mut asking = a.clone();
        asking.spawned_at = std::time::SystemTime::now() - std::time::Duration::from_secs(600);
        let (s, _) = agent_session(&cfg, &asking, &codex_home, &copilot_home, &[]);
        assert_eq!((s["sessionId"].as_str(), s["status"].as_str()), (Some(""), Some("waiting")));
        let xid = "01a0e9da-76d9-7c12-882e-57b7554edd81";
        let day = codex_home.join("sessions/2026/09/29");
        fs::create_dir_all(&day).unwrap();
        fs::write(day.join(format!("rollout-2026-09-29T00-41-00-{xid}.jsonl")), format!(concat!(
            r#"{{"type":"session_meta","payload":{{"id":"{}","cwd":"{}","timestamp":"{}"}}}}"#, "\n",
            r#"{{"type":"event_msg","payload":{{"type":"task_started"}}}}"#, "\n",
            r#"{{"type":"event_msg","payload":{{"type":"task_complete"}}}}"#, "\n"), xid, work.display(),
            crate::agents::codex::utc_rfc3339(std::time::SystemTime::now()))).unwrap();
        let (s, _) = agent_session(&cfg, &a, &codex_home, &copilot_home, &[]);
        assert_eq!((s["sessionId"].as_str(), s["status"].as_str()), (Some(xid), Some("idle")));
        assert_eq!(parse_frontmatter(&fs::read_to_string(&np).unwrap()).get("session_id").map(String::as_str), Some(xid));
        let _ = fs::remove_dir_all(&t);
    }


    // Asked for on 2026-09-29: an agent told "close the session when you are done" runs
    // /ao:close-session itself, which writes the close — and the process lives on, so the
    // card stayed in Running. The app finishes such a close, and only such a one.
    #[test]
    fn only_a_session_closed_after_its_process_started_and_now_idle_is_ended() {
        use super::closed_while_live;
        let closed = "## Session history\n- 2026-09-29 10:00 | session=a | transcript=/t | Wrapped up\n";
        let started = 1_000_000.0; // ms, with its local stamp:
        let stamp = "2026-09-29 09:30";
        assert!(closed_while_live(closed, started + 5.0, started, stamp, "idle", false));
        assert!(!closed_while_live(closed, started + 5.0, started, stamp, "busy", false), "still printing its answer");
        assert!(!closed_while_live(closed, started + 5.0, started, stamp, "idle", true), "transcript still moving");
        // A closed session resumed later: its close predates this process.
        assert!(!closed_while_live(closed, started - 5.0, started, stamp, "idle", false), "notes not written since the start");
        assert!(!closed_while_live(closed, started + 5.0, started, "2026-09-29 10:01", "idle", false), "closed before it started");
        let saved = "## Session history\n- 2026-09-29 10:00 (in progress) | session=a | transcript=/t | Checkpoint\n";
        assert!(!closed_while_live(saved, started + 5.0, started, stamp, "idle", false), "a /ao:save-session is not a close");
        let marker = "## Session history\n- 2026-09-29 ?? → 10:00 | closed from the dashboard\n";
        assert!(!closed_while_live(marker, started + 5.0, started, stamp, "idle", false), "the dashboard's own Close ends the terminal itself");
    }
}


