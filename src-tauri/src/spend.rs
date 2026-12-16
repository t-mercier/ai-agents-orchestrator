//! What a session costs, read from its transcript. Claude Code no longer sends the 5-hour and
//! weekly limits to the status line, and on a usage-based plan the number that matters is
//! tokens anyway: how big the context is (every message re-reads all of it), what the session
//! has cost, and what today has cost across every session.
//!
//! Each assistant line of a transcript holds the `usage` of one API response. A streamed
//! response is written once per content block, so a response is counted once, keyed by its
//! message id and request id, keeping its fullest record. Tokens are priced with the public
//! API list prices (https://platform.claude.com/docs/en/about-claude/pricing): the result is
//! what the usage would cost on the API, which a subscription or a contract may bill otherwise.

use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime};

/// US dollars per million tokens.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Rates {
    pub input: f64,
    pub write_5m: f64,
    pub write_1h: f64,
    pub read: f64,
    pub output: f64,
}

const fn r(input: f64, write_5m: f64, write_1h: f64, read: f64, output: f64) -> Rates {
    Rates { input, write_5m, write_1h, read, output }
}

/// Model id prefix → rates. Longest prefix wins, so `claude-opus-4-1` is matched before
/// `claude-opus-4`. A model missing here is left out of the totals rather than guessed.
const PRICES: &[(&str, Rates)] = &[
    ("claude-fable-5-2", r(8.0, 10.0, 16.0, 0.20, 40.0)),
    ("claude-fable-5-1", r(10.0, 12.5, 20.0, 0.25, 50.0)),
    ("claude-fable-5", r(10.0, 12.5, 20.0, 1.0, 50.0)),
    ("claude-opus-5-5", r(4.0, 5.0, 8.0, 0.20, 20.0)),
    ("claude-opus-5", r(5.0, 6.25, 10.0, 0.50, 25.0)),
    ("claude-opus-4-5", r(5.0, 6.25, 10.0, 0.50, 25.0)),
    ("claude-opus-4-6", r(5.0, 6.25, 10.0, 0.50, 25.0)),
    ("claude-opus-4-7", r(5.0, 6.25, 10.0, 0.50, 25.0)),
    ("claude-opus-4-8", r(5.0, 6.25, 10.0, 0.50, 25.0)),
    ("claude-opus-4", r(15.0, 18.75, 30.0, 1.50, 75.0)),
    ("claude-sonnet-5-5", r(2.0, 2.5, 4.0, 0.10, 10.0)),
    ("claude-sonnet-5", r(2.0, 2.5, 4.0, 0.20, 10.0)),
    ("claude-sonnet-4", r(3.0, 3.75, 6.0, 0.30, 15.0)),
    ("claude-haiku-4-5", r(1.0, 1.25, 2.0, 0.10, 5.0)),
];

/// Haiku 5.5 is priced by prompt length.
const HAIKU55_SHORT: Rates = r(0.10, 0.125, 0.20, 0.01, 0.50);
const HAIKU55_LONG: Rates = r(0.50, 0.625, 1.0, 0.05, 2.50);
const HAIKU55_LONG_PROMPT: u64 = 100_000;
const FAST_MODE: f64 = 2.0;

/// The usage of one API response.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Entry {
    pub model: String,
    pub day: String, // local calendar day, YYYY-MM-DD
    pub sidechain: bool,
    pub fast: bool,
    pub input: u64,
    pub output: u64,
    pub read: u64,
    pub write_5m: u64,
    pub write_1h: u64,
}

impl Entry {
    /// Tokens the model read for this response: the size of the context at that point.
    pub fn context(&self) -> u64 {
        self.input + self.read + self.write_5m + self.write_1h
    }
    fn weight(&self) -> u64 {
        self.context() + self.output
    }
}

pub fn rates(model: &str, prompt: u64) -> Option<Rates> {
    if model.starts_with("claude-haiku-5-5") {
        return Some(if prompt > HAIKU55_LONG_PROMPT { HAIKU55_LONG } else { HAIKU55_SHORT });
    }
    PRICES
        .iter()
        .filter(|(p, _)| model.starts_with(p))
        .max_by_key(|(p, _)| p.len())
        .map(|(_, r)| *r)
}

/// Cost in US dollars, or None when the model has no price.
pub fn cost(e: &Entry) -> Option<f64> {
    let r = rates(&e.model, e.context())?;
    let m = 1_000_000.0;
    let usd = e.input as f64 * r.input / m
        + e.output as f64 * r.output / m
        + e.read as f64 * r.read / m
        + e.write_5m as f64 * r.write_5m / m
        + e.write_1h as f64 * r.write_1h / m;
    Some(if e.fast { usd * FAST_MODE } else { usd })
}

