//! Embedded terminal backend (port of data/pty-manager.js).
//! One pty per session running `claude --resume <id>`; output is streamed to the
//! renderer via the `pty-data` event, input/resize/kill come back as commands.
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter};

/// The ` --model <x>` fragment to splice into a `claude` command line, or an empty
/// string.
///
/// Empty is the default, and it means something specific: **send no `--model` at all**,
/// so `claude` uses whatever the user set in `~/.claude/settings.json`. The app used to
/// hard-code `opus[1m]` here, which silently overrode that setting on every ＋New,
/// Resume, Close and Sync — invisible while the two agreed, and a surprise the day they
/// did not. Choosing a model in Settings opts back in to overriding it, explicitly.
pub fn model_flag() -> String {
    model_flag_from(&crate::config::load())
}

/// Pure half, so the contract that matters — an unset model sends NO flag, rather than
/// falling back to a hard-coded one — is tested without a config file on disk. A model
/// like `opus[1m]` must come out shell-quoted: the brackets are a glob to the shell.
fn model_flag_from(cfg: &serde_json::Value) -> String {
    let m = cfg
        .get("claudeModel")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("")
        .trim();
    if m.is_empty() {
        String::new()
    } else {
        format!(" --model {}", shell_quote(m))
    }
}

/// Like `model_flag`, but a model the session itself carries (`model:` in its notes.md)
/// wins over `claudeModel`. Order: per-session model > `claudeModel` > no flag. Used only
/// by the interactive launches of one session (new, Restart, Resume); headless
/// maintenance runs keep `model_flag`.
pub fn model_flag_for(session_model: Option<&str>) -> String {
    model_flag_with(&crate::config::load(), session_model)
}

fn model_flag_with(cfg: &serde_json::Value, session_model: Option<&str>) -> String {
    // Re-validated here: notes.md is a file the user (or another tool) can edit, and the
    // value ends up on a command line.
    match session_model.map(str::trim).filter(|m| crate::advisors::valid_model(m)) {
        Some(m) => format!(" --model {}", shell_quote(m)),
        None => model_flag_from(cfg),
    }
}

/// The `model:` a session's notes.md records, if any.
pub fn notes_model(content: &str) -> Option<String> {
    crate::reader::parse_frontmatter(content).get("model").cloned()
}

/// The per-session model recorded in the notes.md at `path`, if readable.
pub fn model_of_notes(path: Option<&std::path::Path>) -> Option<String> {
    path.and_then(|p| std::fs::read_to_string(p).ok()).and_then(|c| notes_model(&c))
}

/// The variables that put an Eco session's subagents on Sonnet, as a prefix for the
/// `claude` command line, or nothing when Eco is off. Only the subagents that would
/// otherwise run on the session's model move to Sonnet: a model Claude names when it
/// starts a subagent, or a `model:` in the agent's definition, still wins, so a Haiku
/// subagent stays on Haiku. FORCE is left out on purpose, because it would move those
/// up to Sonnet too. The session's own model is left alone.
pub fn eco_env_prefix(on: bool) -> &'static str {
    if on {
        "CLAUDE_CODE_SUBAGENT_MODEL=sonnet "
    } else {
        ""
    }
}

/// Eco mode for a Resume or Restart: the session's own `eco_mode:` wins, else the global
/// `ecoMode`. Anything but `true`/`false` in the notes counts as absent.
fn eco_with(cfg: &serde_json::Value, notes: Option<&str>) -> bool {
    let recorded = notes.and_then(|c| crate::reader::parse_frontmatter(c).get("eco_mode").cloned());
    match recorded.as_deref().map(str::trim) {
        Some("true") => true,
        Some("false") => false,
        _ => crate::config::eco_mode(cfg),
    }
}

/// Eco mode of the session whose notes.md is at `path`, falling back to the global setting.
pub fn eco_of_notes(path: Option<&std::path::Path>) -> bool {
    let notes = path.and_then(|p| std::fs::read_to_string(p).ok());
    eco_with(&crate::config::load(), notes.as_deref())
}

