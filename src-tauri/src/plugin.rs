//! The app's skills and hooks, as a Claude Code plugin that only the sessions this app
//! launches load.
//!
//! The skills used to be copied into `~/.claude/skills`, next to the user's own: a skill
//! of theirs with the same name was overwritten, and every Claude Code session on the
//! machine saw the app's commands. Now the binary extracts them to
//! `~/.config/ai-agents-orchestrator/plugin/`, and every `claude` line the app builds
//! carries `--plugin-dir <that folder>`. Claude Code then exposes them as `/ao:<name>`
//! (the plugin's name is the namespace), in those sessions only, and nothing is written
//! under `~/.claude`.
//!
//! Measured on Claude Code 2.1.353 before this design was chosen: `--plugin-dir` loads the
//! plugin's skills and hooks and writes nothing to `~/.claude`; `--resume` of a session
//! started without the plugin finds the commands once relaunched with it; `--restricted`
//! accepts it; `${CLAUDE_PLUGIN_ROOT}` in a SKILL.md is substituted before the model reads
//! it, but the variable is EMPTY in the session's Bash environment. So a skill names its
//! helpers through the substituted text, never through `$CLAUDE_PLUGIN_ROOT` in a command.
//!
//! The folder path is stable across versions on purpose: Codex and Copilot sessions, which
//! do not load Claude plugins, are told to run `<plugin>/skills/lib/ao_ask.py` by path.

use crate::config;
use include_dir::{include_dir, Dir};
use std::collections::hash_map::DefaultHasher;
use std::fs;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// The repo's `skills/` and `hooks/`, embedded at compile time.
static SKILLS: Dir = include_dir!("$CARGO_MANIFEST_DIR/../skills");
static HOOKS: Dir = include_dir!("$CARGO_MANIFEST_DIR/../hooks");

/// The plugin's name, which Claude Code uses as the commands' namespace: `/ao:start-session`.
pub const NAME: &str = "ao";

/// The shared Python helpers: not a slash command.
pub const SHARED_LIB: &str = "lib";

/// Written last into a complete extraction; its content identifies the bundle.
const MARKER: &str = ".ao-plugin-bundle";

/// One extraction at a time: two launches racing would otherwise both swap the folder.
static LOCK: Mutex<()> = Mutex::new(());

/// Where the plugin lives. Stable across versions (see the module doc).
pub fn root() -> PathBuf {
    config::config_dir().join("plugin")
}

/// The shared helpers, for code and agent instructions that name them by path.
pub fn lib_dir() -> PathBuf {
    root().join("skills").join(SHARED_LIB)
}

/// A file that is part of the plugin: no tests, no bytecode, no Finder litter. The repo's
/// `hooks/` and `skills/lib/` keep their tests next to the code they test.
fn shipped(path: &Path) -> bool {
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    !(name.starts_with("test_")
        || name.ends_with(".pyc")
        || name == ".DS_Store"
        || path.components().any(|c| c.as_os_str() == "__pycache__"))
}

fn visit<'a>(dir: &'a Dir<'a>, out: &mut Vec<&'a include_dir::File<'a>>) {
    for f in dir.files() {
        if shipped(f.path()) {
            out.push(f);
        }
    }
    for d in dir.dirs() {
        if d.path().file_name().is_some_and(|n| n != "__pycache__") {
            visit(d, out);
        }
    }
}

/// Every file of a bundle tree, sorted by path so the fingerprint is stable.
fn files<'a>(dir: &'a Dir<'a>) -> Vec<&'a include_dir::File<'a>> {
    let mut out = Vec::new();
    visit(dir, &mut out);
    out.sort_by(|a, b| a.path().cmp(b.path()));
    out
}

fn manifest() -> String {
    let body = serde_json::json!({
        "name": NAME,
        "version": env!("CARGO_PKG_VERSION"),
        "description": "AI Agents Orchestrator's session commands and hooks, loaded only in the sessions the app launches.",
    });
    format!("{}\n", serde_json::to_string_pretty(&body).unwrap_or_default())
}

/// Identifies this build's plugin content: the app version plus a hash of every file.
fn fingerprint() -> String {
    let mut h = DefaultHasher::new();
    manifest().hash(&mut h);
    for (tag, dir) in [("skills", &SKILLS), ("hooks", &HOOKS)] {
        for f in files(dir) {
            tag.hash(&mut h);
            f.path().hash(&mut h);
            f.contents().hash(&mut h);
        }
    }
    format!("{} {:016x}", env!("CARGO_PKG_VERSION"), h.finish())
}

#[cfg(unix)]
fn read_only(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o444));
}
#[cfg(not(unix))]
fn read_only(_path: &Path) {}

fn write_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(path, bytes)?;
    // Read-only: an editor says so, and the ao_skill_guard hook refuses an agent's edit.
    // Directories stay writable so the next version can replace the folder.
    read_only(path);
    Ok(())
}

/// Write the whole plugin into `dir`, which must not exist yet.
fn extract_to(dir: &Path) -> std::io::Result<()> {
    for (sub, tree) in [("skills", &SKILLS), ("hooks", &HOOKS)] {
        for f in files(tree) {
            write_file(&dir.join(sub).join(f.path()), f.contents())?;
        }
    }
    write_file(&dir.join(".claude-plugin").join("plugin.json"), manifest().as_bytes())?;
    write_file(&dir.join(MARKER), fingerprint().as_bytes())
}

