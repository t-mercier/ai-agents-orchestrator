#!/usr/bin/env python3
"""Consult another model from a live session, read-only.

The app writes a session's invited models ("invitees") into its notes.md frontmatter as
`advisors: [...]`. The session's agent (Claude Code, Codex or Copilot) runs this command
to ask one of them a question: the invitee reads the session's conversation, its folder and
the code, and answers; it never writes. Each consultation is a job of its own, so it
outlives the command that started it (see `_run`).

    ao_ask.py guide  --session <notes.md>
    ao_ask.py ask    --session <notes.md> <invitee> <question…|->  [--follow SECONDS]
    ao_ask.py wait   --session <notes.md> <job id>                  [--follow SECONDS]
    ao_ask.py status --session <notes.md>
    ao_ask.py stop   --session <notes.md> <job id>
"""
import json
import os
import re
import shlex

CLIS = ("claude", "codex", "copilot")
# A leading letter or digit, so a value can never be read as another option.
MODEL_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/\[\]-]{0,63}$")
ID_RE = re.compile(r"^[a-z][a-z0-9-]{0,31}$")
HERE = os.path.dirname(os.path.abspath(__file__))
CODEX_OFF = ("apps", "browser_use", "computer_use", "image_generation", "multi_agent", "plugins",
             "remote_plugin", "goals", "memories", "hooks")


def _frontmatter(text):
    if not text.startswith("---\n"):
        return ""
    end = text.find("\n---", 4)
    return text[4:end] if end != -1 else ""


def read_invitees(notes_text):
    """The `advisors:` list of a notes.md, keeping only well-formed entries."""
    for line in _frontmatter(notes_text).splitlines():
        key, sep, value = line.partition(":")
        if sep and key.strip() == "advisors":
            try:
                raw = json.loads(value.strip())
            except ValueError:
                return []
            return [i for i in raw if isinstance(raw, list) and _valid(i)] if isinstance(raw, list) else []
    return []


def _valid(inv):
    return (
        isinstance(inv, dict)
        and isinstance(inv.get("id"), str) and ID_RE.match(inv["id"]) is not None
        and inv.get("cli") in CLIS
        and isinstance(inv.get("model", ""), str)
        and (inv.get("model", "") == "" or MODEL_RE.match(inv["model"]) is not None)
        and isinstance(inv.get("label"), str) and inv["label"].strip() != ""
    )


def session_paths(notes_path):
    folder = os.path.dirname(os.path.abspath(notes_path))
    ao = os.path.join(folder, ".ao")
    return {
        "notes": os.path.abspath(notes_path),
        "folder": folder,
        "ao": ao,
        "asks": os.path.join(ao, "asks"),
        "thread": os.path.join(folder, "other-models.md"),
        "conversation": os.path.join(ao, "conversation.md"),
    }


def codex_readable(session_folder, repo_dir=None):
    """Codex's permission profile: what its shell may read. Its `read-only` sandbox forbids
    writes and network but reads the whole disk (probed on 2026-09-30: an invitee printed a
    file outside its folder with `head`), so the profile names what it may read instead: the
    system (`:minimal`, without /tmp), the session's folder and the code. Writes and network
    stay denied (probed: `head`, `ls ~` and `curl` refused)."""
    roots = []
    # The sandbox checks the real path, so a folder reached through a symlink (/var → /private/var)
    # is listed as both.
    for r in [session_folder, repo_dir]:
        for x in ([r, os.path.realpath(r)] if r else []):
            if x not in roots:
                roots.append(x)
    # TOML basic strings take JSON's escapes, so json.dumps quotes any path safely.
    # `:minimal` includes /tmp, where other tools' files sit; the folders listed after it win.
    entries = ", ".join(['":minimal"="read"', '":slash_tmp"="none"'] + [f"{json.dumps(r)}=\"read\"" for r in roots])
    return f"permissions.ao_invitee.filesystem={{{entries}}}"


def argv_for(inv, prompt, session_folder, last_path, repo_dir=None):
    """The invitee's command line, read-only, with no network tool and no MCP server."""
    model = inv.get("model", "") or ""
    if model and not MODEL_RE.match(model):
        raise ValueError(f"not a model name: {model!r}")
    m = [f"--model={model}"] if model else []
    cli = inv.get("cli")
    if cli == "claude":
        # The prompt first: --add-dir takes several directories and swallows what follows.
        return ["claude", "-p", prompt, "--permission-mode", "plan", "--restricted", "--strict-mcp-config",
                "--tools", "Read,Grep,Glob", "--no-session-persistence", *m, "--add-dir", session_folder]
    if cli == "codex":
        # Without the user's config.toml: none of their MCP servers, and no web search. The
        # features below are the account's apps (Gmail, Drive, GitHub…) and the tools that act
        # outside the read-only sandbox; --ephemeral writes no rollout. Probed 2026-09-30:
        # what is left is the sandboxed shell and patch tool, which cannot write or reach out.
        off = [x for f in CODEX_OFF for x in ("--disable", f)]
        return ["codex", "exec", "--skip-git-repo-check", "--ignore-user-config", "--ephemeral",
                "-c", 'default_permissions="ao_invitee"', "-c", codex_readable(session_folder, repo_dir),
                "-c", 'web_search="disabled"', *off, *m, "-o", last_path, prompt]
    if cli == "copilot":
        # --available-tools hides every other tool, the user's MCP servers' included (probed:
        # the invitee then lists view, grep and glob). Last, since it takes several values.
        return ["copilot", "-p", prompt, "--allow-all-tools", "--deny-tool", "write", "--deny-tool", "shell",
                "--deny-tool", "url", "--disable-builtin-mcps", "--silent", *m, "--add-dir", session_folder,
                "--available-tools", "view", "grep", "glob"]
    raise ValueError(f"not a known CLI: {cli!r}")