struct Session {
    master: Box<dyn MasterPty + Send>,
    writer: SharedWriter,
    child: Box<dyn Child + Send + Sync>,
    /// Set for a Codex or Copilot session: the app knows these only through the pty it
    /// spawned (neither tool keeps a pid registry the way Claude Code does).
    agent: Option<AgentPty>,
}

/// The notes of the Codex and Copilot sessions running in an embedded terminal, for the
/// readers that have no PtyManager at hand (the Closed-tab scan, Brutus): they must not
/// list a running session as closed. Refreshed on every poll and on every spawn and kill.
static LIVE_AGENT_NOTES: Mutex<Vec<String>> = Mutex::new(Vec::new());

fn set_live_agent_notes(list: &[AgentPty]) {
    if let Ok(mut v) = LIVE_AGENT_NOTES.lock() {
        *v = list.iter().map(|a| a.notes_path.clone()).collect();
    }
}

pub(crate) fn live_agent_notes() -> Vec<String> {
    LIVE_AGENT_NOTES.lock().map(|v| v.clone()).unwrap_or_default()
}

/// A Codex or Copilot session running in an embedded terminal.
#[derive(Clone, Debug)]
pub(crate) struct AgentPty {
    pub agent: crate::agents::AgentId,
    pub notes_path: String,
    /// Where the CLI was launched: a new Codex session's rollout records it.
    pub cwd: String,
    pub spawned_at: std::time::SystemTime,
    pub pid: u32,
    /// Known at launch (Resume, Copilot), or once the poll finds a new Codex rollout. Held
    /// here and not only in the notes, which the agent itself is editing.
    pub session_id: Option<String>,
}

#[derive(Default)]
pub struct PtyManager {
    sessions: Mutex<HashMap<String, Session>>,
}

impl PtyManager {
    pub fn new() -> Self {
        Self::default()
    }

    /// Reap the embedded children that have already exited.
    ///
    /// A pty child that ends on its own — the user typed `exit`, claude quit, something
    /// killed it from outside — stays in the process table as `<defunct>` until someone
    /// waits on it, and the app only did that on exit, on close, or on the next attach to
    /// that same terminal. In between, `kill(pid, 0)` still succeeds on the zombie, so
    /// the session read as running with no terminal behind it and Resume answered "this
    /// session is already active" — for a process that was already dead. Called from the
    /// poll, so the window lasts one tick instead of until the app restarts.
    pub fn reap_exited(&self) {
        if let Ok(mut sessions) = self.sessions.lock() {
            sessions.retain(|_, s| !matches!(s.child.try_wait(), Ok(Some(_))));
        }
    }

    /// The Codex and Copilot sessions whose terminal is still running.
    pub(crate) fn agent_sessions(&self) -> Vec<AgentPty> {
        let list: Vec<AgentPty> = self
            .sessions
            .lock()
            .map(|m| m.values().filter_map(|s| s.agent.clone()).collect())
            .unwrap_or_default();
        set_live_agent_notes(&list);
        list
    }


    /// Record the id the poll found for the Codex session whose notes these are.
    pub(crate) fn record_agent_id(&self, notes_path: &str, id: &str) {
        if let Ok(mut m) = self.sessions.lock() {
            for s in m.values_mut() {
                if let Some(a) = s.agent.as_mut().filter(|a| a.notes_path == notes_path) {
                    a.session_id = Some(id.to_string());
                }
            }
        }
    }

    /// Kill every embedded child. Called on app exit so the `claude` processes we
    /// spawned in embedded terminals don't orphan and keep the session "running"
    /// (with no terminal) after the app reopens — they die with the app, then show
    /// up cleanly as `stale` in the Running tab.
    pub fn kill_all(&self) {
        if let Ok(mut sessions) = self.sessions.lock() {
            for s in sessions.values_mut() {
                let _ = s.child.kill();
                let _ = s.child.wait(); // reap so none linger as <defunct>
            }
            sessions.clear();
        }
    }
}

