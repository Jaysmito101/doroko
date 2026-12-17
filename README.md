# Doroko

Self-hosted agent organizer: a small Bun + TypeScript server with a mobile-first dashboard, and a daemon that runs on each of your machines and keeps a live connection to the server.

From the dashboard you can browse devices, detect installed coding agents (Claude Code, Codex, opencode, Antigravity CLI), view CLI usage/quota, add folders/clone repos, manage git (status, stage, commit, branches, merge, stash, tags, conflict resolution, fetch/pull/push), view diffs, code and images, chat with a full-access agent, and run continuous development that produces reviewable patches.

## Run

```sh
bun install
bun run build                       # dashboard + daemon for all platforms (works from any host OS)
export DOROKO_PUBLIC_URL=https://doroko.example.com   # https required unless localhost
export DOROKO_TRUST_PROXY=1         # when behind a TLS reverse proxy
bun run cli user add alice          # creates an account and prints a one-time password setup link; first user becomes admin
bun run start
```

| Env | Default | Notes |
|---|---|---|
| `DOROKO_PUBLIC_URL` | `http://localhost:8787` | Must be `https://` unless localhost; also the allowed `Origin`/`Host` |
| `DOROKO_PORT` / `PORT` | `8787` | |
| `DOROKO_HOST` | `127.0.0.1` | Binds loopback; put a TLS proxy in front |
| `DOROKO_DATA` | `./data` | SQLite DB + `secret.key` (0600). Keep **outside** the repo/deploy dir |
| `DOROKO_TRUST_PROXY` | off | Trust visitor IP headers from the reverse proxy (`CF-Connecting-IP`, `True-Client-IP`, `X-Real-IP`, or rightmost `X-Forwarded-For`). Enable only when the app can only be reached through your trusted proxy; otherwise clients can spoof these headers. |
| `DOROKO_IP_GEOLOCATION` | on | Look up approximate locations for public IPs in shared asset history using ipwho.is; set to `0` to disable. Visitor IPs are sent to that provider, and lookups are capped at 900 per UTC day. GitHub image proxy requests may show GitHub's IP; exported reports also include an explicit direct tracking link. |
| `DOROKO_DIST` | `./dist` | Where the built dashboard (`web/`) and daemon binaries (`daemon/`) are served from; the server hashes the daemon builds once at startup, so restart it after rebuilding |
| `DOROKO_MIN_DAEMON_PROTOCOL` | the current protocol | Oldest daemon protocol the server accepts (a protocol bump already forces older daemons to update; this can only raise it further). Raise it to force every older daemon to update before it can connect (they update themselves when allowed) |
| `DOROKO_LOG_KEEP` | `5000` | Newest log entries kept per device on the server (100 to 100000) |
| `DOROKO_LOG_DAYS` | `30` | Drop synced log entries older than this many days (`0` = no age limit); pruned hourly |

Variables the device side reads (you rarely need these):

| Variable | Meaning |
|---|---|
| `DOROKO_TOKEN` | The one-time enrolment token. The install command sets it for you; it is passed in the environment, never on a command line (other local users can see those) |
| `DOROKO_UNSUPERVISED` | Set by the daemon on a copy it started itself (no system service): that copy then restarts itself after an update instead of relying on a supervisor |
| `DOROKO_TASK` | Name of the Windows scheduled task (default `DorokoDaemon`); an override exists so tests never touch the real one |
| `DOROKO_BUILD_VERSION` | Build-time version pin for a daemon binary (`bun build --define`), used by tests to make an "old" daemon |

CLI: `bun run cli user <add|passwd|reset-password|admin|unadmin|remove|totp-reset> <name>` or `bun run cli user list`.
`add` prints a one-time setup link. `admin` and `unadmin` grant or revoke dashboard administration; existing installations can promote an account with `bun run cli user admin alice`. `reset-password` prints a one-time link and revokes the user's sessions; `passwd` sets a password directly through a hidden interactive prompt.

