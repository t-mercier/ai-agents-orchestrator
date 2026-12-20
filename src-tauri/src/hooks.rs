//! The Claude Code hooks this app ships, and how a session the app launches runs them.
//!
//! The scripts live in the app's plugin folder (`plugin.rs`). Every session this app
//! launches gets a `--settings <file>` the app writes itself (`launch_settings_arg`), and
//! Claude Code MERGES that file's hooks with the user's global ones (verified empirically:
//! an injected hook and a global one both fired in a single run; only `statusLine` is
//! replace-not-merge). So `launch_hooks` puts every shipped hook the user has NOT wired
//! globally into that file, pointing at the plugin's copy. The app never edits
//! `~/.claude/settings.json`: a hook the user wired there by hand keeps running from
//! `~/.claude/hooks`, and `legacy_install` keeps that copy current.

use serde_json::{json, Value};

/// The hooks this app ships, in the order the UI lists them.
/// (`file`, the settings.json event, the matcher it needs, one line of what it does)
const SHIPPED: [(&str, &str, Option<&str>, &str); 8] = [
    (
        "ao_skill_guard.py",
        "PreToolUse",
        Some("Edit|Write|MultiEdit|NotebookEdit"),
        "Refuses an edit to one of this app's own skills and says to make a skill of your own instead — the dashboard depends on what these write.",
    ),
    (
        "ao_autosave.py",
        "Stop",
        None,
        "Has the model run /ao:save-session itself: suggested at 75% of context, required at 90%, and suggested after 30 minutes without a checkpoint — from the real context figure, not a byte count.",
    ),
    (
        "ao_checkpoint_relay.py",
        "UserPromptSubmit",
        None,
        "Hands the model the save advice ao_autosave left after its last reply — a Stop hook can show advice to you, but not to the model.",
    ),
    (
        "ao_precompact.py",
        "PreCompact",
        None,
        "Before a compaction, appends an (in progress) line to the session history so nothing forgets where the conversation lived.",
    ),
    (
        "ao_session_start.py",
        "SessionStart",
        None,
        "Tells each tracked session, as it starts, to /ao:learn as it goes and to save when asked; after a compaction, to save first.",
    ),
    (
        "pr_attach.py",
        "PostToolUse",
        // A regex over the tool name: the Bash call that runs `gh pr create|edit|reopen`, or
        // the GitHub MCP server's create tool under whatever name the server is registered.
        Some("Bash|mcp__.*__create_pull_request"),
        "Attaches a pull request to the session notes the moment `gh pr create` (or `edit`, `reopen`, or the GitHub MCP tool) returns its URL.",
    ),
    (
        "learn_nudge.py",
        "UserPromptSubmit",
        None,
        "Nudges the model to check /ao:learn when your own wording states a preference or correction.",
    ),
    (
        "notes_steps_guard.py",
        "PostToolUse",
        Some("Edit|Write|MultiEdit"),
        "After an edit to a notes.md, sends the model back to its Next steps when they break the rule: at most 7, one line of 100 characters each, finished ones deleted.",
    ),
];

/// The file names of the shipped hooks.
pub fn shipped_files() -> impl Iterator<Item = &'static str> {
    SHIPPED.iter().map(|(file, ..)| *file)
}

/// The shell one-liner that runs a hook from the plugin folder. Claude Code hands every
/// hook its payload on stdin; `pr_attach` reads it through a variable so the Bash
/// one-liner it is documented with stays pasteable. All of them swallow their own errors
/// and exit 0, because a hook that fails must never be the reason a turn breaks.
fn command_for(file: &str) -> String {
    let script = crate::pty::shell_quote(&crate::plugin::root().join("hooks").join(file).to_string_lossy());
    match file {
        "pr_attach.py" => format!("IN=$(cat); printf '%s' \"$IN\" | python3 {script} 2>/dev/null; true"),
        _ => format!("python3 {script} 2>/dev/null; true"),
    }
}

fn walk(v: &Value, needle: &str) -> bool {
    match v {
        Value::String(s) => s.contains(needle),
        Value::Array(a) => a.iter().any(|x| walk(x, needle)),
        Value::Object(o) => o.values().any(|x| walk(x, needle)),
        _ => false,
    }
}

/// Is this hook already referenced anywhere under `settings.hooks`? Matching on the file
/// name rather than the exact command means a user who tuned the one-liner by hand is
/// still recognised as wired, and is never handed a duplicate.
pub(crate) fn is_wired(settings: &Value, file: &str) -> bool {
    settings.get("hooks").is_some_and(|h| walk(h, file))
}