/// Wrap a string in single quotes for safe interpolation into a shell command.
pub fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// Decode one pty read into a String, carrying any incomplete trailing UTF-8
/// sequence (a multibyte char split across read() boundaries) in `carry` for the
/// next call. The pty reader gets fixed 8192-byte chunks; `from_utf8_lossy` per
/// chunk turns a boundary-split box-draw glyph (─ = E2 94 80) or accented char
/// (é = C3 A9) into U+FFFD, which corrupts Claude Code's separator lines and any
/// non-ASCII output in the embedded terminal. Genuinely invalid bytes (not a
/// boundary split) are still replaced, so we never loop forever on garbage.
pub fn decode_chunk(carry: &mut Vec<u8>, chunk: &[u8]) -> String {
    let mut bytes = std::mem::take(carry);
    bytes.extend_from_slice(chunk);
    match std::str::from_utf8(&bytes) {
        Ok(s) => s.to_string(),
        Err(e) => {
            let valid = e.valid_up_to();
            // SAFETY: valid_up_to() is, by definition, a valid UTF-8 boundary.
            let mut out = unsafe { std::str::from_utf8_unchecked(&bytes[..valid]) }.to_string();
            match e.error_len() {
                // None = the tail is an incomplete multibyte char → carry it.
                None => *carry = bytes[valid..].to_vec(),
                // Some = genuinely invalid bytes mid-stream → replace, don't carry.
                Some(_) => out.push_str(&String::from_utf8_lossy(&bytes[valid..])),
            }
            out
        }
    }
}