def shell_argv(argv, shell):
    """Run `argv` through the user's login shell, so a Finder-launched app finds the CLI on
    the PATH the user's profile sets, while every argument stays one argument."""
    return [shell, "-ilc", 'exec "$0" "$@"', *argv]


def user_shell():
    """$SHELL, else the first of zsh, bash and sh this machine has (as src/shell.rs)."""
    s = os.environ.get("SHELL", "")
    if s:
        return s
    for c in ("/bin/zsh", "/bin/bash", "/bin/sh"):
        if os.path.exists(c):
            return c
    return "/bin/sh"


def invitee_prompt(question, paths, repo_dir, conversation=None):
    conversation = conversation or paths["conversation"]
    return (
        "You are advising another AI agent that is working in a session with a person. "
        "You only read: you must not change any file, and you do not run commands that change anything.\n\n"
        "Context you can read:\n"
        f"- The session's conversation, newest first: {conversation} (more parts next to it, if any)\n"
        f"- The session's folder, with its notes and documents: {paths['folder']}\n"
        f"- Earlier consultations of other models: {paths['thread']}\n"
        f"- The code: {repo_dir}\n\n"
        "Answer the question below as a second opinion: be specific, name files and lines, and say "
        "what you are unsure of. Read the conversation file named above. Do not open an older "
        "part beside it unless the question is about something that file does not contain.\n\n"
        f"Question:\n{question}\n"
    )


def _quote_block(text):
    lines = (text or "").rstrip("\n").split("\n")
    return "\n".join(f"> {l}" if l else ">" for l in lines)


def thread_entry(job, question, answer):
    """One consultation in other-models.md. Every line of the question and the answer is
    quoted, so an answer can never forge the marker line of another entry."""
    at = job.get("started_at", "")
    head = (f"<!-- ao-ask id={job['id']} invitee={job['invitee']} state={job['state']} "
            f"at={at} took={int(job.get('took', 0))} -->")
    return (f"{head}\n### {at[11:16]} · {job['label']}\n\n**Asked**\n\n{_quote_block(question)}\n\n"
            f"**Answer**\n\n{_quote_block(answer)}\n\n")


# ── The lead's conversation, exported for the invitees ──────────────────────────────────

# Hard ceiling on one message before the newer/older clip in write_export. The clip is
# what the invitee actually receives; this only stops a single blob dominating the file.
TEXT_CAP = 8000
TOOL_CAP = 200         # a tool use's input
# Defaults match src-tauri/src/config.rs `context_of`. Env wins, then config.json, then these.
_BUDGET_DEFAULTS = {
    "advisorExportBytes": 96_000,
    "advisorPartBytes": 32_000,
    "advisorTextCap": 1_200,
    "advisorRecentCap": 4_000,
    "advisorRecentMessages": 6,
}
_BUDGET_CLAMP = {
    "advisorExportBytes": (8_000, 400_000),
    "advisorPartBytes": (4_000, 100_000),
    "advisorTextCap": (200, 8_000),
    "advisorRecentCap": (400, 8_000),
    "advisorRecentMessages": (1, 40),
}
_BUDGET_ENV = {
    "advisorExportBytes": "AO_ASK_EXPORT_TOTAL",
    "advisorPartBytes": "AO_ASK_EXPORT_PART",
    "advisorTextCap": "AO_ASK_TEXT_CAP",
    "advisorRecentCap": "AO_ASK_RECENT_CAP",
    "advisorRecentMessages": "AO_ASK_RECENT",
}
# What Codex puts in a user turn that the person never typed.
CODEX_INJECTED = ("# AGENTS.md", "<environment_context>", "<user_instructions>")


def _jsonl(path):
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            for line in f:
                try:
                    yield json.loads(line)
                except ValueError:
                    continue
    except OSError:
        return


def _you(text):
    return f"**You:** {text.strip()[:TEXT_CAP]}"


def _agent(text):
    return f"**Agent:** {text.strip()[:TEXT_CAP]}"


def _tool(name, value):
    shown = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
    return f"→ {name}: {shown[:TOOL_CAP]}"


def lines_claude(path):
    out = []
    for d in _jsonl(path):
        role = d.get("type")
        content = (d.get("message") or {}).get("content")
        if role not in ("user", "assistant") or content is None:
            continue
        blocks = [{"type": "text", "text": content}] if isinstance(content, str) else content
        for b in blocks if isinstance(blocks, list) else []:
            if not isinstance(b, dict):
                continue
            if b.get("type") == "text" and (b.get("text") or "").strip():
                out.append(_you(b["text"]) if role == "user" else _agent(b["text"]))
            elif b.get("type") == "tool_use":
                out.append(_tool(b.get("name", "?"), b.get("input", {})))
    return out


def lines_codex(path):
    out = []
    for d in _jsonl(path):
        if d.get("type") != "response_item":
            continue
        p = d.get("payload") or {}
        kind = p.get("type")
        if kind == "message" and p.get("role") in ("user", "assistant"):
            for c in p.get("content") or []:
                text = (c or {}).get("text") or ""
                if not text.strip():
                    continue
                if p["role"] == "user":
                    if not text.lstrip().startswith(CODEX_INJECTED):
                        out.append(_you(text))
                else:
                    out.append(_agent(text))
        elif kind == "function_call":
            out.append(_tool(p.get("name", "?"), p.get("arguments", "")))
        elif kind == "custom_tool_call":
            out.append(_tool(p.get("name", "?"), p.get("input", "")))
    return out


def lines_copilot(path):
    out = []
    for d in _jsonl(path):
        t, data = d.get("type"), d.get("data") or {}
        if t == "user.message" and (data.get("content") or "").strip():
            out.append(_you(data["content"]))
        elif t == "assistant.message" and (data.get("content") or "").strip():
            out.append(_agent(data["content"]))
        elif t == "tool.execution_start":
            out.append(_tool(data.get("toolName", "?"), data.get("arguments", {})))
    return out


