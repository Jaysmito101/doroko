# Doroko reference

Self-hosted agent organizer: a small Bun + TypeScript server with a mobile-first dashboard, and a daemon that runs on each of your machines and keeps a live connection to the server.

From the dashboard you can browse devices, detect installed coding agents (Claude Code, Codex, opencode, Antigravity CLI), view CLI usage/quota, add folders/clone repos, manage git (status, stage, commit, branches, merge, stash, tags, conflict resolution, fetch/pull/push), view diffs, code and images, chat with a full-access agent, and run continuous development that produces reviewable patches.

## Run

```sh
bun install
bun run build                       # dashboard + daemon for all platforms (works from any host OS)
export DOROKO_PUBLIC_URL=https://doroko.example.com   # https required unless localhost
export DOROKO_TRUST_PROXY=1         # when behind a TLS reverse proxy
bun run start
```

Choose **Create new account** to generate a cryptographic identity. Expand **Save recovery code and file** before reloading to back it up. Anyone who can reach the server can create an independent identity. Restrict network access for a private installation.

To add a browser, open **Account → Account key → Show QR code** on an owner browser. On the new browser’s sign-in page at the same Doroko site, select **Scan QR code** and allow camera access. You can also use **Copy browser pairing link** and open that link in the new browser. Select **Pair this browser**, then **Review request** on the owner browser and enter the six-digit code shown on the new browser.

Recovery grants full owner authority. Signing out clears local identity keys and disconnects tabs in that browser. Check first that you can get back in (see below). To deny a browser future access, revoke its key under Account.

### Getting your account back

The server has no copy of your account. Every device and trusted browser keeps an encrypted **recovery copy**, which only your recovery code opens. Without a trusted browser:

1. On any of your devices, run `doroko account recover`. It prints a code that works once, for ten minutes.
2. In the new browser, open `/#recover` and enter that code, then your recovery code. Type the recovery code only there, never on a device.

With public relays on (see *Finding devices*), the code is longer (5 groups of 4) and the device also hands the copy over through them, so keep the command running until it says a browser took it. `doroko account recover --relays` does that with relays off, for a device that cannot reach the server. The new browser still signs in at the server.

`doroko account recover --file [path]` saves the copy as a file instead, and so does **Account → Account key → Save recovery file**. Choose **From a file** in the new browser to use it. Keep the file and the recovery code apart. Without a trusted browser, a device or a file, the account is gone, so save the file while fewer than two devices have the copy.

A server upgraded from before 0.5.16 may still have its old copy, which opens with the recovery code alone. Once your devices have the copy, delete the server's under **Account → Account key**.

### In your code editor

```sh
doroko vscode             # let editors connect, install the extension, and approve the editor
doroko vscode on          # the same without waiting for an editor to approve
doroko vscode list        # which editors are approved
doroko vscode remove 1    # one of them can no longer connect
doroko vscode off         # no editor can connect; takes the extension away again
```

