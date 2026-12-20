//! Cleans up what earlier versions installed under `~/.claude`, now that the app's skills
//! and hooks ship as a plugin (see `plugin.rs`).
//!
//! Up to 0.29 the app copied its skills into `~/.claude/skills/<name>`, kept a pristine
//! copy of each under `~/.claude/skills/.ao-base/<name>`, and copied its hook scripts into
//! `~/.claude/hooks`. Left in place, every session would see each command twice
//! (`/start-session` and `/ao:start-session`), and the old copies would never update again.
//!
//! The rules keep anything that might be the user's:
//!
//! - A skill whose copy still matches its `.ao-base` snapshot is the app's, unchanged:
//!   removed.
//! - A skill that differs from its snapshot was edited: moved to
//!   `~/.claude/skills/.ao-archive/<date>/<name>`, never deleted.
//! - A folder with no snapshot is not provably the app's: left alone.
//! - `lib/` stays: a skill of the user's own, copied from one of the app's, may still call
//!   its helpers by that path.
//! - A hook script that `~/.claude/settings.json` does not reference never runs: removed.
//!   One it does reference is refreshed to this build, because the launch settings skip a
//!   hook the user already wired globally (`hooks::launch_hooks`) and the user's own
//!   wiring would otherwise run an old copy forever. The app never edits settings.json.

use crate::config;
use crate::plugin;
use serde::Serialize;
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

const BASE_DIR: &str = ".ao-base";
const ARCHIVE_DIR: &str = ".ao-archive";
const MANIFEST_FILE: &str = ".ao-install-manifest.json";

/// What the launch pass did, for a one-line notice. Empty lists on every launch after the
/// first one that found old copies.
#[derive(Serialize, Default, Debug, PartialEq)]
pub struct Report {
    /// Unchanged copies removed from `~/.claude/skills`.
    pub removed: Vec<String>,
    /// Edited copies moved under `~/.claude/skills/.ao-archive/<date>/`.
    pub archived: Vec<String>,
    /// Where the archived copies went, when there are any.
    pub archive_dir: Option<String>,
    /// Hook scripts removed from `~/.claude/hooks`.
    pub hooks_removed: Vec<String>,
}

#[derive(Serialize)]
pub struct PrepareReport {
    pub plugin_dir: String,
    #[serde(flatten)]
    pub legacy: Report,
    pub config_seeded: bool,
    pub dirs_created: Vec<String>,
}

fn snapshot(root: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    fn walk(dir: &Path, root: &Path, out: &mut BTreeMap<PathBuf, Vec<u8>>) {
        let Ok(entries) = fs::read_dir(dir) else { return };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                walk(&path, root, out);
            } else if let (Ok(rel), Ok(bytes)) = (path.strip_prefix(root), fs::read(&path)) {
                out.insert(rel.to_path_buf(), bytes);
            }
        }
    }
    let mut out = BTreeMap::new();
    walk(root, root, &mut out);
    out
}

/// Move `from` to `to`, creating `to`'s parent first.
fn move_dir(from: &Path, to: &Path) -> std::io::Result<()> {
    if let Some(parent) = to.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::rename(from, to)
}

/// Apply the skill rules to `dst` (`~/.claude/skills`). `date` names the archive folder.
fn migrate_skills(dst: &Path, names: &[String], date: &str, report: &mut Report) {
    let base_root = dst.join(BASE_DIR);
    for name in names {
        let copy = dst.join(name);
        let base = base_root.join(name);
        if !base.is_dir() {
            // No snapshot: never provably the app's. A copy from before the snapshots
            // existed stays too; the user sees both names and can delete it.
            continue;
        }
        if copy.is_dir() {
            if snapshot(&copy) == snapshot(&base) {
                if fs::remove_dir_all(&copy).is_err() {
                    continue;
                }
                report.removed.push(name.clone());
            } else {
                let dest = dst.join(ARCHIVE_DIR).join(date).join(name);
                if move_dir(&copy, &dest).is_err() {
                    continue;
                }
                report.archived.push(name.clone());
                report.archive_dir = Some(dest.parent().unwrap_or(&dest).to_string_lossy().into_owned());
            }
        }
        let _ = fs::remove_dir_all(&base);
    }
    // The snapshots and the install stamp only served the old installer.
    if fs::read_dir(&base_root).is_ok_and(|mut d| d.next().is_none()) {
        let _ = fs::remove_dir(&base_root);
    }
    if !base_root.exists() {
        let _ = fs::remove_file(dst.join(MANIFEST_FILE));
    }
}