const PR_ATTACH: &str = "pr_attach.py";
/// The matcher to add when `pr_attach` is already declared under a group that cannot see
/// the MCP tool (a plain `Bash`, the shape every install before 0.15 wrote). Not
/// `Bash|…`: the Bash half is already covered, and a second Bash group would attach every
/// PR twice.
const PR_ATTACH_MCP_ONLY: &str = "mcp__.*__create_pull_request";

/// Does some PostToolUse group that runs `pr_attach` also match the MCP create tool?
fn pr_attach_sees_mcp(settings: &Value) -> bool {
    settings
        .get("hooks")
        .and_then(|h| h.get("PostToolUse"))
        .and_then(Value::as_array)
        .is_some_and(|groups| {
            groups.iter().any(|g| {
                g.get("matcher").and_then(Value::as_str).is_some_and(|m| m.contains("create_pull_request"))
                    && walk(g, PR_ATTACH)
            })
        })
}

/// What `settings` still lacks for this hook: `None` when it is fully declared;
/// `Some(matcher)` when a group with that matcher (or none, for matcher-less events) must
/// be added. `pr_attach` is the one hook with a partial state: declared under a group that
/// matches only `Bash`, it attaches `gh` PRs and misses MCP ones — the gap is then an
/// MCP-only group, never a rewrite of the user's own group, whose other hooks must not be
/// widened to a tool they never asked to see.
fn gap(settings: &Value, file: &str, matcher: Option<&str>) -> Option<Option<String>> {
    if !is_wired(settings, file) {
        return Some(matcher.map(String::from));
    }
    if file == PR_ATTACH && !pr_attach_sees_mcp(settings) {
        return Some(Some(PR_ATTACH_MCP_ONLY.to_string()));
    }
    None
}

/// Declare `file` under `event` in `settings`, with `matcher` when the event takes one.
/// Joins an existing group for the SAME matcher rather than adding a second, which Claude
/// Code would run as a separate matcher; a group for a different matcher is a different
/// rule and is left alone.
fn add_group(settings: &mut Value, file: &str, event: &str, matcher: Option<&str>) {
    let entry = json!({ "type": "command", "command": command_for(file) });
    let hooks = settings
        .as_object_mut()
        .unwrap()
        .entry("hooks")
        .or_insert_with(|| json!({}));
    if !hooks.is_object() {
        *hooks = json!({});
    }
    let list = hooks
        .as_object_mut()
        .unwrap()
        .entry(event)
        .or_insert_with(|| json!([]));
    if !list.is_array() {
        *list = json!([]);
    }
    let arr = list.as_array_mut().unwrap();
    match matcher {
        Some(m) => {
            if let Some(group) = arr.iter_mut().find(|g| g.get("matcher").and_then(Value::as_str) == Some(m)) {
                let inner = group
                    .as_object_mut()
                    .unwrap()
                    .entry("hooks")
                    .or_insert_with(|| json!([]));
                if !inner.is_array() {
                    *inner = json!([]);
                }
                inner.as_array_mut().unwrap().push(entry);
            } else {
                arr.push(json!({ "matcher": m, "hooks": [entry] }));
            }
        }
        None => arr.push(json!({ "hooks": [entry] })),
    }
}

/// Insert the shipped entries into a settings object, skipping whatever is already
/// declared (see `gap`). What a user who wired the hooks by hand has, for the tests.
#[cfg(test)]
pub fn merge_settings(mut settings: Value, wanted: &[&str]) -> Value {
    if !settings.is_object() {
        settings = json!({});
    }
    for (file, event, matcher, _) in SHIPPED {
        if !wanted.contains(&file) {
            continue;
        }
        let Some(needed) = gap(&settings, file, matcher) else { continue };
        add_group(&mut settings, file, event, needed.as_deref());
    }
    settings
}