/// Which tool runs the session, and its notes (canonical) when it is not Claude Code.
///
/// The notes are the record of which tool a session runs in; the renderer need only say
/// which session. An explicit agent wins: +New sends it for a session whose notes may not
/// exist yet. `verify` confines the notes to the configured roots.
fn resolve_agent(
    explicit: Option<&str>,
    notes_path: Option<&str>,
    verify: impl Fn(&str) -> Result<std::path::PathBuf, String>,
) -> Result<(crate::agents::AgentId, Option<String>), String> {
    use crate::agents::AgentId;
    let notes = notes_path.map(str::trim).filter(|n| !n.is_empty());
    let verified = notes.map(verify);
    // Notes that cannot be confirmed (outside the roots: its space was moved) are still read
    // for their agent — only to refuse launching another tool's session as Claude Code,
    // which is what taking "no notes" to mean Claude used to do.
    let readable = match (&verified, notes) {
        (Some(Ok(p)), _) => Some(p.clone()),
        (Some(Err(_)), Some(n)) => Some(std::path::PathBuf::from(n)),
        _ => None,
    };
    let recorded = readable
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|c| crate::reader::parse_frontmatter(&c).get("agent").cloned());
    let agent = AgentId::parse(explicit.or(recorded.as_deref()))?;
    match (agent, verified) {
        (AgentId::Claude, _) => Ok((AgentId::Claude, None)),
        (_, Some(Ok(p))) => Ok((agent, Some(p.to_string_lossy().into_owned()))),
        (_, Some(Err(e))) => Err(format!(
            "this {} session's notes cannot be confirmed ({e}), so it is not opened: open it again from its space",
            crate::agents::session::display_name(agent)
        )),
        (_, None) => Err(format!("a {} session needs its notes path", agent.as_str())),
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)] // pty knobs: size + the three launch variants
pub fn pty_spawn(
    app: AppHandle,
    state: tauri::State<PtyManager>,
    session_id: String,
    cwd: String,
    cols: u16,
    rows: u16,
    // When non-empty, restart the session via the /ao:restart-session skill (rebuild from
    // notes) instead of --resume. Used for sessions whose transcript is gone, so
    // --resume can't find the conversation. Validated as a folder-slug.
    restart_slug: String,
    // When non-empty, a full shell command built + validated by start_session(embedded=true)
    // — run verbatim to CREATE a new session in this pty (the embedded +New path). Wins over
    // both branches below. session_id is then the new session's notesPath (the routing key).
    command: String,
    // "codex" or "copilot" for a session of those tools; absent or "claude" otherwise.
    agent: Option<String>,
    // The session's notes.md: required for a Codex or Copilot session, which the app only
    // knows through this terminal.
    notes_path: Option<String>,
) -> Result<(), String> {
    let restart_slug = restart_slug.trim().to_string();
    if !restart_slug.is_empty() && !crate::is_safe_slug(&restart_slug) {
        return Err("invalid slug".into());
    }
    let (agent, agent_notes) = resolve_agent(agent.as_deref(), notes_path.as_deref(), crate::notes_md_under_root)?;
    // The session's own model (notes.md `model:`) for a Claude Resume or Restart, read from
    // the notes path the renderer sends with both.
    let own_notes = notes_path.as_deref().and_then(|n| crate::notes_md_under_root(n).ok());
    let session_model = model_of_notes(own_notes.as_deref());
    let eco = eco_env_prefix(eco_of_notes(own_notes.as_deref()));
    let mut sessions = state.sessions.lock().unwrap();
    if let Some(existing) = sessions.get_mut(&session_id) {
        // A pty whose child already exited (user typed `exit`, or claude quit) still has
        // its entry here: the reader thread emits pty-exit on EOF but can't reach this map.
        // Returning early on a dead entry would block reopen forever (no new pty spawns).
        // try_wait reaps an exited child; if it's gone, drop the stale entry so the spawn
        // below recreates it. A still-running child means we're genuinely already attached.
        match existing.child.try_wait() {
            Ok(Some(_)) => {
                sessions.remove(&session_id);
            }
            _ => return Ok(()),
        }
    }

    // Spawn at the size the renderer already measured, so claude renders at the
    // right width from the first line (it won't reflow earlier output on resize).
    let size = PtySize {
        rows: if rows == 0 { 24 } else { rows },
        cols: if cols == 0 { 80 } else { cols },
        pixel_width: 0,
        pixel_height: 0,
    };
    let pair = native_pty_system().openpty(size).map_err(|e| e.to_string())?;

    // Resume the session in an INTERACTIVE login shell (so PATH/etc. are set and `claude`
    // is found), from the session's recorded cwd (Claude Code keys --resume by directory).
    // Interactive matters: tools like `claude` are commonly added to PATH in ~/.zshrc
    // (sourced only for interactive shells), not ~/.zprofile. A plain login shell (`-lc`)
    // skips ~/.zshrc, so a Finder-launched app (which inherits only a minimal PATH) then
    // can't find `claude`. `-ilc` sources both, matching a real terminal tab.
    let shell = crate::shell::user_shell();
    let command = command.trim().to_string();
    // Where a Codex or Copilot session starts, and its id when known at launch: the poll
    // matches a new Codex rollout against the first, and never overwrites the second.
    let mut agent_dir = crate::agents::session::canonical(&cwd);
    let mut agent_id: Option<String> = None;
    let inner = if let Some(notes) = agent_notes.as_deref().filter(|_| command.is_empty()) {
        // Resume or Restart of a Codex or Copilot session (a new one comes as `command`).
        let model = crate::config::agent_model(&crate::config::load(), agent);
        let r = crate::agents::session::relaunch_line(agent, notes, &cwd, &session_id, !restart_slug.is_empty(), &model)?;
        agent_dir = r.dir;
        agent_id = r.session_id;
        r.line
    } else if !command.is_empty() {
        if let Some(notes) = agent_notes.as_deref() {
            // A new session: Copilot's id is the one the app wrote into its notes.
            agent_id = std::fs::read_to_string(notes)
                .ok()
                .and_then(|c| crate::reader::parse_frontmatter(&c).get("session_id").cloned())
                .filter(|s| crate::is_valid_session_id(s));
        }
        // Verbatim command from start_session(embedded=true): `cd <dir> && [git checkout
        // <branch> && ] claude --model X '/ao:start-session …'`. Every interpolation was
        // shell_quote'd in lib.rs, so it's safe to run as-is — same shape as the
        // /ao:restart-session branch, which already runs a slash command in the pty.
        command
    } else if restart_slug.is_empty() {
        // --permission-mode auto: the resumed session must be able to run /ao:close-session
        // and /ao:save-session (which WRITE notes.md and bail in plan mode). Without it a
        // resume in plan mode can never record its close → it lingers as "stale". Matches
        // +New / Import.
        let settings_arg = crate::launch_args();
        format!(
            "cd {} && {}claude --resume {}{} --permission-mode auto{}",
            shell_quote(&cwd),
            eco,
            shell_quote(&crate::resume_target(&session_id)),
            model_flag_for(session_model.as_deref()),
            settings_arg,
        )
    } else {
        // /ao:restart-session rebuilds from notes — no transcript needed. Auto mode so the
        // skill (which writes + re-registers) and a later /ao:close-session aren't blocked.
        let settings_arg = crate::launch_args();
        format!(
            "cd {} && {}claude{} --permission-mode auto{} {}",
            shell_quote(&cwd),
            eco,
            model_flag_for(session_model.as_deref()),
            settings_arg,
            shell_quote(&format!("/ao:restart-session {restart_slug}")),
        )
    };
    let mut cmd = CommandBuilder::new(&shell);
    cmd.arg("-ilc");
    cmd.arg(&inner);
    for (k, v) in std::env::vars() {
        // Don't leak the HOST terminal's identity into the embedded pty. Launched
        // from iTerm (e.g. `cargo tauri dev`), the app inherits TERM_PROGRAM=iTerm.app
        // + ITERM_*/LC_TERMINAL — which makes the resumed `claude` emit iTerm-
        // proprietary escape sequences (the title-badge) that xterm.js can't parse,
        // so they render as stray on-screen artifacts. Present a plain xterm instead.
        if matches!(
            k.as_str(),
            "TERM_PROGRAM" | "TERM_PROGRAM_VERSION" | "TERM_SESSION_ID"
                | "LC_TERMINAL" | "LC_TERMINAL_VERSION"
        ) || k.starts_with("ITERM")
        {
            continue;
        }
        cmd.env(k, v);
    }
    // xterm.js is an xterm-256color terminal — say so explicitly (rather than
    // inheriting whatever the host advertised).
    cmd.env("TERM", "xterm-256color");
    if let Some(home) = dirs::home_dir() {
        cmd.cwd(home);
    }

    let mut child = pair.slave.spawn_command(cmd).map_err(|e| e.to_string())?;
    let child_pid = child.process_id().unwrap_or(0);
    // The child is live from here on — if wiring its I/O fails, kill + reap it
    // before erroring, or it runs unmanaged forever (never in the map, so no
    // pty_kill/kill_all can reach it) and its shell lingers as a zombie.
    let io = pair.master.try_clone_reader().and_then(|r| pair.master.take_writer().map(|w| (r, w)));
    let (mut reader, writer) = match io {
        Ok(rw) => rw,
        Err(e) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(e.to_string());
        }
    };
    drop(pair.slave); // close our handle to the slave so the child owns it

    // Reader thread → stream output to the renderer; emit pty-exit on EOF.
    let app2 = app.clone();
    let sid = session_id.clone();
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        let mut carry: Vec<u8> = Vec::new(); // incomplete trailing UTF-8 across reads
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let data = decode_chunk(&mut carry, &buf[..n]);
                    if data.is_empty() {
                        continue; // whole chunk was an incomplete multibyte tail
                    }
                    let _ = app2.emit("pty-data", serde_json::json!({ "sessionId": sid, "data": data }));
                }
            }
        }
        let _ = app2.emit("pty-exit", serde_json::json!({ "sessionId": sid }));
    });

    let agent_meta = agent_notes.map(|notes_path| AgentPty {
        agent,
        notes_path,
        cwd: agent_dir,
        spawned_at: std::time::SystemTime::now(),
        pid: child_pid,
        session_id: agent_id,
    });
    sessions.insert(session_id, Session { master: pair.master, writer: Arc::new(Mutex::new(writer)), child, agent: agent_meta });
    set_live_agent_notes(&sessions.values().filter_map(|s| s.agent.clone()).collect::<Vec<_>>());
    Ok(())
}