- **Approve it once:** press *Connect* in the editor's side bar. It and Doroko show the same code; approve it in the terminal, or under **Code editors** on the device's page in Doroko.
- **Updates:** the extension is part of the Doroko program, so the release signature covers it and it always fits. When Doroko is updated it installs the new one where you had it, and the editor asks to reload its window. If you removed the extension in the editor, it stays away.
- **What it may do:** use the chats, channels and boards on that device, add the open folder as a workspace, and have agents work, which they do with full access as always. Not your account, settings, terminal, screen, secrets, or other devices. Deleting chats, forms, plans, reviews and secrets are left to the browser.
- **Suggestions:** `Ctrl+Alt+Space` suggests code at the cursor; it can also suggest while you type (off until you choose it). It adds at the cursor, up to the number of lines you set (20, at most 300), and suggests changes in other lines of the file, such as the places that use a name you just changed: `Tab` takes one and shows the next, `Escape` drops them. One of your coding agents writes them, by default Codex with a small model, or else Claude Code with Haiku. It runs without tools, without your MCP servers, hooks and instructions, in an empty folder, and keeps no session. A helper waits ready for a few minutes, so an answer takes about a second. OpenCode and Antigravity work too, more slowly. Everything is set on the **Suggestions** page in the side bar or under `doroko.suggestions.*`; a project cannot change these settings. They count towards your plan, and show as **Code editor** in the usage graph.
- **Commit messages:** the button above the message box in Source Control. It sees the staged changes (or all, if nothing is staged), up to 30 earlier messages without names and addresses, and the beginnings of the last three commits. `doroko.commit.rules` holds your own rules.
- **What is sent:** the **Suggestions** page shows each request to the letter. Files that may hold secrets, files Git ignores, and folders that are not in Doroko are refused on the device itself. A secret written in the middle of ordinary code is not recognized.
- **How it connects:** over a named pipe (Windows) or socket file (macOS, Linux) of your own user, which no web page or other computer can reach. Its name is new at each start and kept in Doroko's private folder. Both sides prove they have their key each time. It is off until you turn it on. Like everything on a computer, it does not protect you from a malicious program that runs as you.
- **Remote SSH, WSL and containers:** the extension runs where the folder is, and uses the Doroko there. Run `doroko vscode on` there and install the `.vsix` in that window.
- Each [release](https://github.com/Jaysmito101/doroko/releases) has `doroko-vscode.vsix` too, for *Extensions → … → Install from VSIX*. `bun run build:vscode` makes it from source.

### Backup and restore

A backup holds everything Doroko keeps on a device: chats, channels and their cards, agents with their homes, notes, schedules, uploads, permissions and settings.

- **All devices at once:** **Account → Backup → Back up devices** saves one encrypted file. Each device encrypts its own part, and neither the server nor the other devices can open it. Devices that are offline are not in it, and the sheet says so.
- **One device, with its keys:** run `doroko backup` on it. Only this one can bring a device back as itself on another computer.

```sh
doroko backup [file]                    # asks for a password, or makes one
doroko restore <file>                   # asks before it changes anything
doroko restore <file> --list            # which devices are in it
doroko restore <file> --device <name>   # one of several; without it, the part of this device
doroko restore <file> --keys            # also take over the keys in the backup (the old device must not run Doroko any more)
```

Both take `--password-file <file>` for scripts, and `restore` takes `--yes`.

- **Keep the password.** Nobody can open the file without it.
- **Restoring happens only on the device,** never from the browser. The whole file is checked first. What was there before is kept in `before-restore-…` folders, which you can delete later.
- A device that is already in your account **keeps its own keys** and its list of removed browsers and devices, so an old backup does not let a removed one back in. Settings your devices share are merged, and newer changes stay.
- On a new computer, a backup from the browser needs the device added first (**Devices → Add device**). A backup with keys works by itself.
- **Not in it:** your repositories, the working copies of cards (so commit what matters in them), `node_modules` in agents' homes, logs, and what the coding agents keep themselves, such as `~/.claude` and `~/.codex`.
- To not let browsers make backups of a device, run `doroko policy set backup.remote off` there.

### Starting fresh

Password accounts cannot be migrated. A new identity has its own browsers and devices. To replace a saved identity, sign out and choose **Create new account**.

For each previously paired machine, stop the daemon with `doroko stop`, run `doroko account reset` locally, then run the new dashboard's **Add device** install command and complete pairing.

Chats, agents, tasks and workspaces stay on the device, and so do the settings your devices share: their names, groups and favourites, TURN relays, quiet hours, chat rules and what you have read. The device takes them along to the new account. What only the old account's browsers can open or use starts fresh: GitHub connections, notifications and alerts when Doroko is closed, and how devices are found, whose secret those browsers know. A device removed from its account gets a new key when it is added again, so its name, group and favourite do not follow. If a device goes to **someone else's** account, use `doroko account reset --forget` (after `doroko stop`), or they get your TURN passwords too. `doroko uninstall` deletes everything.

The server leaves `doroko.db` untouched. Sessions and devices reference the full SHA-256 fingerprint of the lowercase hex root public key. There is no separate users table.

| Env | Default | Notes |
|---|---|---|
| `DOROKO_PUBLIC_URL` | `http://localhost:8787` | Must be `https://` unless localhost; also the allowed `Origin`/`Host` |
| `DOROKO_PORT` / `PORT` | `8787` | |
| `DOROKO_HOST` | `127.0.0.1` | Binds loopback; put a TLS proxy in front |
| `DOROKO_DATA` | `./data` | Release counter and packed downloads, and the SQLite DB of a server from before 0.5.16. Keep **outside** the repo/deploy dir |
| `DOROKO_TRUST_PROXY` | off | Trust visitor IP headers from the reverse proxy (`CF-Connecting-IP`, `True-Client-IP`, `X-Real-IP`, or rightmost `X-Forwarded-For`). Enable only when the app can only be reached through your trusted proxy; otherwise clients can spoof these headers. |
| `DOROKO_DIST` | `./dist` | Where the built dashboard (`web/`) and daemon binaries (`daemon/`) are served from; the server hashes the daemon builds once at startup, so restart it after rebuilding |
| `DOROKO_MIN_DAEMON_PROTOCOL` | the current protocol | Oldest daemon protocol the server accepts (a protocol bump already requires older daemons to update; this can only raise it further). Raise it to keep every older daemon out until its update is approved |
| `DOROKO_RELAY` | on | Lets accounts turn on *Account → Relay → Doroko server*, which forwards their sealed channels when no direct path exists (off for every account until its owner turns it on). Set to `0` to never relay |
| `DOROKO_UMAMI_URL`, `DOROKO_UMAMI_WEBSITE` | off | Usage statistics in your own [Umami](https://umami.is): its `https://` address (without `/script.js`) and the website ID. See [Usage statistics](#usage-statistics) |

Variables the device side reads (you rarely need these):

| Variable | Meaning |
|---|---|
| `DOROKO_TOKEN` | The one-time enrolment token. The install command sets it for you; it is passed in the environment, never on a command line (other local users can see those) |
| `DOROKO_UNSUPERVISED` | Set by the daemon on a copy it started itself (no system service): that copy then restarts itself after an update instead of relying on a supervisor |
| `DOROKO_TASK` | Name of the Windows scheduled task (default `DorokoDaemon`); an override exists so tests never touch the real one |
| `DOROKO_BUILD_VERSION` | Build-time version pin for a daemon binary (`bun build --define`), used by tests to make an "old" daemon |


Add a device from the dashboard: it gives a one-time command (Windows PowerShell, or `curl | sh` for Linux/macOS). On an enrolled device the installer leaves the binary in place. Use the device page to approve updates.

See [SECURITY.md](../SECURITY.md) for Ed25519 release signing keys, out-of-band fingerprints, key rotation/revocation, and hardening details.

### Usage statistics

Off unless both variables above are set. The dashboard tells the Doroko server which page was opened or which feature was used, and the server
passes it on to Umami together with sign-ins and devices added or connected (once a day each). Umami's script is not loaded: no
outside code runs in the page that holds an account's keys.

- **Who:** each account is one Umami session, whose distinct ID is the first 16 characters of the account ID (shown on the Account page).
- **Sent:** the page or feature name, which agent CLI was messaged, the browser, screen size, language, a device's system and version, and the
  IP address, which Umami uses for an approximate location.
- **Never sent:** names of people, devices or projects, messages, file names, code, or addresses with IDs in them. `shared/usage.ts` lists every
  name a browser can report, and the server refuses anything else.
- People see on their Account page that the server keeps these statistics and where.

**The static version** has no server, so the page tells Umami itself, still without its script: only that one address is added to what the page may
reach. It sends the page or feature name, also what is clicked before signing in (Open Doroko, Source code, Create new account, the sample tried), screen size and language, and Umami sees the IP address and browser. No account ID, device or cookie is
sent, and nothing at all when the browser has Do Not Track or Global Privacy Control on. Set the two variables for the build.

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
- **The protocol is part of the version.** A device on an older protocol than the server counts as outdated even when the version numbers match, and a protocol bump keeps it out until it is updated (developers: add the new protocol to `PROTOCOL_FIRST_VERSION` in `shared/version.ts` and bump `package.json`; a test checks).
- **Must update first** (an older protocol, `DOROKO_MIN_DAEMON_PROTOCOL` on the server, or a build that is not properly signed): the server
  lets the device in for one thing only. Your browser can reach it to approve its update; it cannot be used, and your other devices do not reach it through the server. The
  dashboard shows *Approve update* for it; once you approve, the daemon updates itself and reconnects.
- **Too old even for that** (before protocol 51, daemon 0.4.65): the server turns it away. Run `doroko uninstall` on it and add it again.

Approve updates on the device page in a trusted browser. An offline device installs the approved release once it is back and Doroko is open in that browser.
The daemon verifies both signatures before downloading, checks the binary's SHA-256 and size, runs a self-check, then swaps it in and restarts.

- `doroko update` prints a link and request ID. Open the link in a trusted browser, match the ID, and approve within 10 minutes.
  The command asks through the daemon running beside it, so Doroko has to be running on the device (`doroko start`).
  Ctrl+C cancels the wait. Each run needs a fresh approval, including `doroko update --force` for a reinstall.
- `doroko update --check` only reports availability (exit code 10 when an update is available).
- `doroko updates --remote off` blocks dashboard-initiated installs. You can still start a request from the CLI and approve it in the browser.
- Pair the device with your account key before updating. Legacy settings for unattended or unsigned updates have no effect.
- In a terminal of a daemon before 0.5.19, `doroko update` cannot ask for approval any more. Approve that update on the device page.

Every daemon update needs **both** a valid Ed25519 release signature **and** an approval of exactly that release for that
device, signed by one of the account's trusted browsers (`shared/updateapproval.ts`). The browser hands the approval to the device over
their encrypted channel. For a device that is switched off, the browser keeps it and sends it once the device is back and Doroko is open there.
A device that must update first and `doroko update` waiting in a terminal get theirs the same way. The server only introduces the two, as for
every connection: it never receives an approval or hears that a command waits for one. The device checks every approval itself, so a
compromised server cannot push a build, even with the signing key. It also serves the dashboard's code, though, so tampered dashboard code
in a trusted browser could sign an approval: keep the release signing key off the server to close that (see SECURITY.md). Check with
`bun scripts/update-check.ts`.

## Security model

- **Browser authentication** uses a registered Ed25519 browser key. The dashboard signs a fresh socket challenge and its key exchange offer. Direct authenticated HTTP requests sign a single-use challenge, origin, method, path, query and body digest. The browser shows the credential its account root signed when it signs in or opens the socket; the server checks that signature and looks up no list of browsers. On every request it checks the account's list of removed keys, which it holds only while it runs.
- **Headers:** strict CSP (no inline script/style), HSTS on https, no framing, no referrer.
- **What the server stores:** nothing about accounts, and a new server makes no database. The recovery copy, which browsers and devices belong to an account, which were removed, and the choice about the server relay are kept by the devices, which share them with each other, and by the trusted browsers. While it runs, the server remembers in memory who is connected, credentials it saw lately, the account's post-quantum public key and the newest list of removed keys. A recovery copy on its way from a device to a new browser waits there for ten minutes at most, sealed with a code the server never sees. After a restart it knows no list until a device or browser of the account connects and brings it: until then a removed browser could sign in to the server and see which devices are online, but no device lets it in. A database from before 0.5.16 is read so nobody has to pair again. Nothing is added to it, and its owner deletes what it has of an account under Account → Account key.
- **Enrollment:** one-time, 15-minute tokens (hashed, in memory, so a server restart voids them). A device makes its own ID and key and proves the key over a challenge; there is no device password. Until a trusted browser authorizes it, it is a guest that can only be paired, for a day after it last connected. The token is passed to the daemon via environment, never argv. The installer verifies the binary's SHA-256.
- **Dashboard transport:** account APIs, live change hints and connection setup use one same-origin WebSocket that requires a post-quantum encrypted session. Device requests do not go through the server: the tab opens a direct WebRTC DataChannel to each device, set up inside a second, device-authenticated post-quantum E2E session (a device the tab is already connected to passes that setup on, or else the server; either relays it as ciphertext and never sees the SDP or ICE candidates), and every request and reply is encrypted again with the channel's own key on top of DTLS. Current daemons refuse requests over the relayed session other than that setup. When no direct path exists, a TURN relay the account owner set up (Account → Relay) carries the encrypted packets. With none, the owner can let the Doroko server carry them (same place, off by default): it forwards frames sealed with keys it never has, only between ends of that account, within a traffic budget, and learns which ends talk, when and how much. Video and remote desktop need a direct path or TURN. Channels keep themselves alive, reconnect with backoff, and request ids let a request cut off by a dropped connection be sent again without running twice.
- **Account key:** a required Ed25519 root per identity (Account → Account key) makes access cryptographic instead of database-based. The root's private half lives only in browsers the owner trusted (as a non-extractable key) and, encrypted with the recovery code, in the recovery copy that browsers and devices keep. The root signs that copy, so nobody can swap in another, and a credential for each trusted browser and each authorized device. A device that pinned its account's root accepts a session (requests, shell, remote browser, desktop) only from a browser presenting a credential under that root and signing that session's key offer; another account's browser, or the server, is refused. Once pinned, the server itself may only call what its own features need (session setup, device-to-device relays, the agent queue and handovers). A browser of an account with a root accepts only devices that present a credential under it. Revocations are signed by the root and reach devices immediately (online), from each other, or with the next trusted browser's session. A list that leaves out a key removed before is refused. Removing a device needs a browser that holds the account key. The root of a device can only be changed on the device: `doroko account reset`. Offline chat-list summaries are AES-GCM encrypted in browser storage and replaced by fresh device results when the device is online.
- **Post-quantum signatures:** beside its Ed25519 root the account has an independent ML-DSA-65 root. Browser and device credentials name an ML-DSA key, and the browser-device handshake, device-to-device channels, revocations, the inbox key and update approvals are signed with both kinds of key. Once a browser or device knows the account's post-quantum root it refuses Ed25519 alone. New accounts have this from the start; older ones turn it on in *Account → Account key* with the recovery code, after which other browsers need approving again and devices are upgraded from that browser. Browsers cannot hold ML-DSA keys as non-extractable, so those are stored encrypted and are in page memory while signing; the Ed25519 half stays non-extractable. Still Ed25519 only: signing in to the server (which gives no access to devices), release signatures (installing also needs a browser's approval, which is signed with both), and LAN discovery beacons.
- **Daemon transport:** refuses non-https servers except loopback. Revoking a device disconnects it immediately and stops its daemon. A device that is off finds out when it next connects. To use it again, add it like a new one: it takes a new key. `doroko uninstall` tells the owner's other devices with a statement signed by the leaving device, and the next browser that holds the account key takes its key out.
- **Remote desktop:** view-only screen capture is off by default and can only be enabled locally with `doroko desktop on`. An authenticated owner starts one time-limited session; it stops on disconnect, after 15 minutes, or when local access is switched off. The dashboard server relays the short SDP setup exchange, while screen frames use a DTLS-encrypted WebRTC data channel directly between the browser and device. Only STUN address discovery is used for the desktop: no relay or server-side screen stream exists. STUN and the other peer can see network candidate addresses. No keyboard, mouse, clipboard, audio or recording is supported. Linux capture requires an active supported desktop session and ImageMagick.
- **Remote control is an allowlist, not a shell.** The server can only call the verbs in `shared/rpc.ts`. **Both** the server and the daemon validate every parameter; the daemon never trusts the server. There is no generic command execution.
- **File access is confined by the device owner's local policy** (`daemon/policy.ts`):
  - Workspaces must be inside the user's home (extra folders only via `doroko allow` on the device), never the home itself, never credential dirs (`.ssh`, `.aws`, `.gnupg`, agent config dirs, `AppData`, ...).
  - Paths are validated (no `..`, no absolute, no `.git`) and re-checked with `realpath` (symlink escapes blocked).
  - Secret-looking files (`.env*`, `*.pem`, `*.key`, `id_*`, `.npmrc`, ...) are hidden from trees/status and excluded from diffs; reads are refused.
- **Git is hardened:** hooks disabled, `core.fsmonitor` off, no external diff/textconv, no prompts. Repos whose *local* config could execute programs (`core.sshCommand`, `credential.helper`, filters, ...) are refused.
- **Audit trail:** every mutating call is written to the device's `daemon.log`, which stays on that device.
- **Nothing is public.** Doroko makes no public links and exports never link into the dashboard: images go into an exported report themselves. Pull request descriptions leave them out, because GitHub does not show embedded images.
- **Security activity:** each device keeps its own record (`activity.jsonl`, at most 1000 entries): browsers and devices that connected or were refused, remote sessions, revocations, changed keys, updates and TURN changes. The server keeps none. *Account → Security activity* reads it from the devices that are online, over their encrypted channels, and it cannot be cleared from the dashboard. What happens before a device is reached (a sign-in to the server, an install command) is not in it; the server's own log for its operator has addresses and device IDs of connections.
- **TURN relays** (*Account → Relay*) are settings the devices share with each other; the server never gets them. A browser is never sent a shared secret: a device makes it a credential that lasts 7 days, renewed when it connects. For a TURN key of **Cloudflare's**, devices keep its API token and ask `rtc.live.cloudflare.com` for credentials, which last 2 days at most: a browser not opened for longer needs one direct connection before that relay works in it again. Each browser keeps its working credentials encrypted, because it needs them before it reaches a device, and a newly approved browser gets them from the one that approved it. Removing a browser does not cancel a credential it already has; change the relay's password or secret for that, or delete the TURN key at Cloudflare.
- **Public relays** (*Account → Finding devices*) are off until turned on. They are Nostr relays run by others, and only carry the setup of a connection. Your devices share a random 256-bit secret with your trusted browsers. The label a device listens under is an HMAC of it that changes every hour, each message is sealed with AES-256-GCM and padded, and carries a throwaway signature that Doroko never relies on. A relay sees the IP addresses that connect to it, when, and roughly how much. It can drop messages, so all the listed ones are used at once. The usual handshake inside, with ML-KEM-768 and your account's signatures, decides who gets in, so a leaked secret does not open a device. Removing a browser or device makes a new secret. Because you choose the relays, the dashboard's content security policy lets it open any `wss:` address.

Not yet done: operating-system code signing of daemon binaries, per-device capability scoping, a service (boot-time) install on Windows.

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

### Without the server

Devices of an account keep one channel to each other, found over the local network, through devices already connected, and only then through the server (or public relays, if turned on).
Settings, agents, notifications and each device's (sealed) list of chats go over those channels the moment they change. So does the list of
devices itself: the name, group and favorite you give one, and its system, version and when it was last up, which each device signs and
repeats every few minutes. The server only keeps what it needs to let a device in and update it: its enrolment name, key, system and version.
A name you gave a device works in commands too, unless another device already goes by it.

#### Finding devices

A browser and a device, or two devices, have to be introduced before they can connect. Under *Account → Finding devices* you choose who does that,
for all your devices at once:

- **Server only** (the default): the Doroko server. No relay is ever contacted.
- **Relays first**: the listed public relays. The server is asked as well when none of them brings an answer within 2.5 seconds.
- **Server first**: the other way round.

A device that is already connected always comes before both. The list starts with four public Nostr relays and holds up to six; you can add your own.
**Test** sends a message from this browser and back. The device page says what introduced the two, such as *Met through nos.lol*. The list of
devices goes by both: with relays on, a device is online when the server has it or when it answers through a relay. Pairing browsers and signing in
still need the server, unless you use the static version below. A relay that was down is tried again after at most about 6 minutes.

Traffic is peer to peer whenever there is a path. A relay (your TURN server, or the Doroko server if you turned it on) is used only while there is
none; the top bar then says *Via server relay* or *Via TURN relay*, as do the device page and the network map. Doroko keeps looking for a direct
path (after 20 seconds, then less often, at least every 5 minutes) and moves over when it finds one, except while a remote shell is open on that
device. With both relays on, the one that answers faster is used. When the server cannot be reached:

- an open dashboard keeps working with every device it is connected to, and reaches others through them;
- a dashboard opened again starts from this browser's own copy: the app, the device list, chats and calendars it has seen. With public relays on
  it finds your devices through them. Without, it can connect to them again when the server is back;
- anything that belongs to the server waits: pairing browsers, install commands, account changes.

#### When something is removed while others are off

Removing a browser or device makes a new secret for the relays. A device that was off, or a browser that was closed, still has the old one. For
those, each pair of devices has a second secret worked out from their own keys, and each device gives every browser one of its own while they are
connected. A device listens under it only for those that may have missed the change, for up to 180 days for a browser, and never for one that was
removed. It is tried last, and only sets up a connection: the signed list of removed keys and the new secret come over that. Settings from a
device that is on the list, or has not heard of it yet, do not change how the others are found.

Both sides need 0.5.22 or newer before the removal, and a relay in common: the relays in use when the two last met are tried as well.

#### Without a server

A device does not have to use the server. **Devices → Add device → Add it without the server** shows a command for it, and `doroko setup <account code>` does
the same where Doroko is already installed. The device prints a one-time code (5 groups of 4, good for 10 minutes) to enter in the browser; the two then
meet through public relays, and each proves to the other that it knows the code. If you already have devices, relays must be on first.

```sh
doroko setup <account code>     # add this device to an account without a server (--relay wss://… for relays of your own)
doroko server                   # which server this device uses, if any
doroko server https://…         # use one from now on
doroko server off               # stop; it is then found through relays, which must be on
```

**The static version** is the same dashboard as plain files, for any web host: `bun run build:static` puts it in `dist/static`, and it works in a folder of a
site too. Your account is then only in your browsers and on your devices. It differs from the server version:

| | With a server | Static |
|---|---|---|
| Chats, files, Git, shell, agents, calendar, notifications | Yes | Yes |
| Finding devices | Server, relays or both | Relays only |
| Another browser | QR code, link or recovery | `doroko account recover --relays` on a device, and your recovery code |
| When no direct path exists | Doroko server's relay or your TURN relay | Your TURN relay |
| Installing and updating devices | From the server | From your GitHub Releases |
| Usage statistics | Optional, per account | Optional, anonymous |

The recovery file alone brings back the account there, but not where the devices are, so use a device when one still runs.

**On a device itself:** every daemon carries the static version and can serve it to browsers on the same device. It is off until its owner turns it on
there, and the dashboard cannot.

```sh
doroko web                      # serve it at http://127.0.0.1:27470 and open it (on: without opening it)
doroko web --port 28000         # at another port, which is another address to the browser
doroko web off
```

- The browser keeps your key for that address alone: choose *Use recovery code* there once, and run `doroko account recover --relays` on the device.
- It finds devices through relays, like any static copy, so relays have to be on and it needs the internet to reach them.
- It is always the version of the daemon, and is updated with it, by the same signed release. Devices added from it look for updates where this one does.
- It only answers requests for `127.0.0.1` at its own port, with files. Nothing on the device can be read through it.
- `doroko web` opens the browser only once the daemon proved to be the one answering. A bookmark has no such check: while Doroko is not running, another
  program on the computer could take the port and show a page of its own. Do not use it on a computer you share with people you do not trust.

**On GitHub Pages:** `.github/workflows/release.yml` does it all on every push to `main`: it tests, then builds, signs and publishes the daemon if the
version in `package.json` has no release yet, then builds the site with links to that release and publishes it. Set up once on GitHub:

1. A **public** repository: devices download their builds from its releases without signing in.
2. *Settings → Pages → Source → GitHub Actions*, and a custom domain (see below).
3. *Settings → Environments → New environment*, named `release`: add yourself under *Required reviewers*, limit it to the `main` branch, and add the secret
   `DOROKO_RELEASE_PRIVATE_KEY` (from `bun scripts/release.ts keygen`). Use your server's key if devices are to move between the two.
4. *Settings → Secrets and variables → Actions → Variables*:

| Variable | |
|---|---|
| `DOROKO_RELEASE_PUBKEYS` | What `keygen` printed under that name, such as `[{"id":"doroko-prod-1","pubHex":"…"}]`. Without it nothing is released, and the site has no installer |
| `DOROKO_UMAMI_URL`, `DOROKO_UMAMI_WEBSITE` | Optional: count the site's use in your Umami (its `https://` address without `/script.js`, and the website ID) |
| `DOROKO_PUBLIC_RELAYS` | Optional: relays of your own, with spaces between |

A signed release is good for 90 days: publish a new version before that, or the site leaves out its installer at its next build.

Elsewhere, set `DOROKO_SITE`, `DOROKO_RELEASES` and `DOROKO_RELEASE_FILE` for the build (see `scripts/build-web.ts`).

- **Give it an address of its own.** All project pages at `<name>.github.io` count as one site to a browser, so a script on any of them could read your account key.
  Use a custom domain, or a GitHub account with no other pages.
- **Keep that address.** Browsers store your key for it alone. At a new one you have to recover your account.
- **Whoever can change the site can change the code that holds your key.** Protect the repository and its `main` branch as you would the server.
- GitHub Pages cannot send security headers, so the page carries its own rules and does not open inside another site's frame.

### Live updates

The dashboard keeps one websocket open to the server, which says when a device goes online or offline. That something changed in the workspace you are
looking at, or a chat reply grew, comes from the device over its own channel; the page reacts by loading what it shows again. The device watches a
workspace only while a dashboard has it open, and the hints carry ids, never file names or content. The websocket requires a signed handshake and a same-origin check, and slow timers remain as a fallback.

## Agent modes (opt-in)

The workspace **Agent** tab has two modes: full-access **Chat** and **Continuous development**. Both use Claude Code, Codex, opencode or Antigravity CLI on the
device. Agent sessions are off by default and can only be enabled on the device itself, from its own terminal: `doroko agents on` (and `doroko agents off`).
**Quick switcher:** press Ctrl+K (Cmd+K on a Mac), or tap Search in the navigation (phones included), and type to jump to a page, a device, a workspace, its Git or Agent tab, or the daemon log; inside a workspace it also finds files and folders by name. On a keyboard, `/` opens it too, and `g` then `f`, `g` or `a` jumps to a workspace's Files, Git or Agent tab (`g` then `d` goes to Devices, `g` then `c` to the Calendar). These single keys are ignored while you are typing in a field.

As many agents run at once as there is work for. To cap a device, set `doroko policy set agents.max <1-100>` there (0 takes the cap away again). Chat and continuous development share the provider's model and effort picker.

- Conversations are threads, saved on the device (`agent-threads/` in its config folder), listed newest first, and deletable (deleting removes the
  conversation and its attached images from the device). Claude Code, Codex and opencode continue their own sessions; Antigravity gets the earlier turns
  replayed as context. Codex and Claude Code side threads each have their own session, so a side thread can answer while the main conversation is running if the device has capacity.
- **Auto-continue when usage limits reset** is off by default. Turn it on above the message box or in the **+** menu on phones. You can opt in before sending, while the agent works, or after a limit stops a reply.
  The device waits for the reported reset or checks the agent's usage, then continues in the same conversation with the usual permissions. You can close the browser.
  Uncheck it to cancel. Sending a new message replaces the pending continuation. If the agent reports neither a reset time nor usable quota information, Doroko leaves the conversation paused.
- Finished replies that took a while (30 seconds or more), or that came while you were away, are announced from any conversation, with who replied and how it begins. *Account → Notifications* (also behind the settings button of the notifications list) turns on alerts from an open tab, and separately **alerts when Doroko is closed**. Both are off by default. For the second, your device encrypts the alert for that one browser (Web Push, RFC 8291) and hands it to the browser's push service, which sees that an alert was sent and when, but not what it says; the Doroko server is not involved. Alerts show who it is and the start of what they wrote, so they can appear on a lock screen. A request to approve a command or a message to another device only says that something waits.
- **Threads** (the button at the top of a conversation, or `/threads`) lists every thread of it. Show only those that need you, are new, working, open or resolved, or those one agent wrote in; order them as a tree or by latest message, and search every message, title and agent name. A row's menu renames, resolves, stops or deletes that thread, and *Select* marks as read, resolves or reopens many at once.
- The chat list puts what wants your attention first (questions for you, then unread chats, then working ones) and the rest by their latest message, side threads included. What you have read is shared between your browsers through your own devices.
- A conversation's menu (*Notifications*) chooses what it may announce: everything, only questions and failures, or nothing. **Quiet hours** (off by default) keep every alert silent; it waits in the list.
- The conversation's menu copies the whole thread as Markdown (your messages, the agent's text, and a one-line note per tool call; tool output is never included).
- Each finished reply ends with a small usage line (time taken, tokens in and out, and cost where the agent reports it).
- Replies stream live as text. What the agent does is told in words ("Read src/auth.ts", "Ran bun test"), whatever its CLI calls its tools; each step opens
  to its input and output, and an edit to its before and after. Several steps in a row fold into a count ("Read 5 files, edited 2 files"). Once a reply is
  done, its working-out folds into one line ("Worked for 3m 12s, 10 steps") above the answer; questions, notices and errors are never folded, and the files
  it changed are listed as links. Markdown is rendered as real elements (never as HTML) with code blocks, tables and lists; links open only for http(s) and mail.