/// Apply the hook rules to `dir` (`~/.claude/hooks`), given the user's settings.json.
fn migrate_hooks(dir: &Path, settings: &serde_json::Value, report: &mut Report) {
    for file in crate::hooks::shipped_files() {
        let path = dir.join(file);
        if !path.is_file() {
            continue;
        }
        if crate::hooks::is_wired(settings, file) {
            if let Some(bytes) = plugin::hook_file(file) {
                if fs::read(&path).ok().as_deref() != Some(bytes) {
                    let _ = fs::write(&path, bytes);
                }
            }
        } else if fs::remove_file(&path).is_ok() {
            report.hooks_removed.push(file.to_string());
        }
    }
}

fn user_settings() -> serde_json::Value {
    fs::read_to_string(config::home().join(".claude").join("settings.json"))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        // Unreadable settings: treat every script as wired, so none is deleted on a guess.
        .unwrap_or(serde_json::Value::Null)
}

pub fn migrate() -> Report {
    let mut report = Report::default();
    let claude = config::home().join(".claude");
    let date = crate::local_date_time().map(|(d, _)| d).unwrap_or_else(|| "undated".into());
    migrate_skills(&claude.join("skills"), &plugin::skill_names(), &date, &mut report);
    let settings = user_settings();
    if !settings.is_null() {
        migrate_hooks(&claude.join("hooks"), &settings, &mut report);
    }
    report
}

/// Run once at launch: write this build's plugin, clean up the old copies, and seed the
/// config and category folders a fresh install needs.
#[tauri::command(async)]
pub fn prepare_plugin() -> Result<PrepareReport, String> {
    let dir = plugin::ensure()?;
    let legacy = migrate();
    let config_seeded = config::seed_default_if_absent()?;
    let mut dirs_created = Vec::new();
    for base in config::category_base_dirs() {
        if !base.exists() && fs::create_dir_all(&base).is_ok() {
            dirs_created.push(base.to_string_lossy().into_owned());
        }
    }
    Ok(PrepareReport { plugin_dir: dir.to_string_lossy().into_owned(), legacy, config_seeded, dirs_created })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn tmp(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ao-legacy-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    fn put(path: &Path, text: &str) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    fn names(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn unchanged_copies_go_edited_ones_are_archived_and_unknown_ones_stay() {
        let dst = tmp("skills");
        for n in ["route", "learn"] {
            put(&dst.join(n).join("SKILL.md"), "app");
            put(&dst.join(BASE_DIR).join(n).join("SKILL.md"), "app");
        }
        put(&dst.join("learn/SKILL.md"), "edited");
        put(&dst.join("sync-refs/SKILL.md"), "no snapshot");
        put(&dst.join("my-own/SKILL.md"), "theirs");
        put(&dst.join("lib/aoconfig.py"), "helpers");
        put(&dst.join(MANIFEST_FILE), "{}");

        let mut report = Report::default();
        migrate_skills(&dst, &names(&["route", "learn", "sync-refs"]), "2026-12-20", &mut report);

        assert_eq!(report.removed, names(&["route"]));
        assert_eq!(report.archived, names(&["learn"]));
        assert!(!dst.join("route").exists());
        assert_eq!(fs::read_to_string(dst.join(".ao-archive/2026-12-20/learn/SKILL.md")).unwrap(), "edited");
        assert!(dst.join("sync-refs/SKILL.md").exists(), "no snapshot: left alone");
        assert!(dst.join("my-own/SKILL.md").exists());
        assert!(dst.join("lib/aoconfig.py").exists(), "lib stays for skills copied from the app's");
        assert!(!dst.join(BASE_DIR).exists());
        assert!(!dst.join(MANIFEST_FILE).exists());

        // A second launch finds nothing left to do.
        let mut again = Report::default();
        migrate_skills(&dst, &names(&["route", "learn", "sync-refs"]), "2026-12-21", &mut again);
        assert_eq!(again, Report::default());
        let _ = fs::remove_dir_all(&dst);
    }

    #[test]
    fn unwired_hook_scripts_are_removed_and_wired_ones_refreshed() {
        let dir = tmp("hooks");
        put(&dir.join("learn_nudge.py"), "old");
        put(&dir.join("pr_attach.py"), "old");
        put(&dir.join("my_hook.py"), "theirs");
        let settings = json!({ "hooks": { "PostToolUse": [ { "matcher": "Bash", "hooks": [
            { "type": "command", "command": "python3 ~/.claude/hooks/pr_attach.py" } ] } ] } });

        let mut report = Report::default();
        migrate_hooks(&dir, &settings, &mut report);

        assert_eq!(report.hooks_removed, names(&["learn_nudge.py"]));
        assert_eq!(fs::read(dir.join("pr_attach.py")).unwrap(), plugin::hook_file("pr_attach.py").unwrap());
        assert!(dir.join("my_hook.py").exists());
        let _ = fs::remove_dir_all(&dir);
    }
}