Add a device from the dashboard: it gives a one-time command (Windows PowerShell, or `curl | sh` for Linux/macOS). Re-running the same command without a token updates the daemon.

## The device daemon and the `doroko` command

The install command shows each step as it runs, installs a single `doroko` binary, puts it on your PATH, registers a
background service, then **waits for the daemon to connect and tells you the result** (with the reason if it can't).

| Platform | Where it lives | Background service |
|---|---|---|
| Windows | `%LOCALAPPDATA%\Doroko\doroko.exe` (added to your user PATH) | Scheduled task `DorokoDaemon` at logon, run hidden by a small supervisor script that restarts the daemon after a crash |
| Linux | `~/.config/doroko/doroko`, linked as `~/.local/bin/doroko` | systemd user unit `doroko.service` (`Restart=on-failure`) |
| macOS | `~/Library/Application Support/Doroko/doroko`, linked as `~/.local/bin/doroko` | LaunchAgent `dev.doroko.daemon` (`KeepAlive`) |

```sh
doroko                   # make sure the daemon runs in the background, then show its status
doroko status [--wait S] # connection state, last error, whether the server is reachable (--json for scripts)
doroko start | stop | restart
doroko logs [-f] [-n N]  # the daemon's master log (the same log the dashboard shows)
doroko uninstall [--yes] # stop it and remove it from this machine (also removes the device from the dashboard)
doroko doctor             # checks everything that can stop a device working: config, daemon, server, credentials, version, service, PATH, git, agents, policy
```

If the daemon can't reach the server five times in a row it restarts itself with a clean network state, and `doroko status`
shows the last error. **Uninstall from the dashboard**: device page, *Uninstall from device* (the device must be online);
it removes the service, the PATH entry and all of Doroko's files and secrets on that machine. *Revoke only* just disconnects it.
Cloned repos under `~/Doroko` are never deleted.

### Versions and updates

Both ends know each other's version. The daemon says its software version and **protocol** when it connects; the server answers
with its own, plus the newest daemon it serves. Either side can be the outdated one:

- **Daemon behind the server**: the dashboard shows *Update available*, `doroko status` shows `UPDATE AVAILABLE`.
- **Daemon ahead of the server** (e.g. you updated a device but not the server): the dashboard says to update the server, and
  the daemon logs that the server is older than it.
- **The protocol is part of the version.** A device on an older protocol than the server counts as outdated even when the version numbers match, and a protocol bump is always a forced update (developers: add the new protocol to `PROTOCOL_FIRST_VERSION` in `shared/version.ts` and bump `package.json`; a test checks).
- **Too old to talk** (`DOROKO_MIN_DAEMON_PROTOCOL` on the server, or a future protocol break): the server refuses the connection
  with a clear reason, and the daemon updates itself and reconnects (unless remote updates are disabled).

Update from either side: `doroko update` on the device (`--check` only reports, exit code 10 = update available), or **Update daemon**
on the device's page. The daemon downloads the build for its platform from your server, verifies the published SHA-256, runs the new
binary once as a self-check, swaps it in, restarts and reconnects. Daemons from before protocol 2 can't self-update: re-run the install
command once (the dashboard shows it). The release version always comes from `package.json`, so bump it when you ship a new daemon.

Device-owner controls: `doroko updates --remote off` makes the device ignore server-triggered updates (the CLI still works);
`doroko updates --auto on` makes it update itself whenever the server has a newer build.
Trust model: updates are pulled from *your* server over TLS, so a compromised server could ship a bad binary; keep the server secure
(code signing of daemon builds is a planned hardening step).

## Security model

- **Invitation-only accounts.** Administrators can add, remove, and reset users in Account; the server CLI can also manage users and roles. New accounts receive a single-use password setup link that expires after 24 hours. The first account created on a fresh install is an administrator; existing installs can grant access with `bun run cli user admin <name>`. Passwords are argon2id; lockout + per-IP rate limits; constant-time login for unknown users. Removing a user revokes their sessions and devices, and the last administrator cannot be removed or demoted.
- **Sessions:** random 256-bit id, only its hash is stored; `HttpOnly` + `SameSite=Strict` + `__Host-`/`Secure` cookie on https; idle (30 min) and absolute (12 h) expiry; CSRF token + strict `Origin` check on every mutation.
- **2FA (TOTP):** seeds encrypted at rest (AES-256-GCM, key in `secret.key`), one-time-use codes (replay protected). `totp-reset` is a CLI-only recovery.
- **Headers:** strict CSP (no inline script/style), HSTS on https, no framing, no referrer.
- **Enrollment:** one-time, 15-minute tokens (hashed in DB, atomically consumed). Device secrets are 256-bit and stored hashed. The token is passed to the daemon via environment, never argv. The installer verifies the binary's SHA-256.
- **Dashboard transport:** authenticated dashboard API calls, device RPCs and live change hints share one same-origin WebSocket. The server validates each request, keeps session and CSRF checks, and audits state-changing calls before forwarding device RPCs over the daemon's persistent connection. Login, session bootstrap and logout use HTTP.
- **Daemon transport:** refuses non-https servers except loopback. Revoking a device disconnects it immediately and stops its daemon.
- **Remote desktop:** view-only screen capture is off by default and can only be enabled locally with `doroko desktop on`. An authenticated owner starts one time-limited session; it stops on disconnect, after 15 minutes, or when local access is switched off. The dashboard server relays the short SDP setup exchange, while screen frames use a DTLS-encrypted WebRTC data channel directly between the browser and device. Only STUN address discovery is configured: no TURN relay or server-side screen stream exists. STUN and the other peer can see network candidate addresses. No keyboard, mouse, clipboard, audio or recording is supported. Linux capture requires an active supported desktop session and ImageMagick.
- **Remote control is an allowlist, not a shell.** The server can only call the verbs in `shared/rpc.ts`. **Both** the server and the daemon validate every parameter; the daemon never trusts the server. There is no generic command execution.
- **File access is confined by the device owner's local policy** (`daemon/policy.ts`):
  - Workspaces must be inside the user's home (extra folders only via `doroko allow` on the device), never the home itself, never credential dirs (`.ssh`, `.aws`, `.gnupg`, agent config dirs, `AppData`, ...).
  - Paths are validated (no `..`, no absolute, no `.git`) and re-checked with `realpath` (symlink escapes blocked).
  - Secret-looking files (`.env*`, `*.pem`, `*.key`, `id_*`, `.npmrc`, ...) are hidden from trees/status and excluded from diffs; reads are refused.
- **Git is hardened:** hooks disabled, `core.fsmonitor` off, no external diff/textconv, no prompts. Repos whose *local* config could execute programs (`core.sshCommand`, `credential.helper`, filters, ...) are refused.
- **Audit trail:** every mutating call is written to the device's `daemon.log`, which syncs to the server.
- **Shared image links are the only public content.** Doroko itself is private: exports never link into the dashboard. When you export a patch report with *Link images* (the default), each image gets a link at `/s/<token>/<name>` that anyone holding it can open. To make one, the server copies the image from your device, so the link keeps working while the device is offline. The token is 192-bit and stored hashed for lookup and encrypted for display, never in plain form. Links expire after 1 day to 1 year (you choose), can be revoked one at a time or all at once, and revoking also deletes the server's copy. Only PNG, JPEG, GIF, WebP and SVG images up to 2 MiB can be shared, and an SVG with active content is refused. Responses are sent with a sandboxing CSP, `nosniff`, `no-store` and `noindex`. Every public view is logged with its time, IP address, user agent and referrer, and only you can see the log under *Shared assets*. The dashboard preview does not count as a public view. IP location estimates use ipwho.is, may be inaccurate, and are not GPS; disable them with `DOROKO_IP_GEOLOCATION=0`. Viewing is rate-limited per IP.
- **Account audit trail:** the server records, per user, sign-ins and failed sign-ins, password / 2FA / session changes, device enrolment, rename, removal and uninstall, and every state-changing device action (commits, pushes, agent runs, updates, ...). Visible only to that user under *Account → Security activity*; it never stores prompts, commit messages, tokens or file contents, and is capped at 1000 events per user.

Not yet done: code-signing of daemon binaries, per-device capability scoping, a service (boot-time) install on Windows.

## Workspaces: Files, Git and Agent

A workspace has three tabs (more can be added later).

- **Files** (the default): the project as it is now. Changed files carry their git state (M / A / ? / !) and folders that contain changes get a dot; images
  preview inline (fit or actual size, download), and a changed image shows its before and after side by side in the diff view, in a commit as well as in working changes; diff lines carry syntax colours (skipped for very large diffs); Markdown files open as a rendered preview (with the images they reference, resolved against the file's folder, and links to other files in the workspace open them) and a Source toggle that is remembered; files can be searched by name or contents; each file links to its diff and its history.
- **Git**: Fetch / Pull / Push (Publish for a new branch) with a fast-forward-only or merge pull; manage multiple remotes; add, initialize, sync, remove, restore pinned
  commits or update to the configured branch tip for submodules; changes (stage, unstage, discard, commit, commit & push when the branch tracks a remote, amend, undo last
  commit); history (whole repo or one file) with Revert, Cherry-pick, Check out, Branch here and Tag on each commit; branches (switch, merge, delete, check out remote
  branches) and tags; stashes (push with a message, apply, pop, drop). A merge, revert or cherry-pick that hits conflicts shows a banner (Resolve, Commit,
  Abort), and the **conflict resolver** shows each conflict block with *Keep current / incoming / both* or takes a whole side. The browser only ever sends
  which side to keep, never file content, so it cannot write arbitrary text into a repository. Nothing here can silently destroy work: no `reset --hard`,
  no force push, no `branch -D`.
- **Agent**: see below.

A banner across the top says so while the browser has no connection (the screen stays, and refreshes by itself when the connection is back).

The browser tab's title says where you are (`demo-app · Git · Doroko`), so several open tabs can be told apart.

Keyboard: `/` jumps to the search box and `Escape` closes the open file, diff or commit (neither fires while you are typing). In the agent message box the up and down arrows recall earlier messages (only from an empty box, so they never steal the arrow while you are editing); `Enter` sends on desktop, `Shift+Enter` adds a line, and `@` completes file names.

### Live updates

The dashboard keeps one websocket open to the server. It carries only hints (a device went online or offline, something changed in the workspace you are
looking at, a chat reply grew); the page reacts by reloading what it shows through the normal API. The device watches a workspace only while a dashboard
has it open, and the hints carry ids, never file names or content. The socket needs a session and a same-origin check, and slow timers remain as a fallback.

## Agent modes (opt-in)

The workspace **Agent** tab has two modes: full-access **Chat** and **Continuous development**. Both use Claude Code, Codex, opencode or Antigravity CLI on the
device. Agent sessions are off by default and can only be enabled on the device itself, from its own terminal: `doroko agents on` (and `doroko agents off`).
**Quick switcher:** press Ctrl+K (Cmd+K on a Mac), or tap Search in the navigation (phones included), and type to jump to a page, a device, a workspace, its Git or Agent tab, or the daemon log; inside a workspace it also finds files and folders by name. On a keyboard, `/` opens it too, and `g` then `f`, `g` or `a` jumps to a workspace's Files, Git or Agent tab (`g` then `d` goes to Devices). These single keys are ignored while you are typing in a field.

Only one agent activity can run on a device at a time. Chat and continuous development share the provider's on-demand model and effort picker.

- Conversations are threads, saved on the device (`agent-threads/` in its config folder), listed newest first, and deletable (deleting removes the
  conversation and its attached images from the device). Claude Code and opencode continue their own sessions; Codex and Antigravity get the earlier turns
  replayed as context.
- *Account → Notifications* can notify this browser when an agent finishes while Doroko is in the background (the tab title also gets a marker). It only works while Doroko is open in some tab or window, since there is no push service, and the notification never contains anything that was said.
- A button in the conversation header copies the whole thread as Markdown (your messages, the agent's text, and a one-line note per tool call; tool output is never included).
- Each finished reply ends with a small usage line (time taken, tokens in and out, and cost where the agent reports it).
- Replies stream live as text, with every tool call shown as a compact row that opens to its input and output. Markdown is rendered as real elements (never
  as HTML) with code blocks, tables and lists; links open only for http(s) and mail.
- **Images out:** every agent is told to show an image with `![caption](doroko-image:path/in/the/workspace)`; the dashboard fetches that file through the
  existing image preview (policy checked, image types only) and shows it inline. Web images in a reply are never fetched.
- **Images in:** paste, drop or attach up to three images (Antigravity cannot take them). They are shrunk in the browser, sent to the device in small pieces,
  and checked there as real png/jpeg/gif/webp by their bytes. An image that is uploaded but never sent is removed from the device after an hour.
- **Tagging files:** type `@` to complete file names from the workspace. A tagged file must be readable under the usual rules, so a secret file such as `.env`
  cannot be tagged.
- Model and effort come from the agent's own CLI on demand (*Load models*); the model chip in the composer changes it for the next message.
- **Stop or steer:** while the agent is answering, the composer has *Stop* and *Steer*. Steer interrupts the reply and sends your message at once as the
  next one: the interrupted reply is kept (marked as redirected), the agent continues its own session (Claude Code, opencode; the others get the
  conversation replayed) and is told it was redirected and that its earlier work is still in place. Steering a conversation that is not answering is
  an ordinary message.

Continuous development runs until you stop it or it reaches the configured maximum number of open patches. A run has one unified list of rich work prompts, with no separate goal field.
Each prompt can include instructions, workspace files and images; the agent randomly selects one for each iteration.
Runs also have a selected local base branch, model and effort, and a configurable maximum number of changed source-code
lines (additions plus deletions). Configuration, documentation and other non-code files do not count toward that limit.
You can cap the number of open patches; the run pauses for review at that count and resumes after you approve a patch into
a local branch or reject it. Patch comments are reworked before the agent starts another independent proposal. Rejected
patch history can be deleted. Each iteration starts from the selected branch in a disposable Git worktree and saves its
patch locally for review while the next iteration continues. The dashboard shows current work and per-session history,
including agent messages, tool calls, steps and CLI output. Every proposal must include an
explanation document. Useful diagrams, screenshots, and text or CLI output can be attached when relevant; these review
artifacts are stored separately from the source patch. A patch above the code limit cannot be approved; send it back with
a comment to request a smaller revision.
Later sessions on a patch continue from earlier ones instead of redoing them. A retry or rework continues the agent's own provider session, so the agent keeps everything it knew: Claude Code uses `--resume`, Codex `exec resume`, opencode `--session` and Antigravity `--conversation`. Codex sessions are saved, as when you run it yourself. If the CLI can no longer continue that session, a new session starts right away and the patch does not fail. Doroko also keeps the complete CLI output of every agent session on a patch, with no size limit, plus a readable log of it. It keeps every delivered revision with its explanation and the review feedback it was sent back with, and all changes a session left without delivering them (it failed, hit a limit or was paused), however large. Before the next session starts, those unfinished changes are restored in the new worktree, and the rest is copied into it as `.doroko-history-<patch>/`, with a README. The agent is told to read that folder first, reuse what was found, and not repeat work. The folder is removed before the patch is captured and is never part of it. A patch's history is stored only on the device, in the run's private folder, and is deleted when the patch is approved, rejected or deleted.
Each patch is named after what it does, taken from the title heading (`# Title`) of its `explanation.md` (not from the prompt that started it). Images the agent saves are shown inline where `explanation.md` embeds them with `![caption](file.svg)`. The launch page leads with the review queue, then the runs, then a guided three-step setup; the review page has Overview, Changes and Activity tabs, a unified diff on phones (split on wide screens), and a bottom action bar on phones. On a phone, an open patch or conversation takes the whole screen: the app and workspace bars step aside, and its own Back link returns to the list.
- **Overview:** its sections fold away (the explanation, changed files, images, notes, line comments, earlier feedback), and the page remembers which ones you closed.
- **Changes:** every file is on one page in its own folding section with a sticky header. A *Viewed* checkbox folds a file and counts it toward "*n* of *m* viewed"; the mark clears by itself if that file's changes are different in a later revision. Files are marked *new* or *changed* since the previous revision, and *Since rev N* hides the rest. Large files start folded. *Expand all* and *Collapse all* are in the toolbar. Each file's ⋯ menu can copy its path or its diff, open the workspace's current file in Files, edit the file, or drop the patch's changes to it.
- **Revisions:** *Rev N of M* switches between revisions; an older one is read-only.
- **Editing by hand:** a file opens as the patch leaves it, in a full-screen editor (Tab indents like the file does, Ctrl/Cmd+S saves). Saving, or dropping a file's changes, makes a new revision marked *Edited by you*, ready to review, approve or send back. The device builds it in a private git index from the base commit plus the patch, so your working tree and staging area are never touched. Explanation, attachments and line comments carry over. Files up to 2 MiB, text only. The next rework starts from your revision.
- **Export:** copy as Markdown, or as formatted text for docs, wikis, chat and email; download a .zip (Markdown, image files and the .patch), a single .md or the .patch; print or save as PDF; share to another app. Images go out as public links (see *Security model*) unless you choose to embed them.

Approved patches are committed as *Doroko Agent <jaysmito101@gmail.com>*, with `Co-authored-by` trailers for the workspace's active git user (its `user.name` and `user.email`) and for Doroko.
Approval creates a local branch and commit from the patch's base snapshot; it never pushes. If an iteration fails in a way that usually passes by itself (the provider is overloaded or returns a server error, or the network drops), it is started again automatically after 30 seconds, 2 minutes and then 5 minutes before the run stops with an error. If the provider reports exhausted quota, the task waits, checks its
usage at the reported reset time when available (otherwise every five minutes), and continues when capacity returns. Runs can be paused, resumed or stopped from the dashboard.

*Workspace notes* stores multiple project-specific notes on the device. Chat, continuous development and single agent runs include them in every prompt for
that workspace. Notes can be edited or removed from the Agent tab.

### The Doroko bridge (agents talking back)

Every agent Doroko starts (chat, single runs, continuous development) gets a private connection back to Doroko: a small HTTP API the daemon serves on
`127.0.0.1` at a random port. Its address and a per-reply token are in the agent's environment (`DOROKO_BRIDGE_URL`, `DOROKO_BRIDGE_TOKEN`), and a few
lines are added to the agent's instructions naming what is available. Claude Code (`--mcp-config`) and opencode (`mcp` config) also get it as an MCP server
named `doroko` (streamable HTTP, JSON responses), so the same functions appear as native tools.

The documentation is split into small linked skills, so an agent reads only what it needs: `GET /skill` is the root skill (how to call the bridge and an
index of topics, each with its endpoints and key rule), `GET /skill/<topic>` is one topic (when to use it and when not, endpoints and their MCP tool names,
inputs, answer, the enforced rules, examples), `GET /skill/tools/<name>` documents one of your tools, and `GET /skill.json` is the same catalog for programs.
The rules are written from the same limits the bridge enforces (`daemon/bridgedocs.ts`), every API answer carries a `Link: </skill/<topic>>; rel="describedby"`
header, errors include `"skill": "/skill/<topic>"`, and each MCP tool's description ends with its rules and the `doroko_guide` topic to read.

| Endpoint | MCP tool | What it does |
|---|---|---|
| `POST /ask`, `GET /ask/<id>` | `doroko_ask`, `doroko_ask_wait` | A question card with buttons and/or a text box in the conversation (and the inbox). The call long-polls ~100 s at a time until answered, expired or cancelled. Chat only. |
| `POST /notify` | `doroko_notify` | A notice in the reply, the inbox, and a browser notification |
| `POST /progress` | `doroko_progress` | One live progress bar per reply |
| `POST/GET /schedules`, `DELETE /schedules/<id>` | `doroko_schedule`, `doroko_schedules`, `doroko_schedule_cancel` | The agent books its own follow-up run (continuing the conversation, or a new one; once or every N minutes) |
| `GET /tools`, `POST /tools/<name>` | the tool's own name | Tools the person defined (below) |
| `GET /skills`, `GET /skills/<name>` | `doroko_skill` | Markdown skills the person wrote |
| `GET /skill`, `GET /skill/<topic>`, `GET /skill.json` | `doroko_guide` | The bridge's own linked skills (see above) |
| `GET /context` | `doroko_context` | Device, workspace, working folder, conversation, notes |

**Tools, skills and schedules** are managed per device on *Device → Agent tools* (`#/d/<id>/tools`), or through the API (`POST /api/devices/<id>/rpc`
with `tools.list|save|delete|run`, `schedule.list|save|delete|run`, `chat.answer`). A tool is a **script** (an argv with `{{input}}` placeholders, run
without a shell in the workspace folder, inputs also as JSON on stdin), a **web request** (https, or http on loopback; saved header values such as API keys
are added by the device and never returned to the dashboard or shown to the agent), or a **skill** (markdown instructions). Tools can be limited to one
workspace. Schedules run on the device whether or not a dashboard is open, wait and retry while the agent is busy, and never run while agent sessions
are off or the device is read-only. **Inbox** (in the navigation) collects questions, notifications and schedule failures from every device (kept on the
server for 30 days, newest 200 per user); browser notifications for them are generic and never contain what the agent wrote.

Security: the bridge listens on loopback only, refuses requests carrying an `Origin`/`Sec-Fetch-Site` header (browsers) or a foreign `Host` (DNS rebinding),
caps bodies at 64 KB, rate limits each session, and caps questions, notices and schedules per reply. A token works only while the reply that received it
runs; it is never on a command line or in the prompt (the Claude MCP config holding it is a 0600 file removed when the reply ends). An agent already has
full CLI access, so the bridge gives it nothing new on the device; secret tool headers hide a key from the conversation, not from a determined agent that
reads the daemon's config folder. Inbox notices need protocol 17 on both ends.

## Device-owner controls (the `doroko` CLI)

What the dashboard can browse and change directly is decided on that machine, never from the dashboard. Agent CLI sessions use full provider permissions after being enabled. These commands edit the local
`policy.json` (atomic write, owner-only; the daemon re-reads it on every request, so changes apply immediately, no restart):

```sh
doroko allow D:\code          # let the dashboard browse/add workspaces in a folder or drive outside your home
doroko allow --list          # what is allowed (home is always allowed)
doroko disallow D:\code       # take it back
doroko deny ~/private        # hide a folder even though it is inside an allowed one (undeny to undo)
doroko readonly on|off       # the dashboard can look but not change anything on this device
doroko network on|off        # block/allow git fetch, pull, push, clone and network-backed submodules from the dashboard
doroko agents on|off         # agent sessions with full CLI permissions
doroko desktop on|off        # allow/disable view-only remote screen sharing (default off)
doroko updates --remote on|off --auto on|off
doroko policy                # everything above in one view
doroko policy keys           # every setting; then: policy get <key> | policy set <key> on|off | policy reset
```

`readonly on` blocks every call that changes something (stage, commit, checkout, merge, stash, workspaces, agent runs, continuous development, workspace notes, uninstall); reading
code, diffs and history keeps working. `network off` blocks anything that talks to a remote while local git keeps working.
`policy set` only accepts known keys and values, so a typo can never silently do nothing.

Credential and system folders (`.ssh`, `.aws`, `.gnupg`, agent config dirs, `AppData`, ...) can never be browsed directly through
the dashboard, and secret-looking files stay hidden in its file browser. Full-access agent CLIs are not limited by those dashboard
file-browser rules. Allowing a whole drive works but prints a warning.

- Chat and single agent runs use each CLI's full-access mode, without permission prompts or command sandboxes. Chat runs in the selected workspace and can edit its files directly.
- Continuous development also uses full CLI permissions, but each proposal runs in a disposable worktree. Its changes stay in the review patch until you approve them into a local branch; the CLI does not create branches, commit or push as part of proposal work.
- Prompts are sent on stdin, never on a command line. The agent gets the same environment as a terminal you open yourself (the daemon's environment refreshed with your current user and system variables on Windows, or your login shell's variables on macOS and Linux, so tools installed after the daemon started are found); only Doroko's own `DOROKO_*` settings are removed. There is no turn limit and no output limit (an agent may print as much as it needs; only the newest part is kept for display), a provider run has no time limit (it works as long as it needs; stop it from the dashboard), and only one agent activity runs on the device at a time.
- Repository agent configuration, hooks, plugins and MCP servers are loaded by the provider CLI with its full permissions.
- Starting and stopping runs is written to the device log (the prompt text is not).
Antigravity CLI sessions use its `--dangerously-skip-permissions` mode and disable the terminal sandbox. Its credential and browser-profile
folders (`~/.gemini`, `~/.antigravity`) remain protected from dashboard file access. The device page can refresh usage/quota from each installed
CLI; Antigravity, Claude Code and Codex show model/account quota windows when available, while opencode reports local usage for the last seven days.

## Log viewer

Each device's daemon log is synced to the server, so it can be read while the device is offline. Open it from the device page (*Open full
log*): filter by level (with counts), search with highlighting, live tail that pins to the newest entry and pauses when you scroll up, load
older entries, wrap or one-line view, copy and download. The same log is on the device: `doroko logs [-f] [-n N]`.

The log is shown one bounded page at a time (Older / Newer / Back to live, with a "201-400 of 4,980" readout), so it stays light however large it
gets; the server keeps only the newest entries (`DOROKO_LOG_KEEP`) and drops very old ones (`DOROKO_LOG_DAYS`). **Clear** (trash icon) deletes the
server's copy, everything or only entries older than N days, and the server remembers how far the log went so a reconnecting device does not send
cleared entries again. The device's own file is cleared with `doroko logs --clear`.

## Dev

`bun run dev` (build web + watch server), `bun run typecheck`, `bun scripts/e2e.ts` (hermetic end-to-end test: real server + daemon + throwaway repo).
`bun scripts/make-icons.ts` regenerates the PNG app icons (`web/icon-*.png`, `apple-touch-icon.png`) from `web/icon.svg`; it needs the same optional `puppeteer-core` and a Chrome/Edge. The icons are committed, so you only run it if you change the SVG.
`bun run ui-check` drives the dashboard in a real browser at phone and desktop sizes (chat, git buttons, code viewer, keyboard, accessibility) against a throwaway server, device and fake agent. It is optional: it needs `bun add -d puppeteer-core` and Chrome, Edge or Chromium (or `CHROME_PATH`), and otherwise prints that it was skipped.