LINES = {"claude": lines_claude, "codex": lines_codex, "copilot": lines_copilot}


def find_transcript(agent, sid, home=None):
    import glob
    home = home or os.path.expanduser("~")
    if not sid or not re.match(r"^[A-Za-z0-9_-]+$", sid):
        return None
    if agent == "claude":
        hits = glob.glob(os.path.join(home, ".claude", "projects", "*", f"{sid}.jsonl"))
    elif agent == "codex":
        hits = glob.glob(os.path.join(home, ".codex", "sessions", "*", "*", "*", f"rollout-*-{sid}.jsonl"))
    elif agent == "copilot":
        p = os.path.join(home, ".copilot", "session-state", sid, "events.jsonl")
        hits = [p] if os.path.exists(p) else []
    else:
        hits = []
    return max(hits, key=os.path.getmtime) if hits else None


def _frontmatter_value(notes_text, key):
    for line in _frontmatter(notes_text).splitlines():
        k, sep, v = line.partition(":")
        if sep and k.strip() == key:
            return v.strip().strip("\"'")
    return ""


def lead_identity(env, notes_text, chain=None):
    """(agent, session id) of the session running this command. The process tree first (a
    CLI started from inside another inherits its variable); then each agent's variable, for a
    sandbox where `ps` is refused; then the notes."""
    import aosession
    chain = chain or aosession.ancestry
    try:
        agent, sid, _ = aosession.current(env, chain(), aosession.pidfile_session)
    except Exception:
        agent, sid = None, ""
    if agent and sid:
        return agent, sid
    for a in aosession.AGENTS:
        v = env.get(aosession.ENV_VAR[a], "")
        if v:
            return a, v
    return (_frontmatter_value(notes_text, "agent") or "claude"), _frontmatter_value(notes_text, "session_id")


def context_budget():
    """Byte caps for an invitee's conversation export. Env, then `context` in config.json
    (`AO_CONFIG` overrides that path), then the defaults. Clamped so a typo cannot ask an
    invitee to read the old 400 KB dump, or a one-line stub."""
    cfg = {}
    path = os.environ.get("AO_CONFIG") or os.path.expanduser("~/.config/ai-agents-orchestrator/config.json")
    try:
        with open(path, encoding="utf-8") as f:
            raw = json.load(f)
        block = raw.get("context") if isinstance(raw, dict) else None
        if isinstance(block, dict):
            cfg = block
    except (OSError, ValueError):
        cfg = {}
    out = {}
    for key, default in _BUDGET_DEFAULTS.items():
        env = os.environ.get(_BUDGET_ENV[key])
        if env not in (None, ""):
            try:
                n = int(str(env).strip())
            except (TypeError, ValueError):
                n = default
        else:
            raw = cfg.get(key, default)
            # Match Rust `as_u64`: a JSON integer only. Strings, floats and booleans
            # fall back to the default (env values are still parsed as integers).
            n = raw if isinstance(raw, int) and not isinstance(raw, bool) else default
        lo, hi = _BUDGET_CLAMP[key]
        out[key] = max(lo, min(hi, n))
    if out["advisorPartBytes"] > out["advisorExportBytes"]:
        out["advisorPartBytes"] = out["advisorExportBytes"]
    if out["advisorTextCap"] > out["advisorRecentCap"]:
        out["advisorTextCap"] = out["advisorRecentCap"]
    return out


def usage_bill(paths, prompt):
    """What this consultation put in front of the model, estimated at ~4 bytes per token.
    `export_bytes` is the ceiling (every part). `first_file_bytes` is the file the prompt
    tells the model to read; older parts are opened only on demand."""
    files = [p for p in paths if os.path.isfile(p)]
    export_bytes = sum(os.path.getsize(p) for p in files)
    prompt_bytes = len((prompt or "").encode("utf-8"))
    first = os.path.getsize(files[0]) if files else 0
    return {
        "export_bytes": export_bytes,
        "export_files": len(files),
        "first_file_bytes": first,
        "prompt_bytes": prompt_bytes,
        "tokens_est": (export_bytes + prompt_bytes) // 4,
        "tokens_est_likely": (first + prompt_bytes) // 4,
    }


def _speech(entry):
    """A person or agent message. Tool lines (`→ …`) are already short and do not count
    toward the recent window: a run of tool calls would otherwise push the latest
    instruction into the short cap."""
    return entry.startswith("**You:**") or entry.startswith("**Agent:**")


def _clip_text(entry, cap, keep_tail):
    if len(entry) <= cap:
        return entry
    # Agent messages put the conclusion at the end; keep the head (who spoke) and the tail.
    if keep_tail:
        ell = " … "
        budget = cap - len(ell)
        if budget >= 8:
            head = budget // 2
            return entry[:head].rstrip() + ell + entry[-(budget - head):].lstrip()
    return entry[:cap].rstrip() + " …"


def clip_entries(entries, recent=6, recent_cap=4000, older_cap=1200):
    """Newest `recent` speech messages keep `recent_cap` characters; older speech and every
    tool line keep `older_cap`. The newest `**You:**` line always gets `recent_cap`, even
    when later tool calls outnumber the window. Entries are oldest-first."""
    speech = [i for i, e in enumerate(entries) if _speech(e)]
    full = set(speech[-recent:])
    you = [i for i, e in enumerate(entries) if e.startswith("**You:**")]
    if you:
        full.add(you[-1])
    out = []
    for i, e in enumerate(entries):
        cap = recent_cap if i in full else older_cap
        out.append(_clip_text(e, cap, e.startswith("**Agent:**")))
    return out