/// A session's input end, shared so a write can run outside the sessions lock.
type SharedWriter = Arc<Mutex<Box<dyn Write + Send>>>;

/// Write `data` to the writer `pick` selects from the entry `id` of `map`.
///
/// The write blocks for as long as the child does not read its input: during shell rc
/// startup, while node is busy, or forever for a stopped process. The writer is
/// therefore cloned out of the map first and the sessions lock is released before the
/// write, so other terminals keep taking input and `pty_kill` can still end this one.
/// Killing the child closes the pty, which makes the stuck write fail and return.
fn send_input<V>(
    map: &Mutex<HashMap<String, V>>,
    id: &str,
    data: &[u8],
    pick: impl FnOnce(&V) -> &SharedWriter,
) {
    let Some(writer) = map.lock().unwrap().get(id).map(|v| Arc::clone(pick(v))) else {
        return;
    };
    let mut w = writer.lock().unwrap();
    let _ = w.write_all(data);
    let _ = w.flush();
}

/// Async so a write that blocks on a child not reading its input stalls a worker
/// thread, not the main thread that runs the whole window.
#[tauri::command(async)]
pub fn pty_input(state: tauri::State<'_, PtyManager>, session_id: String, data: String) {
    send_input(&state.sessions, &session_id, data.as_bytes(), |s| &s.writer);
}

