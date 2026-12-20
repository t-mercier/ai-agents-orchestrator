---
name: close-session
description: >-
  Wrap up the active session: resolve its registered notes.md, summarise what
  this session did (Decisions, Files touched, Open questions, Next steps), update
  those sections, and append a Session history entry. If knowledge notes are enabled in
  config, distils a short atomic note to the matching vault.
  Trigger ONLY on an explicit request to END the session: "/ao:close-session",
  "wrap up", "ferme la session". Never on an intent to merely persist notes —
  "save session notes" belongs to /ao:save-session, and closing a session the user
  did not ask to close takes it out of their Running list.
allowed-tools: Bash Read Edit Write
argument-hint: ""
---

# /ao:close-session — wrap up the active session

Summarises the current session into its `notes.md` and stamps the Session history.
Nothing is deleted; the session can be resumed later.

## Step 0 — Mode check

If plan mode is active (a `Plan mode is active` system reminder is present): stop and print:

> ⚠️ Plan mode is active — this skill writes files and will be blocked.
> Switch to auto mode, then re-run `/ao:close-session`.

## Step 1 — Resolve the current session ID

```bash
SESSION_ID=$(python3 -c "
import json, os, glob, subprocess

def ancestors(pid):
    result = set()
    while pid > 1:
        try:
            out = subprocess.run(['ps', '-p', str(pid), '-o', 'ppid='],
                                 capture_output=True, text=True).stdout.strip()
            pid = int(out)
            result.add(pid)
        except: break
    return result

mine = ancestors(os.getpid())
for f in sorted(glob.glob(os.path.expanduser('~/.claude/sessions/*.json')), key=os.path.getmtime, reverse=True):
    try:
        pid = int(os.path.basename(f).replace('.json', ''))
        if pid in mine:
            d = json.load(open(f))
            sid = d.get('sessionId', '')
            if sid:
                print(sid); break
    except Exception:
        pass
")
```

## Step 2 — Find the registered notes.md

```bash
NOTES_PATH=$(python3 - "$SESSION_ID" <<'PY'
import json, os, sys
sid = sys.argv[1]
p = os.path.expanduser('~/.claude/active-sessions.json')
try: d = json.load(open(p))
except Exception: d = {}
print((d.get(sid) or {}).get('notes_path', ''))
PY
)

# Relink fallback: a RESUMED session's id is often absent from active-sessions.json (it
# was closed/archived → de-registered), but its managed notes.md still records the id as a
# `session=<id>` history line. Find that notes.md so the close lands in the RIGHT place
# instead of nowhere. Searches every (space, category) folder via aoconfig.
if [ -z "$NOTES_PATH" ] && [ -n "$SESSION_ID" ]; then
  while IFS= read -r base; do
    [ -z "$base" ] && continue
    hit=$(grep -rl "session=$SESSION_ID" "$base"/*/notes.md 2>/dev/null | head -1)
    [ -n "$hit" ] && { NOTES_PATH="$hit"; break; }
  done < <(python3 ${CLAUDE_PLUGIN_ROOT}/skills/lib/aoconfig.py bases 2>/dev/null)
fi
```

If `$NOTES_PATH` is empty: stop and tell the user there's no active session registered
for this conversation — run `/ao:start-session` (new) or `/ao:restart-session <slug>` (resume) first.

## Step 3 — Read the notes + frontmatter

Read `$NOTES_PATH`. Note `category`, `ticket`, `name`, `branch` from the frontmatter.

## Step 4 — Build the summary (from THIS conversation)

From the work done in this session, gather:
- **Decisions made** — date-prefixed (`YYYY-MM-DD:`) one-liners (architecture/approach choices).
- **Files touched** — paths + a one-line note (pull from Edit/Write calls).
- **Open questions** — tick off any now-resolved `[ ]`; append genuinely new ones.
- **Next steps** — a QUEUE of what to do next, never a log of what was done. Rewrite it in full each time:
  - **At most 7 items, all open (`- [ ]`), one line each, ≤100 characters, imperative.** If an item needs a paragraph to justify it, it is an **Open question**, not a step.
  - **A finished item is DELETED, not ticked.** Its record already exists twice — in *Decisions made* (dated, with the reason) and in *Session history*. The third copy, undated and unreadable, is what turned one session's list into 99 lines (270 in another).
  - **The first line is the top priority and nothing else** — no preamble, no parenthesised status line. The dashboard reads that first line as the card's "where was I" cue and truncates it at 64 characters, so anything else there is what the session looks like from the outside.
  - **Mark with `👤` a step that needs an action from the person** — a decision, a capture on a device, a message to send, a credential to rotate: `- [ ] 👤 Take the capture on the test phone for FEAT-1842`. Leave it off what the agent can do itself.