/// The `hooks` object for the per-launch settings file: every shipped hook the user has
/// not wired in `user_settings` (their global settings.json), grouped the way
/// `merge_settings` would wire them. `None` when nothing is left to inject — the user
/// wired them all, so injecting again would run each hook twice per event.
pub fn launch_hooks(user_settings: &Value) -> Option<Value> {
    let mut out = json!({});
    for (file, event, matcher, _) in SHIPPED {
        // The gap is measured against the USER's file, then declared in ours — so a
        // Bash-only pr_attach in theirs gets exactly the MCP-only group here, not a second
        // Bash one that would attach every gh PR twice.
        if let Some(needed) = gap(user_settings, file, matcher) {
            add_group(&mut out, file, event, needed.as_deref());
        }
    }
    out.get("hooks").cloned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn launch_hooks_inject_only_what_the_user_has_not_wired() {
        // pr_attach wired by hand, with a tuned command line: recognised by file name.
        let user = json!({ "hooks": { "PostToolUse": [ { "matcher": "Bash", "hooks": [
            { "type": "command", "command": "python3 ~/.claude/hooks/pr_attach.py || true" } ] } ] } });
        let hooks = launch_hooks(&user).expect("hooks remain");
        let text = hooks.to_string();
        // Their Bash-only pr_attach covers gh; ours adds the MCP tool and nothing else.
        let post = hooks["PostToolUse"].as_array().unwrap();
        assert_eq!(post.len(), 2, "pr_attach's MCP group and the notes guard");
        let pr = post.iter().find(|g| g.to_string().contains("pr_attach.py")).unwrap();
        assert_eq!(pr["matcher"], PR_ATTACH_MCP_ONLY, "MCP-only, never a second Bash group");
        let guard = post.iter().find(|g| g.to_string().contains("notes_steps_guard.py")).unwrap();
        assert_eq!(guard["matcher"], "Edit|Write|MultiEdit");
        for file in ["ao_skill_guard.py", "ao_autosave.py", "ao_precompact.py", "ao_session_start.py", "learn_nudge.py"] {
            assert!(text.contains(file), "{file} must ride in the launch settings");
        }
        assert!(hooks.get("Stop").is_some() && hooks.get("PreCompact").is_some() && hooks.get("SessionStart").is_some());
        // Every shipped hook wired → nothing to inject, not an empty object.
        let all: Vec<&str> = SHIPPED.iter().map(|(f, _, _, _)| *f).collect();
        let wired = merge_settings(json!({}), &all);
        assert!(launch_hooks(&wired).is_none());
        // No settings at all → all five.
        let none = launch_hooks(&json!({})).unwrap();
        let events: std::collections::BTreeSet<&str> = SHIPPED.iter().map(|(_, e, _, _)| *e).collect();
        assert_eq!(none.as_object().unwrap().len(), events.len(), "one group per distinct event");
        assert_eq!(events.len(), 6, "PreToolUse, Stop, PreCompact, SessionStart, PostToolUse, UserPromptSubmit");
    }

    // The shape every install before 0.15 wrote, and hers: pr_attach under a plain Bash
    // group next to other Bash hooks. Step 4 must report it as not fully enabled, and the
    // write must add an MCP-only group — never widen their group's matcher, which would
    // hand their other hooks a tool they never asked to see.
    #[test]
    fn a_bash_only_pr_attach_gets_an_mcp_only_group_and_nothing_else_moves() {
        let theirs = json!({ "hooks": { "PostToolUse": [ { "matcher": "Bash", "hooks": [
            { "type": "command", "command": "IN=$(cat); printf '%s' \"$IN\" | python3 \"$HOME/.claude/hooks/pr_description_check.py\"" },
            { "type": "command", "command": "IN=$(cat); printf '%s' \"$IN\" | python3 \"$HOME/.claude/hooks/pr_attach.py\" 2>/dev/null; true" } ] } ] } });
        assert!(is_wired(&theirs, PR_ATTACH));
        assert!(!pr_attach_sees_mcp(&theirs));
        assert_eq!(gap(&theirs, PR_ATTACH, Some("Bash|mcp__.*__create_pull_request")), Some(Some(PR_ATTACH_MCP_ONLY.to_string())));
        let out = merge_settings(theirs.clone(), &[PR_ATTACH]);
        let groups = out["hooks"]["PostToolUse"].as_array().unwrap();
        assert_eq!(groups.len(), 2);
        assert_eq!(groups[0], theirs["hooks"]["PostToolUse"][0], "their Bash group is byte-identical");
        assert_eq!(groups[1]["matcher"], PR_ATTACH_MCP_ONLY);
        assert!(groups[1]["hooks"][0]["command"].as_str().unwrap().contains("pr_attach.py"));
        // Now fully declared: a second merge changes nothing, and nothing is left to inject.
        assert_eq!(merge_settings(out.clone(), &[PR_ATTACH]), out);
        assert!(gap(&out, PR_ATTACH, None).is_none());
    }

    #[test]
    fn merge_adds_both_entries_in_the_shape_claude_code_expects() {
        let out = merge_settings(json!({}), &["pr_attach.py", "learn_nudge.py"]);
        let post = &out["hooks"]["PostToolUse"];
        assert_eq!(post[0]["matcher"], "Bash|mcp__.*__create_pull_request", "PostToolUse is matcher-scoped: gh in Bash, or the MCP create tool");
        assert!(post[0]["hooks"][0]["command"]
            .as_str()
            .unwrap()
            .contains("pr_attach.py"));
        let ups = &out["hooks"]["UserPromptSubmit"];
        assert!(ups[0]["hooks"][0]["command"]
            .as_str()
            .unwrap()
            .contains("learn_nudge.py"));
        assert_eq!(ups[0].get("matcher"), None, "UserPromptSubmit takes no matcher");
    }

    // Running it twice must not stack a second copy — the user would get two attachments
    // per PR and no way to tell which line to delete.
    #[test]
    fn merging_twice_changes_nothing_the_second_time() {
        let once = merge_settings(json!({}), &["pr_attach.py", "learn_nudge.py"]);
        let twice = merge_settings(once.clone(), &["pr_attach.py", "learn_nudge.py"]);
        assert_eq!(once, twice);
    }

    // The whole point of the matcher branch: someone already has a group for the SAME
    // matcher, and ours joins it instead of creating a rival group Claude Code would run
    // as a second matcher. A group for a different matcher ("Bash" alone, say) is left
    // alone: it is not a rival, it is a different rule, and ours must not be squeezed
    // into a scope that would never see the MCP tool.
    #[test]
    fn an_existing_group_for_the_same_matcher_is_joined_not_duplicated() {
        let existing = json!({
            "hooks": { "PostToolUse": [
                { "matcher": "Bash", "hooks": [ { "type": "command", "command": "theirs.sh" } ] },
                { "matcher": "Bash|mcp__.*__create_pull_request", "hooks": [ { "type": "command", "command": "mine.sh" } ] }
            ] }
        });
        let out = merge_settings(existing, &["pr_attach.py"]);
        let groups = out["hooks"]["PostToolUse"].as_array().unwrap();
        assert_eq!(groups.len(), 2, "no third group");
        assert_eq!(groups[0]["hooks"].as_array().unwrap().len(), 1, "the plain Bash group is untouched");
        let inner = groups[1]["hooks"].as_array().unwrap();
        assert_eq!(inner.len(), 2, "their hook kept, ours appended to the same-matcher group");
        assert_eq!(inner[0]["command"], "mine.sh");
    }

    // A hand-tuned command line still counts as wired: match on the file, not the string.
    #[test]
    fn a_customised_command_is_recognised_and_not_duplicated() {
        let custom = json!({
            "hooks": { "UserPromptSubmit": [
                { "hooks": [ { "type": "command", "command": "uv run ~/.claude/hooks/learn_nudge.py" } ] }
            ] }
        });
        let out = merge_settings(custom.clone(), &["learn_nudge.py"]);
        assert_eq!(out, custom);
    }

    // Everything else in the file must survive untouched — this is the user's own config.
    #[test]
    fn unrelated_settings_are_preserved() {
        let mine = json!({
            "statusLine": { "type": "command", "command": "my-statusline" },
            "permissions": { "deny": ["Read(**/.env)"] },
            "hooks": { "Stop": [ { "hooks": [ { "type": "command", "command": "say done" } ] } ] }
        });
        let out = merge_settings(mine.clone(), &["pr_attach.py"]);
        assert_eq!(out["statusLine"], mine["statusLine"]);
        assert_eq!(out["permissions"], mine["permissions"]);
        assert_eq!(out["hooks"]["Stop"], mine["hooks"]["Stop"]);
    }

    // A settings.json that is not an object (empty file, a stray array) must not panic.
    #[test]
    fn a_malformed_settings_object_is_replaced_rather_than_panicking() {
        let out = merge_settings(json!([1, 2, 3]), &["pr_attach.py"]);
        assert!(out["hooks"]["PostToolUse"].is_array());
    }

    #[test]
    fn the_autosave_description_names_the_real_context_tiers() {
        let (_, _, _, describes) =
            SHIPPED.iter().find(|(f, ..)| *f == "ao_autosave.py").expect("autosave is shipped");
        assert!(describes.contains("75%") && describes.contains("90%"), "{describes}");
        assert!(!describes.contains("60%") && !describes.contains("80%"), "{describes}");
    }

    // A Stop hook's advice reaches the user only; the relay is what puts it in front of
    // the model, so it ships, and is wired, with the Stop hook.
    #[test]
    fn the_checkpoint_relay_ships_on_user_prompt_submit() {
        let relay = SHIPPED.iter().find(|(f, ..)| *f == "ao_checkpoint_relay.py").expect("relay is shipped");
        assert_eq!(relay.1, "UserPromptSubmit");
        assert!(crate::plugin::hook_file("ao_checkpoint_relay.py").is_some(), "the script is bundled");
    }

    #[test]
    fn every_shipped_hook_is_actually_embedded_in_this_build() {
        for (file, _, _, _) in SHIPPED {
            assert!(crate::plugin::hook_file(file).is_some(), "{file} not embedded");
        }
    }
}