#[tauri::command]
pub fn pty_resize(state: tauri::State<PtyManager>, session_id: String, cols: u16, rows: u16) {
    if let Some(s) = state.sessions.lock().unwrap().get(&session_id) {
        let _ = s.master.resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 });
    }
}

#[tauri::command]
pub fn pty_kill(state: tauri::State<PtyManager>, session_id: String) {
    // Take the session out (releasing the lock at the end of THIS statement — binding
    // to a local avoids holding the mutex across the blocking wait below).
    let session = {
        let mut map = state.sessions.lock().unwrap();
        let s = map.remove(&session_id);
        set_live_agent_notes(&map.values().filter_map(|s| s.agent.clone()).collect::<Vec<_>>());
        s
    };
    if let Some(mut s) = session {
        let _ = s.child.kill();
        // kill() only signals; wait() reaps it. Without this the SIGKILL'd shell
        // lingers as a <defunct> zombie until app exit (one per open/close-session).
        let _ = s.child.wait();
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn eco_puts_subagents_on_sonnet_and_off_adds_nothing() {
        assert_eq!(
            super::eco_env_prefix(true),
            "CLAUDE_CODE_SUBAGENT_MODEL=sonnet "
        );
        assert_eq!(super::eco_env_prefix(false), "");
    }

    #[test]
    fn a_session_eco_choice_wins_over_the_global_setting() {
        let on = serde_json::json!({ "ecoMode": true });
        let off = serde_json::json!({ "ecoMode": false });
        let notes = |v: &str| format!("---\nname: x\neco_mode: {v}\n---\n# x\n");
        assert!(super::eco_with(&off, Some(&notes("true"))));
        assert!(!super::eco_with(&on, Some(&notes("false"))));
        assert!(super::eco_with(&on, Some("---\nname: x\n---\n")), "absent: the global setting");
        assert!(!super::eco_with(&off, None), "no notes: the global setting");
        assert!(super::eco_with(&on, Some(&notes("yes"))), "not a boolean: the global setting");
    }

    use super::resolve_agent;

    // A session whose notes can no longer be confirmed (its space was moved) must never be
    // launched as Claude Code when those notes say another tool runs it.
    #[test]
    fn a_codex_session_is_never_launched_as_claude() {
        use crate::agents::AgentId;
        let d = std::env::temp_dir().join(format!("ao-pty-agent-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let codex = d.join("codex.md");
        std::fs::write(&codex, "---\nagent: codex\nsession_id: 01a0\n---\n").unwrap();
        let claude = d.join("claude.md");
        std::fs::write(&claude, "---\nsession_id: c4c7\n---\n").unwrap();
        let ok = |p: &str| Ok(std::path::PathBuf::from(p));
        let refused = |_: &str| Err("notes.md is outside the configured roots".to_string());
        let c = codex.to_str().unwrap();
        assert_eq!(resolve_agent(None, Some(c), ok).unwrap(), (AgentId::Codex, Some(c.to_string())));
        let e = resolve_agent(None, Some(c), refused).unwrap_err();
        assert!(e.contains("Codex") && e.contains("outside the configured roots"), "{e}");
        assert_eq!(resolve_agent(None, Some(claude.to_str().unwrap()), refused).unwrap(), (AgentId::Claude, None), "a Claude session is unchanged");
        assert_eq!(resolve_agent(None, Some("/no/such/notes.md"), refused).unwrap(), (AgentId::Claude, None));
        assert_eq!(resolve_agent(Some("claude"), Some(c), ok).unwrap(), (AgentId::Claude, None), "an explicit agent wins: a +New at that path");
        assert!(resolve_agent(Some("codx"), None, ok).is_err());
        assert!(resolve_agent(Some("codex"), None, ok).unwrap_err().contains("needs its notes path"));
        let _ = std::fs::remove_dir_all(&d);
    }
    use super::model_flag_from;
    use serde_json::json;

    // The default has to be "say nothing", not "say opus": an app that always passes
    // --model overrides the user's own settings.json on every launch, which is the bug
    // this key exists to fix.
    #[test]
    fn an_unset_model_sends_no_flag_at_all() {
        assert_eq!(model_flag_from(&json!({})), "");
        assert_eq!(model_flag_from(&json!({ "claudeModel": "" })), "");
        // Per-session model > claudeModel > no flag.
        let cfg = json!({ "claudeModel": "opus[1m]" });
        assert_eq!(super::model_flag_with(&cfg, Some("sonnet")), " --model 'sonnet'");
        assert_eq!(super::model_flag_with(&cfg, None), " --model 'opus[1m]'");
        assert_eq!(super::model_flag_with(&json!({}), None), "");
        assert_eq!(super::model_flag_with(&cfg, Some("--evil")), " --model 'opus[1m]'", "an invalid recorded model is ignored");
        assert_eq!(super::notes_model("---\nname: x\nmodel: opus[1m]\n---\n"), Some("opus[1m]".to_string()));
        assert_eq!(super::notes_model("---\nname: x\n---\n"), None);
        assert_eq!(model_flag_from(&json!({ "claudeModel": "   " })), "");
    }

    // `[1m]` is a glob to the shell; unquoted, the launch fails with no useful error.
    #[test]
    fn a_chosen_model_is_shell_quoted() {
        let out = model_flag_from(&json!({ "claudeModel": "opus[1m]" }));
        assert!(out.starts_with(" --model "), "{out}");
        assert!(out.contains("opus[1m]"), "{out}");
        assert!(out.contains('\'') || out.contains('\\'), "brackets must be escaped: {out}");
    }

    use super::{decode_chunk, shell_quote};

    #[test]
    fn shell_quote_wraps_plain_strings() {
        assert_eq!(shell_quote("abc"), "'abc'");
        assert_eq!(shell_quote(""), "''");
        assert_eq!(shell_quote("/Users/dev/work/FEAT/x"), "'/Users/dev/work/FEAT/x'");
    }

    #[test]
    fn shell_quote_neutralizes_single_quotes() {
        // The single quote is the ONLY char that can break out of a '…' context;
        // it must become the canonical '\'' sequence.
        assert_eq!(shell_quote("a'b"), "'a'\\''b'");
    }

    #[test]
    fn shell_quote_leaves_other_metachars_literal() {
        // $, backtick, ", \, ;, &, |, newline are all literal inside single quotes —
        // with no single quote present, the output is just the input wrapped in '…'.
        let s = "a $b `c` \"d\" \\e ; f & g | h\n";
        assert_eq!(shell_quote(s), format!("'{s}'"));
    }

    #[test]
    fn box_draw_split_across_chunks_is_not_corrupted() {
        // ─ (U+2500) = E2 94 80, split after the first byte across two reads.
        let mut carry = Vec::new();
        assert_eq!(decode_chunk(&mut carry, &[0xE2]), ""); // nothing emittable yet
        assert_eq!(carry, vec![0xE2]); // incomplete tail carried
        assert_eq!(decode_chunk(&mut carry, &[0x94, 0x80]), "\u{2500}");
        assert!(carry.is_empty());
    }

    #[test]
    fn accented_char_split_keeps_ascii_then_completes() {
        // "c" + start of é (C3) in one read; A9 in the next.
        let mut carry = Vec::new();
        assert_eq!(decode_chunk(&mut carry, &[0x63, 0xC3]), "c");
        assert_eq!(carry, vec![0xC3]);
        assert_eq!(decode_chunk(&mut carry, &[0xA9]), "\u{e9}"); // é
    }

    #[test]
    fn complete_chunk_passes_through_and_carry_stays_empty() {
        let mut carry = Vec::new();
        assert_eq!(decode_chunk(&mut carry, "check dans".as_bytes()), "check dans");
        assert!(carry.is_empty());
    }

    #[test]
    fn four_byte_emoji_split_across_chunks() {
        // 😀 U+1F600 = F0 9F 98 80, split after the first two bytes.
        let mut carry = Vec::new();
        assert_eq!(decode_chunk(&mut carry, &[0xF0, 0x9F]), ""); // incomplete → nothing yet
        assert_eq!(carry, vec![0xF0, 0x9F]);
        assert_eq!(decode_chunk(&mut carry, &[0x98, 0x80]), "\u{1F600}");
        assert!(carry.is_empty());
    }

    #[test]
    fn invalid_byte_does_not_carry_a_following_incomplete_tail() {
        // 'a', 0xFF (invalid), 0xC3 (start of a 2-byte char, incomplete at EOF).
        // The invalid byte forces a lossy conversion of the whole tail, so the trailing
        // C3 is replaced rather than carried — guarantees no infinite carry/loop.
        let mut carry = Vec::new();
        let out = decode_chunk(&mut carry, &[0x61, 0xFF, 0xC3]);
        assert!(out.starts_with('a'));
        assert_eq!(out.matches('\u{FFFD}').count(), 2);
        assert!(carry.is_empty());
    }

    #[test]
    fn genuinely_invalid_bytes_are_replaced_not_carried() {
        // 0xFF is never valid UTF-8 — must be replaced, never carried (no infinite loop).
        let mut carry = Vec::new();
        let out = decode_chunk(&mut carry, &[0x61, 0xFF, 0x62]);
        assert!(carry.is_empty());
        assert!(out.starts_with('a') && out.ends_with('b'));
        assert!(out.contains('\u{FFFD}'));
    }

    use super::{send_input, SharedWriter};
    use std::collections::HashMap;
    use std::io::Write;
    use std::sync::{mpsc, Arc, Mutex};

    /// A pty whose child is not reading: write() blocks until `release` fires.
    struct StalledPty {
        entered: mpsc::Sender<()>,
        release: Arc<Mutex<mpsc::Receiver<()>>>,
    }
    impl Write for StalledPty {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            let _ = self.entered.send(());
            let _ = self.release.lock().unwrap().recv();
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    // A paste into a terminal that is not reading blocks in write(). If that write held
    // the sessions lock, no other terminal could take input and pty_kill could not
    // remove the stuck one, so the window stayed frozen until the child read.
    #[test]
    fn a_stalled_write_does_not_hold_the_sessions_lock() {
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let writer: SharedWriter = Arc::new(Mutex::new(Box::new(StalledPty {
            entered: entered_tx,
            release: Arc::new(Mutex::new(release_rx)),
        })));
        let map = Arc::new(Mutex::new(HashMap::from([("s".to_string(), writer)])));
        let m2 = Arc::clone(&map);
        let t = std::thread::spawn(move || send_input(&m2, "s", b"paste", |w| w));
        entered_rx.recv().unwrap(); // the write is now blocked inside the pty
        let free = map.try_lock().is_ok();
        release_tx.send(()).unwrap();
        t.join().unwrap();
        assert!(free, "the sessions lock is held for the whole blocked write");
    }
}