- **One-line summary** — a concrete result in past tense, 10–15 words (not "worked on X").

Skip noise (don't list every read/grep). **Re-validate Goal** if it's drifted (rewrite in one line if needed).

## Step 5 — Frontmatter refresh (auto-attach PR / ticket)

A session can reference SEVERAL PRs and tickets — one task split across two PRs, or an
sub-task this session filed. The frontmatter holds them as a primary value plus a list of
extras, and this step **APPENDS** to that list; it never replaces what's already there:

```yaml
pr_link: https://github.com/o/r/pull/12    # primary — shown on the card
pr_links:                                  # extras, in order (omit the key when there are none)
  - https://github.com/o/r/pull/15
ticket: FEAT-1842
tickets:
  - FEAT-1877
```

Collect every PR URL this session is about:
- Deterministic source: `gh pr view --json url -q .url` on the current branch (session's repo). A valid GitHub PR URL (`https://github.com/owner/repo/pull/N`) → use it.
- Also the PRs Claude created/manipulated in THIS conversation (scan it for GitHub PR URLs) — that's how the session's *other* PR is found, since `gh` only ever reports the current branch's.

**Only the user's PRs.** A candidate is attached only when the user opened it or reviewed
it — sharing a ticket or being mentioned is not enough, and a colleague's backport on the
same ticket is exactly what used to land in the user's session. Pass every candidate not
already listed through one call; it prints those to keep:

```bash
python3 ${CLAUDE_PLUGIN_ROOT}/skills/lib/pr_mine.py keep <url> <url> ...
```

"The user" is every account `gh` is logged in with. A PR no account can read is dropped.

Then, with the Edit tool: add any URL **kept by that filter** and **not already** in
`pr_link:` / `pr_links:`, keeping
the existing primary as the primary (a session's first PR stays its headline). Write extras
as `pr_links:` list items. NEVER remove a link and NEVER overwrite a value with empty — the
dashboard's PR editor is where links get pruned, deliberately.

Tickets are stricter than PRs. A session carries the ticket it is dedicated to (`ticket:`) and the tickets this session created in the tracker — a NEW issue filed in THIS conversation. Creating a link, a comment or a transition creates no ticket: `create_issue_link` between two existing issues is exactly the call that makes a related ticket look like this session's. Never add a ticket that was only read, linked, mentioned or found: the issues Jira links to this one, a parent, a duplicate, a ticket named in a note are not this session's, and attaching them makes the card say the session is about work it is not about. **And only the user's own.** An extra ticket is attached only when the tracker says the user
is its **assignee**. Filing a ticket makes the user its reporter, not its owner: one filed for
a colleague, or left unassigned, is not this session's work, and listing it makes the card
look like the user owns it. Check every candidate in ONE query, `key in (A-1, A-2) AND
assignee = currentUser()`, and add only the keys it returns. No tracker reachable: add none,
and say so in the confirmation. The primary `ticket:` is never checked, because the session
is about that ticket whoever owns it (a review of a colleague's work, say).

For tickets this session created and the tracker assigns to the user, matching `^[A-Za-z][A-Za-z0-9]*-[0-9]+$`:
1. Uppercase them.
2. Add any that aren't already in `ticket:` / `tickets:` (primary first, extras as list items).
3. If `ticket:` was empty and you just filled it, patch `active-sessions.json` by reading the current entry for `SESSION_ID` and MERGING: set only `ticket`, preserve `notes_path`, `category`, `name`, `started_at` (do NOT replace the whole entry). The registry mirrors the PRIMARY ticket only — extras live in notes.md alone.

4. **Record each ticket's status**, when this session actually saw it — a tracker
   lookup, a status you were told, a transition you performed. Never invent one, and
   never keep an older entry you now know is wrong: an out-of-date status shown as
   current is worse than none.

```yaml
ticket_states:                             # one entry per ticket, the tracker's own words
  - GOSDK-201341: In Review
  - GOSDK-221110: Triaged
```

   The dashboard shows that word as-is and only derives its COLOUR (in flight /
   finished / abandoned / not started), so a project-specific status stays readable.

The dashboard's ticket / PR icons fill automatically once the frontmatter is right; with
several links they show a count badge and open a picker.

## Step 5b — Update notes.md sections

Use the Edit tool to: append new bullets to **Decisions made** and **Files touched**;
update **Open questions** (tick resolved, add new); replace **Next steps** with the
updated list.

## Step 6 — Append a Session history entry (ALWAYS — this is the close marker)

```bash
NOW=$(date +"%Y-%m-%d %H:%M")
```

**Always** append a closing entry under `## Session history` (Edit tool) — this line is what marks the session **Closed**; without a fresh one, a resumed session lingers as *stale*. Do not skip it as a "no-op" even when nothing new happened.

```
- <NOW> | session=<SESSION_ID> | <one-line summary>
```

- **No new work since the last close?** Still append a brief line, e.g. `- <NOW> | session=<SESSION_ID> | reclosed — no new work since the last close`.
- **Only skip** if the latest existing entry is already a close dated **today** (avoids a same-day duplicate). An older close (a previous day) does not count — append a fresh one.

## Step 7 — Optional: distil to the knowledge notes (gated)

Only if a vault is configured for this category's scope:

```bash
# The space the notes live under: a category name can exist in several spaces.
ROOT=$(python3 ${CLAUDE_PLUGIN_ROOT}/skills/lib/aoconfig.py rootof "$NOTES_PATH")
VAULT=$(python3 ${CLAUDE_PLUGIN_ROOT}/skills/lib/aoconfig.py vault "<CATEGORY>" ${ROOT:+"$ROOT"})
```

`$VAULT` empty → skip silently.

Otherwise **follow `/ao:learn` (its Steps 3–5)** for each decision worth keeping, one note per
decision, with `origin: close-session` and `session: <CATEGORY>/<slug>`. Do not write a
per-session file: a dump of one session is a fifth copy of `notes.md`, it carries no id, no
frontmatter and no index row, so the search cannot rank it and nothing links to it. `/ao:learn`
is the single writer that knows the vault's schema — going through it is what keeps the
notes one coherent, searchable set, and it extends an existing note instead of adding a
near-duplicate.

Promote only what a *future, different* session would be glad to find, and mark each
promoted bullet in `notes.md` (a trailing `↑`) so the next close does not promote it
again.

## Step 7b — Optional: propose a skill from what this session taught (gated)

The procedural twin of the knowledge distil above: that one promotes *facts*, this one
promotes *how we got there*. Gated, so it is off unless explicitly enabled:

```bash
PROPOSE=$(python3 ${CLAUDE_PLUGIN_ROOT}/skills/lib/aoconfig.py flag skillProposals)
```

**`$PROPOSE` empty** → skip **silently**. Do not mention it in the confirmation.

**`$PROPOSE` = `on`** → follow the `/ao:skill-propose` skill against this session (its Steps
1–4). Do not restate its criteria here — that skill owns them. Two properties matter:

- It is **silent unless one of its four criteria actually fired**, so an ordinary session
  produces nothing. No proposal is the normal outcome.
- It **never changes a skill without the user having seen the exact wording**. This runs
  headless with no one to answer, so here it always stages under
  `~/.claude/skills-pending/` for `/ao:skills-review`.

Mention a staged proposal in the confirmation (one line, with which criterion fired);
say nothing when there is none.

## Step 8 — Confirm

Print a short confirmation: frontmatter refresh result (PR link / ticket updated, or already set), which sections were updated, the Session history line
added, and (if applicable) the vault note written. Remind the user they can resume
later with `/ao:restart-session <slug>` or start fresh.

End with one line: "This session is closed. AI Agents Orchestrator ends this terminal in a
few seconds; the session moves to Closed." The app ends a session's process once its notes
carry a close written after the process started and the session is idle — that is what
makes a close run from inside the session an actual close. Write nothing after this line.