fn num(v: Option<&Value>) -> u64 {
    v.and_then(Value::as_u64).unwrap_or(0)
}

/// Days since 1970-01-01 for a proleptic Gregorian date (Howard Hinnant's days_from_civil).
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// `2026-12-16T10:00:00.123Z` → Unix seconds. Transcripts write UTC with a `Z`.
fn epoch(ts: &str) -> Option<i64> {
    let b = ts.as_bytes();
    if b.len() < 19 || !ts.ends_with('Z') {
        return None;
    }
    let n = |a: usize, z: usize| ts.get(a..z)?.parse::<i64>().ok();
    let days = days_from_civil(n(0, 4)?, n(5, 7)?, n(8, 10)?);
    Some(days * 86_400 + n(11, 13)? * 3_600 + n(14, 16)? * 60 + n(17, 19)?)
}

/// Local broken-down time for Unix seconds.
fn local_tm(secs: i64) -> Option<libc::tm> {
    let t = secs as libc::time_t;
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    // SAFETY: localtime_r writes only into the tm we own and is thread-safe.
    let ok = unsafe { !libc::localtime_r(&t, &mut tm).is_null() };
    ok.then_some(tm)
}

fn day_of(secs: i64) -> String {
    local_tm(secs)
        .map(|tm| format!("{:04}-{:02}-{:02}", tm.tm_year + 1900, tm.tm_mon + 1, tm.tm_mday))
        .unwrap_or_default()
}

