#!/usr/bin/env python3
"""PreToolUse hook: the app's skills are the app's. A write to one is refused.

The skills AI Agents Orchestrator ships write the notes.md the dashboard reads. Edit one to
save somewhere else and the dashboard stops seeing the session, the auto-save hook asks for
checkpoints that land nowhere, the PR never attaches, all without a word. And the app
extracts its own version again at the next launch anyway. So they are not customisable, by
decision: want different behaviour, make a skill of your own (copy the app's under another
name and change that).

They live in the app's Claude Code plugin, `~/.config/ai-agents-orchestrator/plugin/`.
This hook denies an Edit / Write / MultiEdit / NotebookEdit aimed anywhere in that folder,
with the reason and the alternative. A user's own skills, under `~/.claude/skills`, are
never in scope.

Bash writes (`sed -i`, `>`) are not inspected here: the files are also read-only on disk.
Silent and exit 0 on every other path.
"""

import json
import os
import sys

PLUGIN_DIR = "~/.config/ai-agents-orchestrator/plugin"
NAMESPACE = "ao"
TOOLS = ("Edit", "Write", "MultiEdit", "NotebookEdit")


def target_path(payload):
    """The file a write tool is about to touch, or None for tools that write nothing."""
    if (payload.get("tool_name") or "") not in TOOLS:
        return None
    inp = payload.get("tool_input") or {}
    return inp.get("file_path") or inp.get("notebook_path") or None


def owned_part(path, plugin_dir):
    """What of the plugin `path` falls under: the skill's name for `skills/<name>/…`, the
    path inside the plugin otherwise, or None when `path` is outside it."""
    if not path:
        return None
    real = os.path.realpath(os.path.expanduser(path))
    root = os.path.realpath(os.path.expanduser(plugin_dir))
    if real != root and not real.startswith(root + os.sep):
        return None
    parts = real[len(root) + 1:].split(os.sep) if real != root else []
    if len(parts) >= 2 and parts[0] == "skills" and parts[1] != "lib":
        return parts[1]
    return "/".join(parts) or "."


def reason_for(part, is_skill):
    if not is_skill:
        return ("{} is part of AI Agents Orchestrator's plugin ({}): the app rewrites it at every "
                "launch. Nothing here is meant to be edited.".format(part, PLUGIN_DIR))
    return ("/{ns}:{0} is one of AI Agents Orchestrator's own skills: the dashboard depends on what "
            "it writes, and the app restores it at every launch. Do not edit it. If different "
            "behaviour is wanted, create a NEW skill of your own (e.g. copy {dir}/skills/{0}/ to "
            "~/.claude/skills/{0}-mine/, rename `name:` in its frontmatter, and change that one)."
            .format(part, ns=NAMESPACE, dir=PLUGIN_DIR))


def decide(payload, plugin_dir):
    """Pure: the denial reason, or None to let the call through."""
    path = target_path(payload)
    part = owned_part(path, plugin_dir)
    if part is None:
        return None
    real = os.path.realpath(os.path.expanduser(path))
    skills = os.path.join(os.path.realpath(os.path.expanduser(plugin_dir)), "skills", part)
    return reason_for(part, real.startswith(skills + os.sep) or real == skills)


def main():
    try:
        payload = json.loads(sys.stdin.read())
    except Exception:
        return
    try:
        reason = decide(payload, PLUGIN_DIR)
    except Exception:
        return
    if reason:
        print(json.dumps({
            "hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "permissionDecision": "deny",
                "permissionDecisionReason": reason,
            }
        }))


if __name__ == "__main__":
    main()