/// Make sure `root` holds exactly this build's plugin, and return it. A no-op when the
/// marker already names this bundle, which is every launch but the first after an update.
///
/// The new version is built beside the old one and swapped in with two renames, so a
/// session that starts meanwhile finds either the old plugin or the new one, never half
/// of each. A session already running keeps its skills in context; its hooks run the new
/// scripts from the next event on.
fn ensure_at(root: &Path) -> Result<PathBuf, String> {
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let want = fingerprint();
    if fs::read_to_string(root.join(MARKER)).ok().as_deref() == Some(want.as_str()) {
        return Ok(root.to_path_buf());
    }
    let parent = root.parent().ok_or("the plugin folder has no parent")?;
    fs::create_dir_all(parent).map_err(|e| format!("{}: {e}", parent.display()))?;
    let pid = std::process::id();
    let fresh = parent.join(format!("plugin.new-{pid}"));
    let stale = parent.join(format!("plugin.old-{pid}"));
    let _ = fs::remove_dir_all(&fresh);
    let _ = fs::remove_dir_all(&stale);
    extract_to(&fresh).map_err(|e| {
        let _ = fs::remove_dir_all(&fresh);
        format!("could not write the plugin to {}: {e}", fresh.display())
    })?;
    if root.exists() {
        fs::rename(root, &stale).map_err(|e| format!("could not move the old plugin aside: {e}"))?;
    }
    if let Err(e) = fs::rename(&fresh, root) {
        // Put the previous version back rather than leave no plugin at all.
        let _ = fs::rename(&stale, root);
        return Err(format!("could not install the plugin at {}: {e}", root.display()));
    }
    let _ = fs::remove_dir_all(&stale);
    Ok(root.to_path_buf())
}

/// This build's plugin, extracted if needed.
pub fn ensure() -> Result<PathBuf, String> {
    ensure_at(&root())
}

/// ` --plugin-dir '<plugin>'`, for every `claude` line the app builds. Empty when the
/// plugin cannot be written: the session still starts, without the app's commands, and
/// the reason goes to the log rather than into a terminal the user is about to type in.
///
/// Empty under `cargo test` too, so the many tests that compare whole command lines stay
/// about what they test; `arg_for` carries the format and has its own test.
pub fn arg() -> String {
    if cfg!(test) {
        return String::new();
    }
    match ensure() {
        Ok(dir) => arg_for(&dir),
        Err(e) => {
            log::warn!("[plugin] {e}");
            String::new()
        }
    }
}

fn arg_for(dir: &Path) -> String {
    format!(" --plugin-dir {}", crate::pty::shell_quote(&dir.to_string_lossy()))
}

/// The slash-command skills this app ships (excludes the shared `lib`).
pub fn skill_names() -> Vec<String> {
    let mut names: Vec<String> = SKILLS
        .dirs()
        .filter_map(|d| d.path().file_name().map(|n| n.to_string_lossy().into_owned()))
        .filter(|n| n != SHARED_LIB)
        .collect();
    names.sort();
    names
}

/// The SKILL.md of one of the app's skills, as shipped.
pub fn skill_md(name: &str) -> Option<&'static str> {
    SKILLS.get_file(format!("{name}/SKILL.md")).and_then(|f| f.contents_utf8())
}

/// The hook scripts this app ships, by file name.
pub fn hook_file(name: &str) -> Option<&'static [u8]> {
    HOOKS.get_file(name).map(|f| f.contents())
}

/// The command a session types to run one of the app's skills: `/ao:<name>`.
pub fn command(skill: &str) -> String {
    format!("/{NAME}:{skill}")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ao-plugin-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn extraction_lays_out_a_plugin_claude_code_can_load() {
        let base = temp("layout");
        let root = base.join("plugin");
        ensure_at(&root).unwrap();
        let manifest: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(root.join(".claude-plugin/plugin.json")).unwrap()).unwrap();
        assert_eq!(manifest["name"], NAME);
        for name in skill_names() {
            assert!(root.join("skills").join(&name).join("SKILL.md").is_file(), "{name}");
        }
        assert!(root.join("skills/lib/aoconfig.py").is_file());
        assert!(root.join("hooks/ao_session_start.py").is_file());
        // Tests stay in the repo.
        assert!(!root.join("hooks/test_pr_attach.py").exists());
        assert!(!root.join("skills/lib/test_aoconfig.py").exists());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn a_current_plugin_is_left_alone_and_a_stale_one_replaced() {
        let base = temp("swap");
        let root = base.join("plugin");
        ensure_at(&root).unwrap();
        // Same bundle: an extra file survives, nothing was rewritten.
        fs::write(root.join("extra"), "x").unwrap();
        ensure_at(&root).unwrap();
        assert!(root.join("extra").exists());
        // Another bundle: replaced whole, and no temporary folder left behind.
        fs::remove_file(root.join(MARKER)).unwrap();
        ensure_at(&root).unwrap();
        assert!(!root.join("extra").exists());
        let left: Vec<_> = fs::read_dir(&base).unwrap().flatten().map(|e| e.file_name()).collect();
        assert_eq!(left, vec![std::ffi::OsString::from("plugin")]);
        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn extracted_files_are_read_only() {
        use std::os::unix::fs::PermissionsExt;
        let base = temp("ro");
        let root = base.join("plugin");
        ensure_at(&root).unwrap();
        let mode = fs::metadata(root.join("skills/save-session/SKILL.md")).unwrap().permissions().mode();
        assert_eq!(mode & 0o222, 0);
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn the_argument_quotes_the_folder() {
        assert_eq!(arg_for(Path::new("/h/.config/ao/plugin")), " --plugin-dir '/h/.config/ao/plugin'");
        assert_eq!(command("start-session"), "/ao:start-session");
    }

    #[test]
    fn skill_names_are_the_slash_commands_only() {
        let names = skill_names();
        assert!(names.contains(&"start-session".to_string()));
        assert!(!names.contains(&SHARED_LIB.to_string()));
    }
}