fn now_secs() -> i64 {
    SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

/// UTC ISO timestamp → local YYYY-MM-DD.
fn local_day(ts: &str) -> String {
    epoch(ts).map(day_of).unwrap_or_default()
}

/// One transcript line → (dedup key, entry), when it is an assistant response with usage.
pub fn parse_line(line: &str) -> Option<(String, Entry)> {
    if !line.contains("\"usage\"") {
        return None;
    }
    let ev: Value = serde_json::from_str(line).ok()?;
    if ev.get("type").and_then(Value::as_str) != Some("assistant") {
        return None;
    }
    let msg = ev.get("message")?;
    let u = msg.get("usage")?;
    let model = msg.get("model").and_then(Value::as_str).unwrap_or("").to_string();
    if model.is_empty() || model == "<synthetic>" {
        return None;
    }
    let id = msg.get("id").and_then(Value::as_str).unwrap_or("");
    let req = ev.get("requestId").and_then(Value::as_str).unwrap_or("");
    let key = if id.is_empty() && req.is_empty() {
        ev.get("uuid").and_then(Value::as_str).unwrap_or("").to_string()
    } else {
        format!("{id}:{req}")
    };
    let written = num(u.get("cache_creation_input_tokens"));
    // Without the 5-minute/1-hour breakdown every write counts as a 5-minute write.
    let (w5, w1) = match u.get("cache_creation") {
        Some(b) if b.is_object() => (
            num(b.get("ephemeral_5m_input_tokens")),
            num(b.get("ephemeral_1h_input_tokens")),
        ),
        _ => (written, 0),
    };
    let e = Entry {
        model,
        day: local_day(ev.get("timestamp").and_then(Value::as_str).unwrap_or("")),
        sidechain: ev.get("isSidechain").and_then(Value::as_bool).unwrap_or(false),
        fast: u.get("speed").and_then(Value::as_str) == Some("fast"),
        input: num(u.get("input_tokens")),
        output: num(u.get("output_tokens")),
        read: num(u.get("cache_read_input_tokens")),
        write_5m: w5,
        write_1h: w1,
    };
    Some((key, e))
}

/// The responses of one transcript file, read incrementally: only what was appended since
/// the last read is parsed.
#[derive(Default)]
struct FileSpend {
    offset: u64,
    entries: HashMap<String, Entry>,
    /// Key of the newest main-thread response, for the current context size.
    last_main: Option<String>,
}

impl FileSpend {
    fn add(&mut self, key: String, e: Entry) {
        let main = !e.sidechain;
        match self.entries.get(&key) {
            Some(old) if old.weight() >= e.weight() => {}
            _ => {
                self.entries.insert(key.clone(), e);
            }
        }
        if main {
            self.last_main = Some(key);
        }
    }

    fn refresh(&mut self, path: &Path) {
        let len = match fs::metadata(path) {
            Ok(m) => m.len(),
            Err(_) => return,
        };
        if len < self.offset {
            *self = FileSpend::default(); // rewritten: start over
        }
        if len == self.offset {
            return;
        }
        let Ok(mut f) = fs::File::open(path) else { return };
        if f.seek(SeekFrom::Start(self.offset)).is_err() {
            return;
        }
        let mut reader = BufReader::new(f);
        let mut line = String::new();
        let mut pos = self.offset;
        loop {
            line.clear();
            match reader.read_line(&mut line) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    // A line still being written has no newline yet: read it next time.
                    if !line.ends_with('\n') {
                        break;
                    }
                    pos += n as u64;
                    if let Some((k, e)) = parse_line(&line) {
                        self.add(k, e);
                    }
                }
            }
        }
        self.offset = pos;
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Totals {
    pub usd: f64,
    pub unpriced: bool,
}

impl Totals {
    fn add(&mut self, e: &Entry) {
        match cost(e) {
            Some(c) => self.usd += c,
            None => self.unpriced = true,
        }
    }
}

struct State {
    files: HashMap<PathBuf, FileSpend>,
    today: Option<(Instant, String, Totals)>,
}

static STATE: Mutex<Option<State>> = Mutex::new(None);
const TODAY_EVERY: Duration = Duration::from_secs(60);

fn projects() -> PathBuf {
    crate::config::home().join(".claude").join("projects")
}

/// Every transcript changed since local midnight, subagent files included.
fn changed_today(root: &Path, since: SystemTime, out: &mut Vec<PathBuf>, depth: u8) {
    let Ok(rd) = fs::read_dir(root) else { return };
    for d in rd.flatten() {
        let p = d.path();
        let Ok(m) = d.metadata() else { continue };
        if m.is_dir() {
            if depth < 3 {
                changed_today(&p, since, out, depth + 1);
            }
        } else if p.extension().and_then(|x| x.to_str()) == Some("jsonl")
            && m.modified().map(|t| t >= since).unwrap_or(false)
        {
            out.push(p);
        }
    }
}

/// Local midnight today. A DST change on the day shifts it by an hour, which only widens
/// the set of files looked at: entries are still filtered by their own day.
fn midnight() -> SystemTime {
    let now = now_secs();
    let since = local_tm(now)
        .map(|tm| now - (tm.tm_hour as i64 * 3_600 + tm.tm_min as i64 * 60 + tm.tm_sec as i64) - 3_600)
        .unwrap_or(now - 86_400);
    SystemTime::UNIX_EPOCH + Duration::from_secs(since.max(0) as u64)
}

/// The session's own transcript plus the subagent files Claude Code keeps beside it.
fn session_files(main: &Path) -> Vec<PathBuf> {
    let mut v = vec![main.to_path_buf()];
    if let Some(stem) = main.file_stem() {
        let sub = main.with_file_name(stem).join("subagents");
        if let Ok(rd) = fs::read_dir(sub) {
            v.extend(rd.flatten().map(|d| d.path()).filter(|p| p.extension().and_then(|x| x.to_str()) == Some("jsonl")));
        }
    }
    v
}

/// `{ contextTokens, sessionUsd, todayUsd, unpriced }` for the renderer. The session part
/// is null when the session has no transcript.
pub fn view(transcript: Option<PathBuf>) -> Value {
    let mut guard = STATE.lock().unwrap_or_else(|e| e.into_inner());
    let st = guard.get_or_insert_with(|| State { files: HashMap::new(), today: None });
    let day = day_of(now_secs());

    let mut out = serde_json::Map::new();
    if let Some(main) = transcript {
        let mut t = Totals::default();
        let mut ctx = None;
        for (i, p) in session_files(&main).into_iter().enumerate() {
            let fsp = st.files.entry(p.clone()).or_default();
            fsp.refresh(&p);
            fsp.entries.values().for_each(|e| t.add(e));
            if i == 0 {
                ctx = fsp.last_main.as_ref().and_then(|k| fsp.entries.get(k)).map(Entry::context);
            }
        }
        out.insert("contextTokens".into(), json!(ctx));
        out.insert("sessionUsd".into(), json!(t.usd));
        out.insert("unpriced".into(), json!(t.unpriced));
    }

    let stale = match &st.today {
        Some((at, d, _)) => at.elapsed() >= TODAY_EVERY || *d != day,
        None => true,
    };
    if stale {
        let mut paths = Vec::new();
        changed_today(&projects(), midnight(), &mut paths, 0);
        let mut t = Totals::default();
        for p in paths {
            let fsp = st.files.entry(p.clone()).or_default();
            fsp.refresh(&p);
            fsp.entries.values().filter(|e| e.day == day).for_each(|e| t.add(e));
        }
        st.today = Some((Instant::now(), day, t));
    }
    if let Some((_, _, t)) = &st.today {
        out.insert("todayUsd".into(), json!(t.usd));
    }
    Value::Object(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(id: &str, req: &str, model: &str, usage: &str) -> String {
        format!(
            r#"{{"type":"assistant","requestId":"{req}","timestamp":"2026-12-16T10:00:00Z","message":{{"id":"{id}","model":"{model}","usage":{usage}}}}}"#
        )
    }

    #[test]
    fn epoch_parses_transcript_timestamps() {
        assert_eq!(epoch("1970-01-01T00:00:00.000Z"), Some(0));
        assert_eq!(epoch("2026-12-16T10:00:00Z"), Some(1_797_415_200));
        assert_eq!(epoch("garbage"), None);
    }

    #[test]
    fn longest_prefix_wins() {
        assert_eq!(rates("claude-opus-4-1-20250805", 0).unwrap().input, 15.0);
        assert_eq!(rates("claude-opus-4-8", 0).unwrap().input, 5.0);
        assert_eq!(rates("claude-opus-5-5[1m]", 0).unwrap().input, 4.0);
        assert!(rates("llama3", 0).is_none());
    }

    #[test]
    fn haiku_55_priced_by_prompt_length() {
        assert_eq!(rates("claude-haiku-5-5", 1_000).unwrap(), HAIKU55_SHORT);
        assert_eq!(rates("claude-haiku-5-5", 200_000).unwrap(), HAIKU55_LONG);
    }

    #[test]
    fn cost_uses_the_write_breakdown_and_fast_mode() {
        let u = r#"{"input_tokens":1000000,"output_tokens":1000000,"cache_read_input_tokens":1000000,"cache_creation_input_tokens":2000000,"cache_creation":{"ephemeral_5m_input_tokens":1000000,"ephemeral_1h_input_tokens":1000000}}"#;
        let (_, e) = parse_line(&line("m", "r", "claude-opus-5-5", u)).unwrap();
        // 4 input + 20 output + 0.2 read + 5 write 5m + 8 write 1h
        assert!((cost(&e).unwrap() - 37.2).abs() < 1e-9);
        let fast = Entry { fast: true, ..e };
        assert!((cost(&fast).unwrap() - 74.4).abs() < 1e-9);
    }

    #[test]
    fn writes_without_breakdown_count_as_5_minute() {
        let u = r#"{"input_tokens":0,"output_tokens":0,"cache_creation_input_tokens":1000000}"#;
        let (_, e) = parse_line(&line("m", "r", "claude-sonnet-4-6", u)).unwrap();
        assert_eq!((e.write_5m, e.write_1h), (1_000_000, 0));
    }

    #[test]
    fn a_streamed_response_is_counted_once_with_its_fullest_record() {
        let mut f = FileSpend::default();
        for out in [5, 900, 40] {
            let u = format!(r#"{{"input_tokens":10,"output_tokens":{out},"cache_read_input_tokens":100}}"#);
            let (k, e) = parse_line(&line("m1", "r1", "claude-opus-5-5", &u)).unwrap();
            f.add(k, e);
        }
        assert_eq!(f.entries.len(), 1);
        assert_eq!(f.entries.values().next().unwrap().output, 900);
    }

    #[test]
    fn non_assistant_and_synthetic_lines_are_ignored() {
        assert!(parse_line(r#"{"type":"user","message":{"usage":{}}}"#).is_none());
        assert!(parse_line(&line("m", "r", "<synthetic>", r#"{"input_tokens":1}"#)).is_none());
    }

    #[test]
    fn refresh_reads_only_complete_appended_lines() {
        let dir = std::env::temp_dir().join(format!("ao-spend-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let p = dir.join("s.jsonl");
        let u = r#"{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":300000}"#;
        fs::write(&p, format!("{}\n{}", line("a", "1", "claude-opus-5-5", u), line("b", "2", "claude-opus-5-5", u))).unwrap();
        let mut f = FileSpend::default();
        f.refresh(&p);
        assert_eq!(f.entries.len(), 1, "the unterminated line waits");
        let mut s = fs::read_to_string(&p).unwrap();
        s.push('\n');
        fs::write(&p, s).unwrap();
        f.refresh(&p);
        assert_eq!(f.entries.len(), 2);
        assert_eq!(f.last_main.as_ref().and_then(|k| f.entries.get(k)).map(Entry::context), Some(300_001));
        fs::remove_dir_all(&dir).ok();
    }
}
