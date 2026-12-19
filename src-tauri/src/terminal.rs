//! Reveal-only helpers for a Claude session the user started OUTSIDE the app.
//! AO never opens or drives an external terminal itself (removed 2026-12-19); these only
//! find and focus the window of a session that already runs in one.
//! macOS: iTerm2 / Terminal.app lookup by tty (osascript). Linux: unsupported.

/// The controlling tty of a pid (e.g. "/dev/ttys003"), via `ps`. None when the
/// process has no terminal tty — e.g. it runs in our embedded pty rather than a
/// real terminal window (so there's nothing to reveal).
#[cfg(target_os = "macos")]
pub(crate) fn session_tty(pid: i64) -> Option<String> {
    if pid <= 0 {
        return None;
    }
    let out = std::process::Command::new("ps")
        .args(["-o", "tty=", "-p", &pid.to_string()])
        .output()
        .ok()?;
    let t = String::from_utf8_lossy(&out.stdout).trim().to_string();
    // ps prints "ttys003", or "??" / "" when there is no controlling terminal.
    if !t.starts_with("ttys") {
        return None;
    }
    Some(format!("/dev/{t}"))
}

/// Find the tab whose tty matches in `app_name` ("iTerm2" | "Terminal"); if
/// `select`, bring it to front. Returns true if found. `tty` is an argv arg (never
/// interpolated into the script body) → no injection. The `is running` guard keeps
/// a mere check from launching the terminal app.
#[cfg(target_os = "macos")]
fn reveal_in(app_name: &str, tty: &str, select: bool) -> bool {
    let script = if app_name == "iTerm2" {
        r#"on run argv
  set tgt to item 1 of argv
  set md to item 2 of argv
  if application "iTerm2" is running then
    tell application "iTerm2"
      repeat with w in windows
        repeat with t in tabs of w
          repeat with s in sessions of t
            if (tty of s) is tgt then
              if md is "select" then
                -- `tell s to select` alone selects the session WITHIN its tab but
                -- does NOT bring its window forward, so `activate` showed whatever
                -- window was current (wrong one). `select w` raises the right
                -- window; then select the tab + the (possibly split-pane) session.
                --
                -- A HOTKEY window is not an ordinary window: it is hidden by iTerm's
                -- hotkey mechanism, and `select w` + `activate` select the tab without
                -- ever un-hiding it (the user sees nothing happen). Those windows only
                -- come back via `reveal hotkey window`. Wrapped in `try` so an older
                -- iTerm lacking the `is hotkey window` property falls back to `select w`
                -- instead of erroring out the whole script.
                set didReveal to false
                try
                  if (is hotkey window of w) then
                    tell w to reveal hotkey window
                    set didReveal to true
                  end if
                end try
                if not didReveal then select w
                tell t to select
                tell s to select
                activate
              end if
              return "1"
            end if
          end repeat
        end repeat
      end repeat
    end tell
  end if
  return "0"
end run"#
    } else {
        r#"on run argv
  set tgt to item 1 of argv
  set md to item 2 of argv
  if application "Terminal" is running then
    tell application "Terminal"
      repeat with w in windows
        repeat with t in tabs of w
          if (tty of t) is tgt then
            if md is "select" then
              set selected of t to true
              set frontmost of w to true
              activate
            end if
            return "1"
          end if
        end repeat
      end repeat
    end tell
  end if
  return "0"
end run"#
    };
    let out = std::process::Command::new("osascript")
        .arg("-e")
        .arg(script)
        .arg(tty)
        .arg(if select { "select" } else { "check" })
        .output();
    matches!(out, Ok(o) if String::from_utf8_lossy(&o.stdout).trim() == "1")
}

/// Look for the session's window wherever it might be — iTerm (if installed) then
/// Terminal.app — `select` brings it forward.
#[cfg(target_os = "macos")]
pub(crate) fn scan_terminals(tty: &str, select: bool) -> bool {
    if std::path::Path::new("/Applications/iTerm.app").exists() && reveal_in("iTerm2", tty, select) {
        return true;
    }
    reveal_in("Terminal", tty, select)
}

// ── Linux ────────────────────────────────────────────────────────────────────
// Same `pub(crate)` API as the macOS adapters above. Window reveal has no portable
// X11/Wayland equivalent, so `session_tty` returns None and `scan_terminals` is a
// no-op — which makes `can_reveal_terminal` false (the UI never offers the button)
// and `reveal_terminal` error cleanly.

/// No portable way to map a pid to a focusable terminal window on Linux, so reveal
/// is unsupported: returning None makes `can_reveal_terminal` false.
#[cfg(not(target_os = "macos"))]
pub(crate) fn session_tty(_pid: i64) -> Option<String> {
    None
}

/// Reveal is unsupported on Linux (see `session_tty`); always false.
#[cfg(not(target_os = "macos"))]
pub(crate) fn scan_terminals(_tty: &str, _select: bool) -> bool {
    false
}
