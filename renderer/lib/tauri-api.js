// Tauri ⇄ renderer bridge: recreates the `window.api` the Electron preload used,
// backed by Tauri's invoke (window.__TAURI__ is global thanks to withGlobalTauri).
// Loaded FIRST so ui.js/app.js find window.api ready.
;(function () {
  const { invoke } = window.__TAURI__.core

  window.api = {
    // ── Implemented in Rust (src-tauri/src/{config,reader,lib}.rs) ──
    getConfig: () => invoke('get_config'),
    setConfig: (cfg) =>
      invoke('set_config', { cfg }).then(() => ({ ok: true })).catch((e) => ({ ok: false, error: String(e) })),
    // Native folder picker for Settings; resolves to the chosen path or null (cancelled).
    pickDirectory: () => invoke('pick_directory').catch(() => null),
    // Native multi-folder picker → array of absolute paths (empty if cancelled).
    pickDirectories: () => invoke('pick_directories').catch(() => []),
    exportSettings: (json) => invoke('export_settings', { json }).then((saved) => ({ ok: true, saved })).catch((e) => ({ ok: false, error: String(e) })),
    importSettings: () => invoke('import_settings').then((content) => ({ ok: true, content })).catch((e) => ({ ok: false, error: String(e) })),
    // The poll's three reads propagate: app.js fetchAndRender wraps them in one try/catch
    // and keeps the last good list on screen rather than blanking it.
    getSessions: () => invoke('get_sessions'),
    getHistoricalSessions: (status) => invoke('get_historical_sessions', { status }),
    // All three lifecycle buckets ({stale, closed, archived}) from ONE backend scan —
    // for callers that need every bucket at once (badge seed, board index).
    getHistoricalAll: () => invoke('get_historical_sessions_all'),
    // The Dock icon's status badge (src-tauri/src/dock.rs). Fire-and-forget: a failed call
    // leaves the icon as it was, so nothing is thrown back to the poll.
    setDockStatus: async (kind, count) => {
      try { await invoke('set_dock_status', { kind, count }) } catch {}
    },
    // One page of ALL untracked sessions + the full count → { sessions, total }.
    // Errors are returned, not swallowed: a missing command (an app built before this
    // existed) would otherwise make "Load more" do nothing at all, silently.
    discoverSessionsPage: (limit, offset) =>
      invoke('discover_sessions_page', { limit, offset })
        .then((r) => ({ ok: true, ...r }))
        .catch((e) => ({ ok: false, error: String(e), sessions: [], total: 0, scanned: 0, alreadyManaged: 0, automationRuns: 0 })),
    // Never let a rejected open (unsupported scheme) become an unhandled promise
    // rejection — that made a link click look like it did nothing at all.
    openExternal: (url) =>
      invoke('open_external', { url })
        .then(() => ({ ok: true }))
        .catch((e) => ({ ok: false, error: String(e) })),
    // Same reason as openExternal: callers fire-and-forget on a click, so a rejection was
    // an unhandled promise and the click on a folder looked like it did nothing.
    openPath: (p) => invoke('open_path', { path: p }).then(() => ({ ok: true })).catch((e) => ({ ok: false, error: String(e) })),
    // Propagates: ui.js wraps it in warnAlreadyRunning / its own error toast, which needs the
    // rejection to reach it.
    openInTerminal: (cwd, sessionId) => invoke('open_in_terminal', { cwd: cwd || '', sessionId }),
    // Reveal an already-open session window: canReveal gates whether we offer the button.
    canRevealTerminal: (pid) => invoke('can_reveal_terminal', { pid: pid || 0 }).catch(() => false),
    revealTerminal: (pid) =>
      invoke('reveal_terminal', { pid: pid || 0 }).then(() => ({ ok: true })).catch((e) => ({ ok: false, error: String(e) })),

    // ── Embedded terminal (src-tauri/src/pty.rs) ──
    // command (optional): a full shell command from start_session(embedded=true), run
    // verbatim to CREATE a new session in this pty; sessionId is then its notesPath.
    // pty commands propagate: terminal.js owns the pane and reports a failed spawn/input in
    // the terminal itself; a swallowed rejection here would leave a silent blank pane.
    // notesPath: the session's notes, from which the backend reads which agent runs it.
    // agent: sent for a new session ("claude" included), whose notes path may already hold
    // another session's notes; otherwise the backend reads it from the notes.
    ptySpawn: (sessionId, cwd, cols, rows, restartSlug, command, notesPath, agent) =>
      invoke('pty_spawn', { sessionId, cwd, cols: cols || 0, rows: rows || 0, restartSlug: restartSlug || '', command: command || '', notesPath: notesPath || null, agent: agent || null }),
    // [{ agent, found, version, supported, hint }] for claude, codex, copilot.
    // A failed probe resolves { error }: the form says so rather than offering Claude alone.
    agentsAvailable: () => invoke('agents_available').catch((e) => ({ error: String(e) })),
    // Models and sign-in, asked of each CLI (Settings → Models).
    agentCatalog: () => invoke('agent_catalog').catch((e) => ({ error: String(e) })),
    // Invited models: write who is invited (an empty list dismisses them all), read the thread
    // of consultations, stop one. { ok, error } so the dialog can say why it was refused.
    advisorsSet: (notesPath, advisors) => invoke('advisors_set', { notesPath, advisors }).then(() => ({ ok: true })).catch((e) => ({ ok: false, error: String(e) })),
    otherModels: (notesPath) => invoke('other_models', { notesPath }).catch(() => ({ entries: [], jobs: [] })),
    advisorStop: (notesPath, id) => invoke('advisor_stop', { notesPath, id }).then(() => ({ ok: true })).catch((e) => ({ ok: false, error: String(e) })),
    ptyInput: (sessionId, data) => invoke('pty_input', { sessionId, data }),
    listSkills: () => invoke('list_skills'),
    runSkill: (skill, cwd, resume) => invoke('run_skill', { skill, cwd, resume }),
    ptyResize: (sessionId, cols, rows) => invoke('pty_resize', { sessionId, cols, rows }),
    ptyKill: (sessionId) => invoke('pty_kill', { sessionId }),
    onPtyData: (cb) => window.__TAURI__.event.listen('pty-data', (e) => cb(e.payload.sessionId, e.payload.data)),
    onPtyExit: (cb) => window.__TAURI__.event.listen('pty-exit', (e) => cb(e.payload.sessionId)),
    // Generic listener for the rare non-terminal event. app.js:1281 has subscribed to
    // `config_migrated_v2` through this since the v2 migration shipped — behind a guard that
    // silently skipped, because this method did not exist. The migration toast never showed.
    // Brutus. Ask resolves when the run ends; its content arrives as 'brutus-event's
    // (init · step · text · done · error). Refusals (busy, empty) reject: the caller shows them.
    brutusAsk: (message) => invoke('brutus_ask', { message }),
    brutusCancel: () => invoke('brutus_cancel').catch(() => false),
    brutusReset: () => invoke('brutus_reset').then(() => ({ ok: true })).catch((e) => ({ ok: false, error: String(e) })),
    // A status read that fails reads as "nothing known", never as an error banner.
    brutusStatus: () => invoke('brutus_status').catch(() => ({ memoryCount: 0, running: false, hasConversation: false })),
    brutusOpenDoc: (name) => invoke('brutus_open_doc', { name }).then(() => ({ ok: true })).catch((e) => ({ ok: false, error: String(e) })),
    brutusOpenMemory: () => invoke('brutus_open_memory').then(() => ({ ok: true })).catch((e) => ({ ok: false, error: String(e) })),
    onEvent: (name, cb) => window.__TAURI__.event.listen(name, (e) => cb(e.payload)),

    // ── New-session launcher (src-tauri/src/lib.rs) ──
    // embedded=false (default): launches an external iTerm tab, returns { ok }.
    // embedded=true: launches NOTHING — returns { ok, command, notesPath } so the renderer
    // can run the command in an in-app pty keyed by notesPath.
    startSession: ({ category, name, ticket, startIn, branch, prLink, root, embedded, agent } = {}) =>
      invoke('start_session', {
        category: category || '', name: name || '', ticket: ticket || '',
        startIn: startIn || '', branch: branch || '', prLink: prLink || '', root: root || '',
        embedded: !!embedded, agent: agent || null,
      })
        .then((res) => ({ ok: true, ...(res || {}) }))
        .catch((e) => ({ ok: false, error: String(e) })),

    // ── Set / update / clear a session's PR links (notes.md frontmatter) ──
    // A session can carry several PRs (one task split across two of them). The first
    // entry becomes the primary `pr_link:`, the rest a `pr_links:` list; [] clears both.
    setPrLinks: (notesPath, urls) =>
      invoke('set_pr_links', { notesPath: notesPath || '', urls: urls || [] })
        .then(() => ({ ok: true }))
        .catch((e) => ({ ok: false, error: String(e) })),

    // ── Same, for the tracker side: `ticket:` + `tickets:` ──
    setTickets: (notesPath, tickets) =>
      invoke('set_tickets', { notesPath: notesPath || '', tickets: tickets || [] })
        .then(() => ({ ok: true }))
        .catch((e) => ({ ok: false, error: String(e) })),

    // ── Archive a closed session (stamps notes.md + drops it from active-sessions) ──
    archiveSession: (notesPath) =>
      invoke('archive_session', { notesPath: notesPath || '' })
        .then(() => ({ ok: true }))
        .catch((e) => ({ ok: false, error: String(e) })),
    unarchiveSession: (notesPath) =>
      invoke('unarchive_session', { notesPath: notesPath || '' })
        .then(() => ({ ok: true }))
        .catch((e) => ({ ok: false, error: String(e) })),

    // ── Delete an archived session: move its folder to the OS Trash (recoverable) ──
    deleteSession: (notesPath) =>
      invoke('delete_session', { notesPath: notesPath || '' })
        .then(() => ({ ok: true }))
        .catch((e) => ({ ok: false, error: String(e) })),

    // ── Reopen a closed/archived session via /restart (src-tauri/src/lib.rs) ──
    restoreSession: (slug, sessionId) =>
      invoke('restore_session', { slug: slug || '', sessionId: sessionId || '' })
        .then(() => ({ ok: true }))
        .catch((e) => ({ ok: false, error: String(e) })),

    // ── First-run setup ──
    // Import one session with no terminal to watch: the backend runs `claude --resume` +
    // /ao:import-session headless and resolves only once the registry actually carries the
    // session, so the wizard's per-row tick means imported, not merely attempted.
    importSessionHeadless: (sessionId, category, name, root) =>
      invoke('import_session_headless', { sessionId: sessionId || '', category: category || '', name: name || '', root: root || '' })
        .then(() => ({ ok: true }))
        .catch((e) => ({ ok: false, error: String(e) })),
    // What one untracked session was about and where it got to. Read on demand, from the
    // two ends of its transcript only — see reader::preview_session.
    previewSession: (sessionId) =>
      invoke('preview_session', { sessionId }).catch(() => ({ found: false })),
    // Should the wizard open at all? False for every install that already has sessions.
    needsOnboarding: () => invoke('needs_onboarding').catch(() => false),
    // Finished OR skipped — either way it does not open by itself again.
    finishOnboarding: () => invoke('finish_onboarding').then(() => ({ ok: true })).catch((e) => ({ ok: false, error: String(e) })),
    // Which configured spaces point at a folder that is actually there.
    // All-false on error: step 1 then blocks with "space not found" issues. Wrong when the
    // spaces do exist, but the only alternative is letting the import write under paths we
    // could not verify — blocking is the recoverable mistake.
    pathsExist: (paths) => invoke('paths_exist', { paths: paths || [] }).catch(() => (paths || []).map(() => false)),

    // ── Has the session's notes.md been freshly /ao:close-session'd since `since` (ms)? ──
    // Polled by the embedded "Close session" button after it injects /ao:close-session, to
    // know when the AI wrap-up has been written (then it kills the pty).
    // false on error = "not yet": the caller (terminal.js endSession) polls this under a
    // TIMEOUT and falls back to a direct close marker, so an erroring command degrades to
    // the timeout path rather than to a lost session.
    notesClosedSince: (notesPath, since) =>
      invoke('notes_closed_since', { notesPath: notesPath || '', sinceMs: since || 0 }).catch(() => false),
    // Stamp a close marker directly into notes.md (guaranteed-close fallback when
    // /ao:close-session produced no fresh wrap-up). Moves the session to Closed.
    // sinceMs = when this Close began: a close written since then is not doubled, an older
    // one (this morning's) does not count. Omitted = now.
    closeSession: (notesPath, sinceMs) =>
      invoke('close_session', { notesPath: notesPath || '', sinceMs: typeof sinceMs === 'number' ? sinceMs : null }).then(() => ({ ok: true })).catch((e) => ({ ok: false, error: String(e) })),
    // Wrap up a session for real, without opening a terminal: resumes it headless and
    // lets /ao:wrap-session write the summary. Slow by nature (it re-reads the whole
    // conversation) and always ends Closed — it falls back to the plain marker itself.
    wrapSession: (notesPath, sessionId, cwd) =>
      invoke('wrap_session', { notesPath: notesPath || '', sessionId: sessionId || '', cwd: cwd || '' })
        .then((summary) => ({ ok: true, summary: String(summary || '') }))
        .catch((e) => ({ ok: false, error: String(e) })),

    // ── Pull-request state (src-tauri/src/prstatus.rs) ──
    // Read the cache written by the last Sync: { url: { state, checkedAt } }.
    getPrStatus: () => invoke('get_pr_status').catch(() => ({})),
    // Whether a pull request waits on the person (review requested, or assigned), via `gh`:
    // asked only when Brutus starts a review the person asked for without naming it.
    prAwaitsMe: (url) => invoke('pr_awaits_me', { url }).catch(() => false),
    // Ask GitHub about these PRs via `gh`. Besides the check above, the only network call
    // the app makes, and only on an explicit click. Per-PR failures come back as state 'unknown';
    // a missing or logged-out gh rejects the whole call with something actionable.
    syncPrStatus: (urls) =>
      invoke('sync_pr_status', { urls: urls || [] })
        .then((status) => ({ ok: true, status: status || {} }))
        .catch((e) => ({ ok: false, error: String(e) })),

    // Realign a session's tickets and PRs by running /ao:sync-refs headless. Slow (an
    // agent pass over a tracker and some repos) and the only reason Sync takes seconds
    // rather than an instant.
    // Returns { summary, prs } — the PR list read back from the file the agent rewrote,
    // so the caller never has to guess when its own reload has landed.
    syncRefs: (notesPath, cwd) =>
      invoke('sync_refs', { notesPath: notesPath || '', cwd: cwd || '' })
        .then((r) => ({ ok: true, summary: String((r && r.summary) || ''), prs: (r && r.prs) || [] }))
        .catch((e) => ({ ok: false, error: String(e) })),

    // ── App plugin (src-tauri/src/legacy_install.rs) ──
    // Writes this build's plugin and removes the copies older versions put in ~/.claude.
    // { ok, removed, archived, archive_dir, hooks_removed, config_seeded, … }: the launch
    // notice names what moved, so nothing leaves ~/.claude without the user being told.
    preparePlugin: () =>
      invoke('prepare_plugin')
        .then((r) => ({ ok: true, ...(r || {}) }))
        .catch((e) => ({ ok: false, error: String(e) })),
    // A newer published release → { version, current, notes }; null when checked and
    // nothing is newer; undefined when the check itself failed (offline, feed down), which
    // the banner treats as "nothing to say" and asks again at the next focus.
    appUpdateCheck: () => invoke('app_update_check').catch(() => undefined),
    // Download, verify the signature, install and restart. Resolves only on failure — on
    // success the app restarts into the new version before the promise settles.
    appUpdateInstall: () =>
      invoke('app_update_install')
        .then(() => ({ ok: true }))
        .catch((e) => ({ ok: false, error: String(e) })),
    // ── Doctor (src-tauri/src/doctor.rs) ──
    // The scan is read-only; the repair applies only the finding ids handed to it. Kept
    // as two calls on purpose — nothing the scan reports is acted on without a round
    // trip through the user.
    // Propagates: doctor.js catches it and shows "Scan failed: …" — a fake empty scan would
    // read as "nothing wrong", the opposite of what happened.
    doctorScan: () => invoke('doctor_scan'),
    doctorRepair: (ids) =>
      invoke('doctor_repair', { ids })
        .then((r) => r || { fixed: [], failed: [] })
        .catch((e) => ({ fixed: [], failed: [{ id: 'doctor', error: String(e) }] })),

    // ── Detach into its own window + pin (src-tauri/src/lib.rs) ──
    // Propagates: a failed detach must surface, since app.js closes the drawer right after —
    // swallowing it would make the session vanish from view with nothing popped out.
    detachSession: (key) => invoke('detach_session', { key }),
    // Cosmetic: false on error just leaves the pin button unlit.
    setAlwaysOnTop: (flag) => invoke('set_always_on_top', { flag }).catch(() => false),
    // Match the native window background to the theme (avoids a white flash on resize).
    // Cosmetic: a missed background sync costs one white flash on resize, nothing else.
    setWindowBg: (theme) => invoke('set_window_bg', { theme: String(theme || 'dark') }).catch(() => {}),

    // ── Usage status bar (Claude Code statusline cache) ──
    // Fetches ~/.claude/statusline-cache.json; returns the parsed object or null (cache absent/unreadable).
    getUsage: (sessionId) => invoke('get_usage', { sessionId }).catch(() => null),
  }
})()