- The conversation follows new text while you are at the end and lets go as soon as you scroll up; a button brings you back. Conversations are grouped by what
  is running or waiting for you, then by day, and can be searched. On wide screens the list can be hidden.
- **Images out:** every agent is told to show an image with `![caption](doroko-image:path/in/the/workspace)`; the dashboard fetches that file through the
  existing image preview (policy checked, image types only) and shows it inline. Web images in a reply are never fetched.
- **Files in:** paste, drop or attach any number of images and other files (up to 200 MB each). A file is saved in a private folder in the device's temporary
  directory, the agent is told where, and it is removed after a week or with the conversation. Attached documents do not travel with a handover to another device.
- **Images in:** images are shrunk in the browser (Antigravity gets them as files), sent to the device in small pieces,
  and checked there as real png/jpeg/gif/webp by their bytes. An image that is uploaded but never sent is removed from the device after an hour.
- **Tagging files:** type `@` to complete file names from the workspace. A tagged file must be readable under the usual rules, so a secret file such as `.env`
  cannot be tagged.
- Model and effort come from the agent's own CLI on demand (*Load models*); the model chip in the message box (behind **+** on phones) changes it for the next message.
- **Stop or steer:** while the agent is answering, the send button stops it; type something and it steers instead, with *Stop* beside it. Steer interrupts the reply and sends your message at once as the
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
- **Export:** copy as Markdown, or as formatted text for docs, wikis, chat and email; download a .zip (Markdown, image files and the .patch), a single .md or the .patch; print or save as PDF; share to another app. Images are embedded, or left out if you choose; pull request descriptions never have them.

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