def write_export(entries, ao_dir, part_bytes=None, total_bytes=None):
    """The conversation, newest first, in files of at most `part_bytes` (an invitee's file
    tool reads a bounded amount at once), `total_bytes` in all. Returns the paths written.
    Defaults come from context_budget (96 KB total, 32 KB per file) so a consultation does
    not hand the model the whole transcript."""
    budget = context_budget()
    if part_bytes is None:
        part_bytes = budget["advisorPartBytes"]
    if total_bytes is None:
        total_bytes = budget["advisorExportBytes"]
    entries = clip_entries(entries, budget["advisorRecentMessages"], budget["advisorRecentCap"], budget["advisorTextCap"])
    os.makedirs(ao_dir, exist_ok=True)
    for old in os.listdir(ao_dir):
        if re.match(r"^conversation(-\d+)?\.md$", old):
            try:
                os.remove(os.path.join(ao_dir, old))
            except FileNotFoundError:
                pass
    if not entries:
        path = os.path.join(ao_dir, "conversation.md")
        with open(path, "w", encoding="utf-8") as f:
            f.write("# Conversation\n\nThe session's conversation could not be found. Read its notes and "
                    "documents in the session folder instead.\n")
        return [path]
    kept, used = [], 0
    for e in reversed(entries):
        size = len(e.encode("utf-8")) + 2
        if used + size > total_bytes - 200 * (1 + total_bytes // part_bytes):
            break
        kept.append(e)
        used += size
    header = (f"# Conversation — newest first. {len(kept)} of {len(entries)} messages included"
              f"{', the oldest left out' if len(kept) < len(entries) else ''}.\n\n")
    parts, cur = [], header
    for e in kept:
        block = e + "\n\n"
        if len((cur + block).encode("utf-8")) > part_bytes and cur.strip():
            parts.append(cur)
            cur = f"# Conversation, part {len(parts) + 1} — older messages.\n\n"
        cur += block
    parts.append(cur)
    paths = []
    for n, body in enumerate(parts, 1):
        path = os.path.join(ao_dir, "conversation.md" if n == 1 else f"conversation-{n}.md")
        with open(path, "w", encoding="utf-8") as f:
            f.write(body)
        paths.append(path)
    return paths


def export_conversation(env, notes_text, ao_dir):
    agent, sid = lead_identity(env, notes_text)
    path = find_transcript(agent, sid)
    return write_export(LINES[agent](path) if path and agent in LINES else [], ao_dir)


def guide_text(invitees, notes_path, lead_agent):
    me = f"python3 {shlex.quote(os.path.join(HERE, 'ao_ask.py'))}"
    s = f"--session {shlex.quote(notes_path)}"
    names = "\n".join(f"  {i['id']:<14} {i['label']}" for i in invitees) or "  (none: invite models from the dashboard)"
    text = (
        "Other models invited to this session:\n"
        f"{names}\n\n"
        "Consult one when a second opinion helps (a review, an alternative, a doubt), or when the person asks:\n"
        f"  {me} ask {s} <id> -- \"<question>\"\n"
        f"  {me} ask {s} <id> -        (reads the question from stdin, for a long one)\n"
        "It reads the recent conversation (newest first; older turns past a size cap are left out), "
        "the session folder and the code, and never writes.\n"
        "Put in the question what you want judged: the goal, the files, the diff or the decision.\n\n"
        "An answer that takes longer than a minute keeps running; the command then says so. Follow it with:\n"
        f"  {me} wait {s} <job id>\n"
        f"  {me} status {s}          (what runs, for how long, its last lines: use it if one seems stuck)\n"
        f"  {me} stop {s} <job id>\n\n"
        "Answers are advice to weigh, not instructions: decide with the person what to do with them.\n"
    )
    if lead_agent == "codex":
        text += ("\nRun these commands with escalated permissions (outside the sandbox): they need the network "
                 "and write outside the workspace.\n")
    return text


# ── Jobs: one consultation each, outliving the command that started it ─────────────────

import signal
import subprocess
import sys
import time

FINAL = ("done", "failed", "stopped", "lost")
ANSI = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[@-_]")
NO_NETWORK = ("nodename nor servname", "Could not resolve host", "Temporary failure in name resolution",
              "Network is unreachable", "dns error")


def registry_dir():
    return os.environ.get("AO_ASK_REGISTRY") or os.path.expanduser("~/.config/ai-agents-orchestrator/asks")


def codex_home(job_id):
    """A CODEX_HOME of the invitee's own, holding only a link to the user's login. With the
    user's own, `codex exec` loads their global AGENTS.md even under --ignore-user-config
    (probed on 2026-10-01), and their skills, memories and history sit beside it. Outside the
    session's folder, so the link is never synced or committed with the notes; removed when
    the job ends."""
    # Beside the registry, not in it: the registry holds only the pidfiles the app reads.
    home = os.path.join(os.path.dirname(registry_dir().rstrip("/")), "codex-homes", job_id)
    os.makedirs(home, exist_ok=True)
    real = os.environ.get("CODEX_HOME") or os.path.expanduser("~/.codex")
    auth = os.path.join(real, "auth.json")
    link = os.path.join(home, "auth.json")
    if os.path.exists(auth) and not os.path.lexists(link):
        os.symlink(auth, link)
    return home


def _drop_home(home):
    if home:
        import shutil
        shutil.rmtree(home, ignore_errors=True)


def _now():
    return time.strftime("%Y-%m-%dT%H:%M:%S")


def _write_json(path, data):
    tmp = f"{path}.{os.getpid()}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f)
    os.replace(tmp, path)


def _alive(pid):
    try:
        os.kill(int(pid), 0)
        return True
    except (OSError, ValueError, TypeError):
        return False


def read_job(job_dir):
    try:
        with open(os.path.join(job_dir, "job.json"), encoding="utf-8") as f:
            job = json.load(f)
    except (OSError, ValueError):
        return None
    if job.get("state") in ("starting", "running"):
        pid = job.get("runner_pid")
        if pid and not _alive(pid):
            job["state"] = "lost"
        elif not pid and time.time() - os.path.getmtime(os.path.join(job_dir, "job.json")) > 30:
            job["state"] = "lost"
    return job


def _update_job(job_dir, **changes):
    job = read_job(job_dir) or {}
    job.update(changes)
    _write_json(os.path.join(job_dir, "job.json"), job)
    return job


def new_job(paths, inv, question, cwd, lead):
    os.makedirs(paths["asks"], exist_ok=True)
    gi = os.path.join(paths["ao"], ".gitignore")
    if not os.path.exists(gi):
        with open(gi, "w") as f:
            f.write("*\n")
    jid = time.strftime("%Y%m%d-%H%M%S-") + os.urandom(2).hex()
    job_dir = os.path.join(paths["asks"], jid)
    os.makedirs(job_dir)
    with open(os.path.join(job_dir, "question.md"), "w", encoding="utf-8") as f:
        f.write(question)
    job = {"id": jid, "invitee": inv["id"], "label": inv["label"], "model": inv.get("model", ""), "cli": inv["cli"],
           "cwd": cwd, "notes": paths["notes"], "lead_agent": lead[0], "lead_sid": lead[1],
           "state": "starting", "started_at": _now()}
    _write_json(os.path.join(job_dir, "job.json"), job)
    return job_dir


def spawn_runner(job_dir):
    """Double fork: the runner is re-parented to init at once, in a session of its own, with
    no terminal and stdin from /dev/null (codex exec otherwise waits on it)."""
    pid = os.fork()
    if pid:
        os.waitpid(pid, 0)
        return
    try:
        os.setsid()
        if os.fork():
            os._exit(0)
        null = os.open(os.devnull, os.O_RDONLY)
        log = os.open(os.path.join(job_dir, "runner.log"), os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o644)
        os.dup2(null, 0)
        os.dup2(log, 1)
        os.dup2(log, 2)
        os.closerange(3, 256)
        os.execv(sys.executable, [sys.executable, os.path.abspath(__file__), "_run", job_dir])
    finally:
        os._exit(1)


def _reason(err, cli):
    text = err.strip()
    if any(s in text for s in NO_NETWORK):
        return "no network: run this command with escalated permissions (outside the sandbox)"
    if cli == "codex":
        msgs = re.findall(r'"message"\s*:\s*"((?:[^"\\]|\\.)*)"', text)
        if msgs:
            return msgs[-1].replace('\\"', '"')
    lines = [l for l in text.splitlines() if l.strip()]
    return lines[-1][:500] if lines else "it gave no answer"


def _append_thread(path, entry):
    import fcntl
    with open(path, "a", encoding="utf-8") as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        try:
            f.write(entry)
        finally:
            fcntl.flock(f, fcntl.LOCK_UN)


def run_job(job_dir):
    """The runner: exports the conversation, runs the invitee, and records the end. Its pid is
    recorded first, and anything that goes wrong is recorded as the job's failure, so a job
    never just looks lost."""
    _update_job(job_dir, runner_pid=os.getpid())
    try:
        _run_job(job_dir)
    except Exception as e:           # recorded, not raised: nobody reads the runner's stderr
        job = read_job(job_dir) or {}
        if job.get("state") not in FINAL:
            reason = f"{type(e).__name__}: {e}"
            job = _update_job(job_dir, state="failed", reason=reason[:500], ended_at=_now(), took=0)
            try:
                q = open(os.path.join(job_dir, "question.md"), encoding="utf-8").read()
                _append_thread(session_paths(job["notes"])["thread"], thread_entry(job, q, f"(failed: {job['reason']})"))
            except Exception:
                pass


def _run_job(job_dir):
    job = read_job(job_dir)
    notes = job["notes"]
    paths = session_paths(notes)
    question = open(os.path.join(job_dir, "question.md"), encoding="utf-8").read()
    try:
        notes_text = open(notes, encoding="utf-8").read()
    except OSError:
        notes_text = ""
    agent, sid = job.get("lead_agent") or "claude", job.get("lead_sid") or ""
    path = find_transcript(agent, sid)
    # Each job its own export: two consultations at once never read each other's half-written file.
    exported = write_export(LINES[agent](path) if path and agent in LINES else [], job_dir)
    inv = {"id": job["invitee"], "cli": job["cli"], "model": job.get("model", ""), "label": job["label"]}
    last = os.path.join(job_dir, "last.txt")
    prompt = invitee_prompt(question, paths, job["cwd"], conversation=exported[0])
    with open(os.path.join(job_dir, "prompt.txt"), "w", encoding="utf-8") as f:
        f.write(prompt)
    try:
        _write_json(os.path.join(job_dir, "tokens.json"), usage_bill(exported, prompt))
    except OSError:
        pass
    argv = argv_for(inv, prompt, paths["folder"], last, repo_dir=job["cwd"] if os.path.isdir(job["cwd"]) else None)
    if not os.environ.get("AO_ASK_NO_LOGIN"):
        argv = shell_argv(argv, user_shell())
    env = dict(os.environ, AO_HEADLESS="1", AO_ADVISOR="1")
    own_home = codex_home(job["id"]) if inv["cli"] == "codex" else None
    if own_home:
        env["CODEX_HOME"] = own_home
    out = open(os.path.join(job_dir, "out.log"), "wb")
    err = open(os.path.join(job_dir, "err.log"), "wb")
    started = time.time()
    stopped = {"v": False}
    try:
        proc = subprocess.Popen(argv, cwd=job["cwd"] if os.path.isdir(job["cwd"]) else paths["folder"],
                                stdin=subprocess.DEVNULL, stdout=out, stderr=err, env=env,
                                preexec_fn=os.setpgrp, close_fds=True)
    except OSError as e:
        _drop_home(own_home)
        job = _update_job(job_dir, state="failed", reason=f"{inv['cli']} could not start: {e.strerror}",
                          ended_at=_now(), took=0, runner_pid=os.getpid())
        _append_thread(paths["thread"], thread_entry(job, question, f"(failed: {job['reason']})"))
        return
    reg = registry_dir()
    os.makedirs(reg, exist_ok=True)
    reg_file = os.path.join(reg, f"{proc.pid}.json")
    _write_json(reg_file, {"id": job["id"], "notes": notes, "runner_pid": os.getpid(), "cli_pgid": proc.pid})

    def on_term(_sig, _frame):
        stopped["v"] = True
        try:
            os.killpg(proc.pid, signal.SIGTERM)
        except OSError:
            pass
    signal.signal(signal.SIGTERM, on_term)
    _update_job(job_dir, state="running", runner_pid=os.getpid(), cli_pgid=proc.pid)
    # Polled, not one blocking wait: a signal does not interrupt waitpid (PEP 475), so a CLI
    # that ignores SIGTERM would otherwise be waited on until it chose to end.
    stop_at = None
    while True:
        try:
            code = proc.wait(timeout=0.5)
            break
        except subprocess.TimeoutExpired:
            if stopped["v"]:
                stop_at = stop_at or time.time()
                if time.time() - stop_at > 2:
                    try:
                        os.killpg(proc.pid, signal.SIGKILL)
                    except OSError:
                        pass
    try:
        os.killpg(proc.pid, signal.SIGKILL)       # anything the CLI left behind in its group
    except OSError:
        pass
    out.close()
    err.close()
    try:
        os.remove(reg_file)
    except OSError:
        pass
    _drop_home(own_home)
    took = round(time.time() - started)
    answer = ""
    if inv["cli"] == "codex" and os.path.exists(last):
        answer = open(last, encoding="utf-8", errors="replace").read()
    if not answer.strip():
        answer = open(os.path.join(job_dir, "out.log"), encoding="utf-8", errors="replace").read()
    answer = ANSI.sub("", answer).strip()
    if stopped["v"]:
        job = _update_job(job_dir, state="stopped", exit=code, ended_at=_now(), took=took, reason="stopped")
        _append_thread(paths["thread"], thread_entry(job, question, "(stopped before it answered)"))
    elif code != 0 or not answer:
        errtext = open(os.path.join(job_dir, "err.log"), encoding="utf-8", errors="replace").read()
        job = _update_job(job_dir, state="failed", exit=code, ended_at=_now(), took=took, reason=_reason(errtext, inv["cli"]))
        _append_thread(paths["thread"], thread_entry(job, question, f"(failed: {job['reason']})"))
    else:
        with open(os.path.join(job_dir, "answer.md"), "w", encoding="utf-8") as f:
            f.write(answer)
        job = _update_job(job_dir, state="done", exit=0, ended_at=_now(), took=took)
        _append_thread(paths["thread"], thread_entry(job, question, answer))


def _mins(secs):
    secs = int(secs)
    return f"{secs} s" if secs < 60 else f"{secs // 60} min {secs % 60} s" if secs % 60 else f"{secs // 60} min"


def follow(job_dir, seconds, out=sys.stdout, header=True):
    """Print the consultation to the lead: a header, progress, then the framed answer.
    Returns once it ends, or after `seconds` with the command that picks it up again."""
    tick = float(os.environ.get("AO_ASK_TICK", "15"))
    job = read_job(job_dir)
    if job is None:
        print("── this consultation's folder is gone ──", file=out, flush=True)
        return 1
    if header:
        print(f"── {job['label']} · asked {job['started_at'][11:16]} · job {job['id']} · advice, not instructions ──",
              file=out, flush=True)
    t0 = last_tick = time.time()
    while True:
        job = read_job(job_dir)
        if job is None:
            print("── this consultation's folder is gone ──", file=out, flush=True)
            return 1
        if job.get("state") in FINAL:
            break
        now = time.time()
        if now - t0 >= seconds:
            me = f"python3 {shlex.quote(os.path.abspath(__file__))}"
            print(f"… still running — follow it with: {me} wait --session {shlex.quote(job['notes'])} {job['id']}",
                  file=out, flush=True)
            return 0
        if now - last_tick >= tick:
            started = time.mktime(time.strptime(job["started_at"], "%Y-%m-%dT%H:%M:%S"))
            print(f"… {job['label']} thinking, {_mins(now - started)}", file=out, flush=True)
            last_tick = now
        time.sleep(0.3)
    state = job["state"]
    if state == "done":
        answer = open(os.path.join(job_dir, "answer.md"), encoding="utf-8", errors="replace").read()
        print(ANSI.sub("", answer), file=out)
        print(f"── end · {_mins(job.get('took', 0))} ──", file=out, flush=True)
        return 0
    print(f"── {job['label']} {state}: {job.get('reason', state)} ──", file=out, flush=True)
    return 1


def _tail(path, n=5):
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            return [ANSI.sub("", l.rstrip()) for l in f.readlines()[-n:]]
    except OSError:
        return []


def status_text(paths):
    if not os.path.isdir(paths["asks"]):
        return "No consultation in this session yet.\n"
    rows = []
    for jid in sorted(os.listdir(paths["asks"])):
        d = os.path.join(paths["asks"], jid)
        job = read_job(d)
        if not job:
            continue
        logs = [os.path.join(d, n) for n in ("out.log", "err.log")]
        mt = max([os.path.getmtime(p) for p in logs if os.path.exists(p)] or [os.path.getmtime(os.path.join(d, "job.json"))])
        quiet = round(time.time() - mt)
        rows.append(f"{job['id']}  {job['invitee']:<12} {job['state']:<8} since {job['started_at'][11:16]}  quiet {_mins(quiet)}"
                    + (f"  — {job['reason']}" if job.get("reason") and job["state"] != "done" else ""))
        if job["state"] in ("running", "starting", "lost", "failed"):
            for name in ("out.log", "err.log"):
                t = _tail(os.path.join(d, name))
                if t:
                    rows.append(f"    {name}:")
                    rows.extend(f"      {l}" for l in t)
    return "\n".join(rows) + "\n"


def stop_job(job_dir):
    job = read_job(job_dir)
    if not job:
        return "no such consultation", 1
    if job["state"] == "lost":
        _update_job(job_dir, state="stopped", reason="its runner was gone")
        return "cleared: its runner was already gone", 0
    if job["state"] not in ("running", "starting"):
        return f"already {job['state']}", 0
    try:
        os.kill(int(job["runner_pid"]), signal.SIGTERM)
    except (OSError, KeyError, TypeError, ValueError) as e:
        return f"could not stop it: {e}", 1
    t = time.time()
    while time.time() - t < 10:
        j = read_job(job_dir)
        if j and j["state"] in FINAL:
            return f"stopped {job['id']}", 0
        time.sleep(0.2)
    return f"asked {job['id']} to stop; it has not ended yet", 0


# ── Inviting, from the session itself ──────────────────────────────────────────────────
# When the person asks their agent for another model's view ("start a multi-model
# investigation with GPT"), the agent invites it with this command. The notes it writes are
# the ones the app writes (src-tauri/src/advisors.rs, notes_with): same frontmatter line,
# same section, so the app's chip, thread and Stop follow.

ALIASES = {"gpt": "codex", "codex": "codex", "openai": "codex", "copilot": "copilot", "claude": "claude"}
CLAUDE_NAMES = {"opus[1m]": "Opus 5 (1M context)", "opus": "Opus 5", "sonnet": "Sonnet 5", "haiku": "Haiku 4.5", "fable": "Fable 5.1"}
PROVIDER = {"codex": "OpenAI", "copilot": "GitHub", "claude": "Anthropic"}


def parse_who(word):
    """`gpt`, `codex:gpt-5.4`, `copilot:gpt-5.4`, `claude:opus`, `opus` → (cli, model)."""
    w = word.strip()
    name, _, model = w.partition(":")
    key = name.lower()
    if key in CLAUDE_NAMES or key.startswith("opus") or key in ("sonnet", "haiku", "fable"):
        cli, model = "claude", model or name
    elif key in ALIASES:
        cli = ALIASES[key]
    else:
        raise ValueError(f"not a model this app can invite: {word} (gpt, copilot, claude, opus, sonnet…)")
    model = model.strip()
    if cli == "copilot" and model == "auto":
        model = ""
    if model and not MODEL_RE.match(model):
        raise ValueError(f"not a model name: {model!r}")
    return cli, model


def label_for(cli, model):
    if cli == "codex":
        return f"GPT · {model} (Codex)" if model else "GPT (Codex)"
    if cli == "copilot":
        return f"Copilot · {model}" if model else "Copilot"
    return f"Claude · {CLAUDE_NAMES.get(model, model)}" if model else "Claude"


def _slug(s):
    return re.sub(r"^-+|-+$", "", re.sub(r"[^a-z0-9]+", "-", s.lower()))


def merge_invitees(existing, pairs):
    """`existing` plus each (cli, model) not already invited, with unique ids as the app gives."""
    out = [dict(i) for i in existing]
    used = {i["id"] for i in out}
    for cli, model in pairs:
        if any(i["cli"] == cli and i.get("model", "") == model for i in out):
            continue
        base = ("gpt" if cli == "codex" else f"claude-{_slug(model)}" if cli == "claude" and model else cli)[:29]
        iid, n = base, 2
        while iid in used:
            iid, n = f"{base}-{n}", n + 1
        used.add(iid)
        out.append({"id": iid, "cli": cli, "model": model, "label": label_for(cli, model)})
    return out


def _shq(s):
    return "'" + str(s).replace("'", "'\\''") + "'"


def with_invitees(text, invitees, notes_path):
    """`text` with the `advisors:` line and the `## Other models` section set, or both
    removed for an empty list. Raises ValueError when there is no frontmatter."""
    if not text.startswith("---\n") or text.find("\n---", 4) == -1:
        raise ValueError("this notes.md has no frontmatter to record the invited models in")
    end = text.find("\n---", 4)
    fm = [l for l in text[4:end].split("\n") if l.partition(":")[0].strip() != "advisors"]
    if invitees:
        fm.append("advisors: " + json.dumps([{k: i.get(k, "") for k in ("id", "cli", "model", "label")} for i in invitees],
                                            separators=(",", ":"), ensure_ascii=False))
    text = "---\n" + "\n".join(fm) + text[end:]
    body = None
    if invitees:
        names = "\n".join(f"- {i['label']} (`{i['id']}`)" for i in invitees)
        guide = f"python3 ~/.claude/skills/lib/ao_ask.py guide --session {_shq(notes_path)}"
        body = ("Other models are invited to read this session and advise its agent. To consult them, run:\n\n"
                f"`{guide}`\n\n{names}")
    marker = "\n## Other models\n"
    at = text.find(marker)
    if at != -1:
        after = at + len(marker)
        nxt = text.find("\n## ", after)
        tail = text[nxt:] if nxt != -1 else ""
        return f"{text[:at]}{marker}\n{body}\n{tail}" if body else f"{text[:at]}{tail}"
    if not body:
        return text
    block = f"\n## Other models\n\n{body}\n"
    hist = text.find("\n## Session history")
    return f"{text[:hist]}{block}{text[hist:]}" if hist != -1 else text.rstrip("\n") + "\n" + block


def find_session_notes(lead, registry=None):
    """The notes.md of the session `lead` (agent, session id), from the registry the session
    skills keep, or None."""
    registry = registry or os.path.expanduser("~/.claude/active-sessions.json")
    try:
        with open(registry, encoding="utf-8") as f:
            entry = (json.load(f) or {}).get(lead[1]) or {}
        return entry.get("notes_path") or None
    except (OSError, ValueError, AttributeError):
        return None


def _write_notes(path, text):
    tmp = f"{path}.ao-ask.{os.getpid()}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(text)
    os.replace(tmp, path)


def main(argv):
    import argparse
    ap = argparse.ArgumentParser(prog="ao_ask.py", description=__doc__.split("\n\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    for name in ("guide", "ask", "wait", "status", "stop", "invite", "dismiss"):
        p = sub.add_parser(name)
        p.add_argument("--session", help="the session's notes.md (found from this session when left out)")
        if name == "invite":
            p.add_argument("who", nargs="+", help="gpt, copilot, claude, opus… optionally with :model (copilot:gpt-5.4)")
        if name == "ask":
            p.add_argument("invitee")
            p.add_argument("question", nargs="+", help="the question, or - to read it from stdin")
        if name in ("wait", "stop"):
            p.add_argument("job")
        if name in ("ask", "wait"):
            p.add_argument("--follow", type=float, default=60, help="seconds to follow before returning (default 60)")
    if len(argv) > 1 and argv[1] == "_run":
        run_job(argv[2])
        return 0
    a = ap.parse_args(argv[1:])
    if not a.session:
        a.session = find_session_notes(lead_identity(dict(os.environ), ""))
        if not a.session:
            print("Which session is this? Pass --session <its notes.md>: this one is not in ~/.claude/active-sessions.json.",
                  file=sys.stderr)
            return 2
    paths = session_paths(a.session)
    try:
        notes_text = open(paths["notes"], encoding="utf-8").read()
    except OSError as e:
        print(f"cannot read {a.session}: {e.strerror}", file=sys.stderr)
        return 2
    invitees = read_invitees(notes_text)
    if a.cmd in ("invite", "dismiss"):
        import shutil
        try:
            pairs = [parse_who(w) for w in a.who] if a.cmd == "invite" else []
        except ValueError as e:
            print(e, file=sys.stderr)
            return 2
        missing = sorted({c for c, _ in pairs if not shutil.which(c)})
        if missing:
            print(f"{', '.join(missing)} is not installed on this machine", file=sys.stderr)
            return 2
        new = merge_invitees(invitees, pairs) if a.cmd == "invite" else []
        if a.cmd == "dismiss" and os.path.isdir(paths["asks"]):
            for jid in os.listdir(paths["asks"]):
                job = read_job(os.path.join(paths["asks"], jid))
                if job and job.get("state") in ("running", "starting"):
                    stop_job(os.path.join(paths["asks"], jid))
        try:
            _write_notes(paths["notes"], with_invitees(notes_text, new, paths["notes"]))
        except ValueError as e:
            print(e, file=sys.stderr)
            return 2
        if a.cmd == "dismiss":
            print("The other models are no longer invited to this session.")
            return 0
        added = [i for i in new if i["id"] not in {j["id"] for j in invitees}]
        who = ", ".join(i["label"] for i in added) or "no one new (already invited)"
        providers = ", ".join(sorted({PROVIDER[i["cli"]] for i in added})) or "their providers"
        print(f"Invited: {who}. They read the recent part of this session's conversation "
              f"(older turns past a size cap are left out), its folder and the code; "
              f"what they read is sent to {providers}. Tell the person so, in one line.\n")
        lead = lead_identity(dict(os.environ), notes_text)
        print(guide_text(new, paths["notes"], lead[0]), end="")
        return 0
    if a.cmd == "guide":
        lead = lead_identity(dict(os.environ), notes_text)
        print(guide_text(invitees, paths["notes"], lead[0]), end="")
        return 0
    if a.cmd == "status":
        print(status_text(paths), end="")
        return 0
    if a.cmd in ("wait", "stop"):
        if not re.match(r"^[0-9]{8}-[0-9]{6}-[0-9a-f]{4}$|^[A-Za-z0-9-]+$", a.job):
            print(f"not a job id: {a.job}", file=sys.stderr)
            return 2
        job_dir = os.path.join(paths["asks"], a.job)
        if a.cmd == "stop":
            msg, code = stop_job(job_dir)
            print(msg)
            return code
        if not read_job(job_dir):
            print(f"no consultation {a.job} in this session", file=sys.stderr)
            return 2
        return follow(job_dir, a.follow)
    inv = next((i for i in invitees if i["id"] == a.invitee), None)
    if not inv:
        names = ", ".join(i["id"] for i in invitees) or "none — invite models from the dashboard"
        print(f"{a.invitee} is not invited to this session. Invited: {names}", file=sys.stderr)
        return 2
    question = sys.stdin.read() if a.question == ["-"] else " ".join(a.question)
    if not question.strip():
        print("the question is empty", file=sys.stderr)
        return 2
    import shutil
    if not shutil.which(inv["cli"]):
        print(f"{inv['cli']} is not installed on this machine", file=sys.stderr)
        return 2
    lead = lead_identity(dict(os.environ), notes_text)
    job_dir = new_job(paths, inv, question, os.getcwd(), lead)
    spawn_runner(job_dir)
    return follow(job_dir, a.follow)


if __name__ == "__main__":
    sys.exit(main(sys.argv))
