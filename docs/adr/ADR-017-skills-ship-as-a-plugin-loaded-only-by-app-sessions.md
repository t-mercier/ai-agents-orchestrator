# ADR-017 — The skills ship as a plugin that only the app's sessions load

**Status:** Accepted, 2026-12-20. Supersedes [ADR-016](./ADR-016-skills-reach-claude-skills-by-launch-sync-install-sh-is-the-fallback.md).

## Context

Up to 0.29 the app copied its 15 skills into `~/.claude/skills/` at every launch. That
folder belongs to the user, and two things went wrong there:

- A skill of the user's with the same name as one of the app's (`learn`, say) was replaced
  at the next launch, with no archive.
- Every Claude Code session on the machine saw the app's commands, including sessions for
  other work. A tester refused to install the app for that reason: "I don't want the app to
  install skills in my home dir and override my skills."

The app's commands only make sense inside a session the app launched: they write the
`notes.md` the dashboard reads. Nothing is lost by hiding them from other sessions.

## Decision

The binary embeds `skills/` and `hooks/` and extracts them, once per version, to
`~/.config/ai-agents-orchestrator/plugin/` as a Claude Code plugin named `ao`. Every
`claude` command line the app builds carries `--plugin-dir <that folder>`. Claude Code then
offers the commands as `/ao:<name>`, in those sessions only. Nothing is written under
`~/.claude/skills`.

The hooks keep their per-launch `--settings` file; it now points at the plugin's copies.

Measured on Claude Code 2.1.353 before choosing this:

- `--plugin-dir` loads the plugin's skills and hooks and writes nothing to `~/.claude`.
- `--resume` of a session started without the plugin finds the commands once relaunched
  with it.
- `--restricted` (Brutus) accepts `--plugin-dir`.
- `${CLAUDE_PLUGIN_ROOT}` in a SKILL.md is substituted before the model reads it, but the
  environment variable is empty in the session's Bash. So a skill names its helpers through
  the substituted text, never through `$CLAUDE_PLUGIN_ROOT` in a command.

## Migration from 0.29

At the first launch of this version, the app cleans what it installed before:

| Found in `~/.claude` | What happens |
|---|---|
| A skill identical to its `.ao-base` snapshot | Removed |
| A skill that differs from its snapshot | Moved to `~/.claude/skills/.ao-archive/<date>/<name>` |
| A folder with no snapshot | Left alone: it may be the user's |
| `skills/lib/` | Left alone: a skill copied from one of the app's may still call it |
| A hook script that `settings.json` does not reference | Removed |
| A hook script that `settings.json` references | Refreshed to this build |

The app never edits `~/.claude/settings.json`. A launch notice lists what moved.

## Consequences

- The commands are `/ao:start-session`, `/ao:close-session` and so on. A habit or a
  CLAUDE.md that names `/start-session` needs the prefix.
- The commands do not exist in a session started from a plain terminal. The app's sessions
  are the only place they write correct notes, so this is intended.
- `scripts/install.sh`, the Settings install button, the launch sync, the "checkout is
  ahead" notice and the hook wiring of first-run setup are gone.
- The plugin path is stable across versions: Codex and Copilot sessions, which do not load
  Claude plugins, run `<plugin>/skills/lib/ao_ask.py` by path.
- The plugin's files are read-only, and the `ao_skill_guard` hook refuses an agent's edit
  to the plugin folder. A user who wants different behaviour copies a skill to
  `~/.claude/skills/<name>-mine/`.