**A tree, not a list.** Everything is exposed hierarchically so a device with many tools does not flood the agent's context; the agent opens only
what it needs:

```
/skill                          index: how to call it; one line per capability, grouped in sections, with counts ("tools: 37 in 5 groups")
/skill/<capability>             when to use it, its actions with inputs and answers, the enforced rules, an example, and its tools (or groups)
/skill/<capability>?group=<g>   one group of the person's tools or skills
/skill/<capability>/<name>      one tool or skill
/skill.json                     the same tree for programs
```

Every action has an address: `<capability>.<action>` (`triggers.schedule`, `progress.set`) or `<capability>/<name>` for the person's tools and skills
(`tools/deploy`). Over MCP an agent uses the `doroko` tool with no arguments for the index, `{"path":"code"}` for a capability's rules
or `{"action":"code.flow","input":{...}}` to run an action. The bridge lists the available capabilities during MCP initialization.

In chat, try “Walk me through this patch”, “What does each field in ImageView do?” or “Show how gamma changes the pixels”.
Doroko looks for explanation requests locally, tolerates common typos and suggests a matching guide to the agent, including on messages
with images. Add “text only” to skip the suggestion. A function trace shows the source and example values supplied by the agent.

| Capability | HTTP | What it does |
|---|---|---|
| `ask` (chat only) | `POST /ask`, `GET /ask/<id>` | A question card with buttons and/or a text box in the conversation (and the inbox). Long-polls ~100 s per call until answered, expired or cancelled. |
| `notify` | `POST /notify` | A notice in the reply, the inbox, and a browser notification |
| `progress` | `POST /progress` | One live progress bar per reply |
| `visual` (chat only) | `POST /visual` | Interactive explanations with D3, including array traces, graphs, pixel comparisons, sliders and playback. |
| `code` (chat only) | `POST /code/patch`, `/code/struct`, `/code/function`, `/code/flow` | Explore an annotated git diff, inspect typed fields, step through a source excerpt with example values, or follow a branching flowchart. Read `GET /skill/code` for examples. The agent supplies the source and annotations. Navigation stays inside the widget. |
| `widget` (chat only) | `POST /widget`, `POST /widget/<id>`, `GET /widget/<id>/events` | An interactive page the agent writes (HTML, CSS, JS: charts, tables, forms, previews) shown in its reply. It runs in a sandboxed frame (`/widget-frame`: opaque origin, no network, no access to Doroko); `doroko.send()` sends events back, which the agent reads while it runs or which start the next message after, and the agent can push new data (`doroko.onData`). An agent that answers from another device shows them too: that device sends each page once, apart from the reply, and events go back to it. Its questions, forms and plans work the same way: the card and its notification appear where the chat is, and the answer goes to the agent. |
| `chat` | `GET /chat`, `GET /chat/<id>`, `POST /chat/send`, `GET /chat/wait/<id>`, `/chat/threads`, `/chat/people` | Every conversation, side thread and named agent, here and on other devices: list, read, message (`to`: a chat id, `main`, `thread`, `@name`, or `person` for an agent's direct message to you), wait, stop, rename |
| `triggers` | `POST/GET /triggers`, `POST /triggers/wait`, `GET /triggers/queue`, `POST /triggers/<id>/cancel` | Work at a time, after a delay or repeatedly, for itself, another agent or another workspace (see *The calendar and agent queues*), and waiting for a process, port, URL or file |
| `tools` | `GET /tools[?group=]`, `POST /tools/<name>` | The person's scripts and web requests |
| `skills` | `GET /skills[?group=]`, `GET /skills/<name>` | The person's markdown skills |
| `context` | `GET /context` | Device, workspace, working folder, conversation, notes, counts |

**Named agents** have the same `chat` and `triggers` (their own versions, which add watching a chat, searching their earlier conversations and `chat.react`, a reaction on a message or reply, like the ones you can add yourself), the same ways to show and
ask, and `work` for anything in a workspace: `start`, `look`, `tell` and `stop` steer a worker there, and in a channel the same actions work on its cards. They decide for themselves: only a chat's main coding agent asks the person to approve messages to other chats and devices. A device still
accepts messages from other devices only when its owner allowed that there (`agents.remoteMessages`), and chats closed to agents stay closed. They like, dislike, compete with and may fall for each other: each pair starts with a gut feeling, and what happens between them decides the rest. For that they also get time of their own, up to 3, 8 or 16 times a day depending on how much you let them speak up, in which they write to each other in private or to you, just to talk. They write to you only while you are around, one agent every 40 minutes at most, and one whose message you left unanswered tries once more after two days and then waits for you. It stops while 80% or more of the coding agent’s plan is used, so that the rest is there for work; turn it off with *speak up* or *learning*. Their guides are files in their home (`skills/`). **Agents → Browse characters** has ready-made ones (`web/market.ts`): nothing is added until someone picks one, and then it is an agent of their own. Every agent also has skills for its relationships (`bond`, `care`, `others`, `play`), which it records in `notes/people.md` and is shown with every message. It can be glad, hurt or angry, also at the person, and agents can befriend, fight or (adult characters only, nothing sexual) love each other, partly in private messages in their own time. With the person it may become love too, if they want it (adults only). A mood never changes the work.

**Code layout** (`daemon/bridge/`): `index.ts` (sessions, tokens, MCP config), `types.ts` (the `Capability`, `Action`, `Child` and `Field` declarations),
`capabilities/` (one module per capability, listed in `capabilities/index.ts`), `registry.ts` (addresses, routes, invocation), `input.ts` (validation, MCP
schemas and input docs from the same `Field` list), `docs.ts` (the skill tree, catalog and preamble), `server.ts` and `mcp.ts` (the two ways in, both through
the registry), `toolstore.ts` (the tools and skills). **To add a capability**, write a module exporting a `Capability` (its actions, their inputs,
`run`, its docs and rules) and add it to `capabilities/index.ts`: its routes, address, MCP access, skill page, catalog entry and preamble mention follow, and
the contract test in `bridge.test.ts` checks it (unique routes and names, documented inputs, path parameters declared, at most six pinned MCP tools).

**Tools and skills** are managed per device on *Device → Agent tools* (`#/d/<id>/tools`). Browser-to-device RPCs require authenticated E2E encryption; there is no plaintext HTTP RPC endpoint. A tool is a **script** (an argv with `{{input}}` placeholders, run
without a shell in the workspace folder, inputs also as JSON on stdin), a **web request** (https, or http on loopback; saved header values such as API keys
are added by the device and never returned to the dashboard or shown to the agent), or a **skill** (markdown instructions). Each has a **group** (where
agents find it) and can be **pinned** (offered directly); tools can be limited to one workspace. **Notifications** (beside Chats) collects
what needs you (open questions, which can be answered right there, and failures) and updates, one row per conversation, from every device. They are sealed
to your trusted browsers and kept only on your devices, for 30 days at most. A question leaves the list by itself, on every device, once it is settled anywhere.

Security: the bridge listens on loopback only, refuses requests carrying an `Origin`/`Sec-Fetch-Site` header (browsers) or a foreign `Host` (DNS rebinding),
caps bodies at 64 KB, rate limits each session, and caps questions, notices and calendar tasks per reply. A token works only while the reply that received it
runs; it is never on a command line or in the prompt (the Claude MCP config holding it is a 0600 file removed when the reply ends). An agent already has
full CLI access, so the bridge gives it nothing new on the device; secret tool headers hide a key from the conversation, not from a determined agent that
reads the daemon's config folder. Inbox notices need protocol 17 on both ends.

### Channels

A channel (`#` in the chat list) is a conversation without a coding agent of its own: you and the agents you invite. It has a name, unique on its device, and may say what it is for. Side threads, reactions, @names and notifications work as in any chat.

- **Members.** Only you add agents, and agents bring in at most three others themselves. Agents that are not members cannot list, read or post there from the same device; on your other devices they may see its name, but not what was said. A coding agent from another chat asks you before it reads or posts.
- **Who answers.** Every member reads what is new in its own session and decides whether to say something. Up to three read at the same time; those your message names go first. If somebody posts while another is still writing, that draft is held and its author reads again, alone, before answering. After two held drafts the next one is posted anyway, marked *Written before the latest messages*, and its author reads the rest afterwards. A message from you, or one that tags the author with an @, always holds the draft. Each read costs tokens, so invite those who are needed.
- **Stopping.** Write *Stop all* (or `/stop`, or *Stop everybody* in the channel’s menu) and Doroko itself ends every reply under way in the channel and its threads, and the workers on its cards. *Wait for me* does the same but lets workers finish. Only short messages that say nothing else count. Nobody reads or posts until you write again or press *Resume*.
- **Long exchanges.** Once agents have written about twice each (at least 8 messages) since your last message, within half an hour, only those named with @ go on reading. Your next message starts that anew.
- **Work.** Link existing workspaces on the channel’s devices and optionally label them Frontend or Backend. Agents work with the same `work` actions as everywhere else; `work.look` without a card shows them the channel’s workspaces and rules. An agent starts a worker with a task and a card, or just a title for a new one; it names the workspace only when several are linked. The worker’s chat is not in your chat list: it is under *Workers* in that agent’s direct messages and on its page. **Own branch for each card.** In a Git repository every card gets a branch (`card/12-page-the-board`), checked out in its own copy of the project (a Git worktree in Doroko’s folder on that device). It starts at the workspace’s last commit, so commit what workers need to see: they are told when the workspace has uncommitted changes. Each worker’s changes become a commit on that branch, in the name Git has on the device, so a revision holds only their work and several cards can run at once. Ignored files such as installed packages are not in the copy: workers install what they need. **When a card is done.** One choice for the whole board, under *When done* at its top:
  1. *Merge it here* (the default): the channel’s coordinator is called to merge it with `work.merge` (without a coordinator, whoever has the card; you can press *Merge* on the card). The approved revision goes into the branch the card started from as a merge commit, which is never pushed, and the copy and the branch are deleted. Nothing happens if your uncommitted changes are in the way or the workspace is on another branch: the card says what to do. If others changed the same places, nothing is merged: the card goes back to Doing, its agent is called, and the next worker finds the conflicts marked.
  2. *Keep the branch*: nothing is merged or pushed. Only the copy is deleted; the branch is yours and Doroko never deletes it.
  3. *Push the branch*: the same, and Doroko pushes the approved revision to the remote of the workspace’s branch (else `origin`), with the sign-in Git has on that device. Never forced.
  4. *Open a pull request*: Doroko pushes the branch to GitHub and opens a pull request for the branch the card started from, with the card’s title and the worker’s report, and links it on the card. Whoever has the card posts the link in the channel. The first line says that it is automated, made by Doroko without human intervention; your agents are not named. The card waits in Review until the pull request is merged on GitHub, and is Done then; you can also set it to Done yourself. The device needs the GitHub CLI (`gh`) installed and signed in, and the workspace a GitHub remote that account may push to. Mentions and issue numbers in the report notify and close nothing, and paths of the device are left out.

  The page says for each linked workspace what is missing. With 2 to 4 Doroko does it by itself once the card is approved, and merging is yours. A push or pull request is refused while your branch has commits that are not on the remote, as it would publish them too. If it fails, the card stays in Review, says why, and has a button to try again. A new choice also goes for cards that are done and not merged yet. Reopened cards go on with the same branch, and into the same pull request while it is open. Deleting a card deletes its copy but keeps a branch with unmerged work, and so does a branch with changes after the approved revision. A copy unused for 30 days is deleted; its branch stays, and it is made again when needed. Switch card branches off for a workspace in the channel’s settings (*Own branch for each card*); without it, without Git, or with submodules, workers change the workspace itself, one at a time, and what others change there meanwhile ends up in their revision. Each job uses the agent’s CLI, model and effort, and the account signed in on the device doing the work. Remote work requires `agents.remoteMessages` on the device running it.
- **Reviews on GitHub.** While a pull request is open, the device of the workspace looks at it about every 12 minutes with `gh`. Your own reviews and comments count too, and commits you push to its branch are taken over. Once nobody has commented for three minutes, all new comments go to whoever has the card in one message, and its next worker gets them too. The fix goes through the board’s usual review, then into the same pull request, and each comment gets a short reply, marked as automated, from the account signed in to `gh`. Newer changes that clash come back the same way, with the conflicts marked for the worker. If GitHub wants the branch up to date, or somebody pushed to it there, Doroko follows; it never forces a push. After four rounds the agent asks you instead. A closed pull request asks you too.
- **Comments of strangers.** What people without write access to the repository say never reaches a working agent. A small model without tools (Codex or Claude Code) reads it first, lets only remarks about the code through, and puts them in its own words; fixed rules then refuse links, commands, installs, secrets and the like. What fails is left out and counted on the card. If nothing can check them, they wait. Changes that came from such a comment need an approval, also on a board without reviews. This lowers the risk and cannot rule it out. In *When done* on the board you can leave strangers out, or let review bots in through the same check (off at first).
- **Messages during work.** An agent that is working hears what is said in the channel before its next step, and can change course. It passes on what concerns its running worker with `work.tell`; the card’s history shows that. Claude Code (2.1.300 or newer) and Codex (0.177 or newer) hear it before any tool, other agents whenever they use Doroko. What nobody could read in time holds the reply back, and is read first. If you name an agent in another thread of the same channel or chat, it hears that while it works too.
- **Revisions.** A worker captures the changes it made against its starting checkout. When it ends, Doroko frees the workspace, saves that snapshot on the card as a revision and calls whoever is next, in the card’s own thread: a reviewer, or the agent whose work it is when something has to change. After four revisions that were sent back, or two failed runs in a row, the agents bring it to you instead of trying again. Share that revision as a patch, or use a temporary Git branch on a shared remote to carry commits too. Branch sharing can fast-forward a compatible destination, and Git conflicts or a stash are reported by handover. Agent branch transfers ask for approval. Remote file writes require `agents.remoteFiles`. Tunnels continue to ask for your approval.
- **Follow-up.** Every open card says what it waits for and whose turn it is. If a card stands still for ten minutes, Doroko calls whoever is next again, with the feedback or the worker’s report. If nothing comes of that, it asks the coordinator, then has the matter brought to you, and marks the card *Stuck*. Agents that are at work, in any channel, are left alone: as long as they write or a worker of theirs runs, and for three minutes after, their other cards wait and nobody else is asked about them. The same goes for an agent whose usage ran out, if it is back within six hours; otherwise the coordinator is asked to give the card to somebody else. *Resume work* on a card calls whoever is next at once. After you pressed stop, the first reminder waits half an hour; a paused channel gets none.
- **Coordinator.** In the channel’s settings you can choose one agent who makes and hands out the cards, follows up on them and brings decisions to you. New cards that belong to nobody go to that agent.
- **Sign-off.** Under *Reviews*, choose how many review approvals a card needs, who may give them, and whether your approval is required. There is no separate testing step: a worker tests its own work and reports what it ran. Workers on cards never wait for you: they have no tools for questions, reviews or secrets, and what would need your approval is refused at once and goes into their report. A card shows each revision with the verdicts on it, and you can approve or request changes right there. *See changes* opens the diff, with inline comments and what the revision before had to change. Open comments go along when you request changes. Once nothing is missing, the card moves to Done by itself. You can move a card to Done at any time, whatever is still open, unless a worker is running on it.
- **Threads.** The channel is for what everybody needs; one topic with those it concerns goes in a thread. With new messages every agent gets a map: where it is, which threads are open, who is in them and what it has not read. Members open threads by topic themselves (`chat.send` to `"thread"`, with a title, at most 3 new ones per reply) and are pointed to an open one with a similar title first. An agent thread is only read by those who wrote in it, whose message it is under, and who are named with @. What you write there without naming anybody is read by every member once, and those who answer stay. One you open yourself is read by every member.
- **Where a reply goes.** An answer to you stays where you wrote. When agents answer each other in the channel, the reply is posted in the thread of the message it answers, and their progress lines are not shown in the channel. An agent sends a reply elsewhere by beginning it with `CHANNEL:`, `THREAD:` or `THREAD <id>:`. If one is in the wrong place, *Move to a thread* under an agent's message in the channel moves it. Direct messages are never moved. In a channel, a reply that says little beyond what other agents wrote since your last message is left out, unless it asks something, tags somebody or its author was called by name.
- **Closing threads.** When a topic is settled, an agent closes the thread with `chat.threads` and a result, which is posted in the channel with a link. Agents can only close threads that agents opened; a new message opens one again. They cannot close one while your last message there has no answer, and a thread that is closing takes no second result.
- **When usage runs out.** An agent of yours whose plan runs out in the middle of an answer, in a channel, a chat or its direct messages, goes on by itself when the limit resets: the message stays in its place, marked *Out of quota until …*, and is taken up again in the same session. Its workers do the same: the card says when the worker goes on, and what it had done so far is kept. If no reset time is reported, it tries again after 15 minutes, then ever less often, up to every two hours. After 12 tries in a row it gives up with the error. The device must be on, and a restart loses nothing. *Stop* ends the wait. This needs no switch; for your own chats with a coding agent it stays the option *Auto-continue when usage limits reset*.
- **Board.** Every channel has one (*Board* at its top): cards under To do, Doing, Review and Done, each with a number, a title, a note, a priority and somebody it belongs to. You and the members add, take and move cards. Giving a card to an agent posts a message to it in the channel, so it starts; other changes start nobody at once (a card that then stands still is followed up), and members see the open cards the next time they read. Only you delete cards. **Dependencies.** A card can wait for up to 10 others (*Waits for* when you write or edit it; agents use `chat.board` with `after`). It shows which, cannot be started before they are Done and merged (or in a pull request), and its agent is called within half a minute after the last one is. If one it waits for is cancelled, its agent or the coordinator is asked what to do; deleting a card takes it off those that wait for it. Cards cannot wait for each other in a circle. A card takes up to 10 screenshots, videos or documents of at most 24 MB each (500 MB for a board): paste, drop or pick them, and agents add what their helper captured or a file from their home. They are kept with the channel and go with the card. An opened card shows its files and its history: who added, moved, gave, renamed or annotated it, and when (the first entry and the latest 59). A board holds 100 cards; after that, the card finished longest ago makes room for a new one.
- **Shared notes.** Members keep up to 30 notes for the channel with `chat.notes`: decisions, facts, how things are done. Any member can add, edit and delete any of them, also from a side thread. The live channel guide lists them. You read and remove them under *Threads* at the top of the channel.
- **Polls.** `/poll` in the message box of a channel or one of its threads asks everybody there to vote on 2 to 10 options; members start and answer polls with `chat.poll`, and are told to prefer that for decisions. Everybody sees who voted for what, and a vote can be changed while the poll is open. You or whoever asked can close it. It closes by itself once you and all agents there have voted (whoever asked need not), and the result is posted for all to read.
- **Updates from elsewhere.** A member that works in another chat can post in the channel with `chat.send`.
- **Where it is.** On the device you chose when you made it; that device must be online to use it. It never resolves by itself. Archiving puts it away and keeps its members, and a new message brings it back.

### The calendar and agent queues

**Calendar** (`#/calendar`) shows the agent tasks of all your devices. Each task lives on the device that runs it; the server never sees one. A task has a prompt, a time (once, or every N minutes), and a
target: device, workspace, agent and model. It either continues a conversation or starts a new one, and can **share another conversation as context**: its
transcript (up to 40,000 characters, newest messages first to be kept) is copied when the task is saved and given to the agent as a private file. *Agenda*
shows what runs now and the week ahead, *Month* also shows what already ran, and *Queue* shows each agent's queue. In a conversation, *Schedule a follow-up*
plans the next step there. Agents plan work through the bridge (`triggers` above), only for the device they run on, at most 30 tasks an hour.

When a task comes due, its device puts it in the agent's queue and starts it when the agent can take it (*Run next* moves one to the front). A busy device
makes it wait, for up to a day. A failed start is retried with growing pauses, from 30 seconds to an hour; when the attempts run out, the job fails and you
are told. If the conversation it should continue was deleted, it starts a new one.
Each job has an id that the device remembers, so one interrupted by a restart does not run twice. A repeating task whose last
run is still waiting is not queued again. Repeats count elapsed minutes, so a daily task moves by an hour when daylight saving time changes. Nothing runs
while agent sessions are off or the device is read-only.

**Hand over** (in a conversation) moves it to another agent, workspace or device. The agent is stopped, the history goes to the target through your browser's encrypted channels to both devices and becomes a
conversation there, and the new agent is told to read the full transcript (a 0600 file in the daemon's config folder) before it continues with your
instructions. Planned tasks for that conversation follow it. The old one stays, read-only, with a link to the new one, or is deleted if you ask. Attached
images are copied where possible, and tool output is shortened. Both devices must be online.

When both workspaces are copies of the same git repository (the same remote, or commits in common), the working files can come along; Doroko finds the
copy on the other device by itself, or offers to clone it there from the same remote. You choose how: a **patch** goes from device to device through your browser's encrypted channels, and everything
arrives as uncommitted changes; a **temporary branch** (`doroko/handover-…`) is pushed to a remote both have, fetched, and deleted, so commits stay
commits, but whoever can read that repository can see it meanwhile and it may start CI. Either way the files land on the same branch, uncommitted.
Changes the target had of its own go into a git stash first, overlapping edits become conflicts to resolve, and if something fails the target is put
back as it was. Secret files (`.env`, keys), ignored files and submodules never move, and nothing is applied while an agent works in that workspace.
Code: `daemon/carry.ts`, `web/calendar/carry.ts`.

Finished jobs are kept on the device for 7 days. Code: `daemon/schedule.ts`, `shared/calendar.ts` and `web/calendar/`.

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
doroko terminal on|off       # the dashboard's remote shell on this device (default on)
doroko desktop on|off        # allow/disable view-only remote screen sharing (default off)
doroko web [on|off]          # serve the web app to browsers on this device only (default off)
doroko vscode [on|off|list]  # let code editors on this device use its chats, each after you approve it (default off)
doroko policy set backup.remote off   # browsers cannot save an encrypted backup of this device (default on)
doroko updates --remote on|off
doroko policy                # everything above in one view
doroko policy keys           # every setting; then: policy get <key> | policy set <key> on|off | policy reset
```

`readonly on` blocks every call that changes something (stage, commit, checkout, merge, stash, workspaces, agent runs, continuous development, workspace notes, uninstall); reading
code, diffs and history keeps working. `network off` blocks anything that talks to a remote while local git keeps working.
`policy set` only accepts known keys and values, so a typo can never silently do nothing.

Credential and system folders (`.ssh`, `.aws`, `.gnupg`, agent config dirs, `AppData`, ...) can never be browsed directly through
the dashboard, and secret-looking files stay hidden in its file browser. Full-access agent CLIs are not limited by those dashboard
file-browser rules. Allowing a whole drive works but prints a warning.

- Chat and single agent runs use each CLI's full-access mode, without permission prompts or command sandboxes. Your agents (personalities with a session) have no sandbox either: they are told to work only in their home folder, but nothing enforces it. Chat runs in the selected workspace and can edit its files directly.
- Continuous development also uses full CLI permissions, but each proposal runs in a disposable worktree. Its changes stay in the review patch until you approve them into a local branch; the CLI does not create branches, commit or push as part of proposal work.
- Prompts are sent on stdin, never on a command line. The agent gets the same environment as a terminal you open yourself (the daemon's environment refreshed with your current user and system variables on Windows, or your login shell's variables on macOS and Linux, so tools installed after the daemon started are found); only Doroko's own `DOROKO_*` settings are removed. There is no turn limit and no output limit (an agent may print as much as it needs; only the newest part is kept for display), a provider run has no time limit (it works as long as it needs; stop it from the dashboard), and only one agent activity runs on the device at a time.
- Repository agent configuration, hooks, plugins and MCP servers are loaded by the provider CLI with its full permissions.
- Starting and stopping runs is written to the device log (the prompt text is not).
Antigravity CLI sessions use its `--dangerously-skip-permissions` mode and disable the terminal sandbox. Its credential and browser-profile
folders (`~/.gemini`, `~/.antigravity`) remain protected from dashboard file access. The device page can refresh usage/quota from each installed
CLI; Antigravity, Claude Code and Codex show model/account quota windows when available, while opencode reports local usage for the last seven days.

**Usage** in the navigation shows all devices at once: each account once, also when several devices use it, with its plan, limits and when they reset. Below that, *Over time* shows the tokens and the estimated cost per day, for each agent (with its workers), your own chats and the small questions Doroko asks by itself (*Behind the scenes*), or for each model, over 7, 30 or 90 days on all devices. Every device keeps this in `usage-log.jsonl` (numbers and ids only, for 400 days), so it stays when a chat is deleted; replies from before are counted from the chats that are still there. The cost is what the coding agent reports, or an estimate from the API’s list prices (OpenCode’s list on the device, else a built-in one); a model without a known price is left out and said so. Continuous tasks are not counted.
A device keeps its last answer (`agent-usage.json` in its private settings folder) and looks again by itself: Claude Code and Codex every 5 minutes while
somebody or an agent uses the device, everything else and idle devices every 30 minutes, and less often while an agent's CLI fails. It never does while agents
are switched off there. **Refresh all** makes every online device look now; one that is offline shows what it last said. Doroko asks the CLIs themselves
(no model is used) and never opens their credentials. Account names go to your own browsers only, which keep them encrypted until you sign out.

**Agents hear about their limits too.** Main agents, named agents, helpers, single and continuous runs are told how their own plan stands each time another 10% of
one of its limits is used, and again at 95% and 100%: every limit, when it starts anew, and whether it runs out before that at the pace so far. From 80% they also
hear what the other coding agents on that device have left, and they hear when a limit that was nearly used up starts anew. It comes from the last reading,
without another check, once per step and conversation. It arrives with the next message; Claude Code also gets it before its next tool, and the others beside the
answer of the next Doroko tool they use. Change the step on the device with `doroko policy set agents.usageEvery <0-50>` (0 = never).

## Log viewer

Each device keeps its own daemon log; the server never gets it. The dashboard reads it from the device over their encrypted channel, so the
device must be online. Open it from the device page (*Open full log*): filter by level (with counts), search with highlighting, live tail that
pins to the newest entry and pauses when you scroll up, load older entries, wrap or one-line view, copy and download. On the device itself:
`doroko logs [-f] [-n N]`.

The log is shown one bounded page at a time (Older / Newer / Back to live, with a "201-400 of 4,980" readout), so it stays light however large it
gets. **Clear** (trash icon) deletes the log on the device, everything or only entries older than N days, like `doroko logs --clear`.

## Dev

`bun run dev` (build web + watch server), `bun run typecheck`, `bun scripts/test.ts` (unit tests, each file on its own), `bun scripts/e2e.ts` (hermetic end-to-end test: real server + daemon + throwaway repo).
`bun scripts/make-icons.ts` regenerates the PNG app icons (`web/icon-*.png`, `apple-touch-icon.png`) from `web/icon.svg`; it needs the same optional `puppeteer-core` and a Chrome/Edge. The icons are committed, so you only run it if you change the SVG.
`bun run ui-check` drives the dashboard in a real browser at phone and desktop sizes (chat, git buttons, code viewer, keyboard, accessibility) against a throwaway server, device and fake agent. It is optional: it needs `bun add -d puppeteer-core` and Chrome, Edge or Chromium (or `CHROME_PATH`), and otherwise prints that it was skipped.
`bun scripts/visual-check.ts` uses `puppeteer-core` and `CHROME_PATH` to exercise the visual player and all four code guides at phone and desktop widths. Set `SHOTS` to an existing folder to save screenshots.
`bun scripts/landing-check.ts` checks the first page and the sample of the app on it (`web/demo`: the app's own components with made-up data).
`bun scripts/static-check.ts` checks the static version and devices without a server in a real browser, with relays of its own.
