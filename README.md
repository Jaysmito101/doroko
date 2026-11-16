# Doroko

Self-hosted agent organizer: a small Bun + TypeScript server with a mobile-first dashboard, and a daemon that runs on each of your machines and keeps a live connection to the server.

From the dashboard you can browse devices, detect installed coding agents (Claude Code, Codex, opencode), add folders/clone repos, manage git (status, stage, commit, branches, fetch/pull/push), and view diffs and code.

## Run

```sh
bun install
bun run build                       # dashboard + daemon for all platforms (works from any host OS)
export DOROKO_PUBLIC_URL=https://doroko.example.com   # https required unless localhost
export DOROKO_TRUST_PROXY=1         # when behind a TLS reverse proxy
bun run cli user add alice          # users can ONLY be created here (interactive, hidden password, 12+ chars)
bun run start
```

| Env | Default | Notes |
|---|---|---|
| `DOROKO_PUBLIC_URL` | `http://localhost:8787` | Must be `https://` unless localhost; also the allowed `Origin`/`Host` |
| `DOROKO_PORT` / `PORT` | `8787` | |
| `DOROKO_HOST` | `127.0.0.1` | Binds loopback; put a TLS proxy in front |
| `DOROKO_DATA` | `./data` | SQLite DB + `secret.key` (0600). Keep **outside** the repo/deploy dir |
| `DOROKO_TRUST_PROXY` | off | Use rightmost `X-Forwarded-For` for rate limits |

CLI: `bun run cli user add|passwd|remove|list|totp-reset <name>`.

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
```

If the daemon can't reach the server five times in a row it restarts itself with a clean network state, and `doroko status`
shows the last error. **Uninstall from the dashboard**: device page, *Uninstall from device* (the device must be online);
it removes the service, the PATH entry and all of Doroko's files and secrets on that machine. *Revoke only* just disconnects it.
Cloned repos under `~/Doroko` are never deleted.

## Security model

- **No self-signup.** Users exist only via the server CLI. Passwords are argon2id; lockout + per-IP rate limits; constant-time login for unknown users.
- **Sessions:** random 256-bit id, only its hash is stored; `HttpOnly` + `SameSite=Strict` + `__Host-`/`Secure` cookie on https; idle (30 min) and absolute (12 h) expiry; CSRF token + strict `Origin` check on every mutation.
- **2FA (TOTP):** seeds encrypted at rest (AES-256-GCM, key in `secret.key`), one-time-use codes (replay protected). `totp-reset` is a CLI-only recovery.
- **Headers:** strict CSP (no inline script/style), HSTS on https, no framing, no referrer.
- **Enrollment:** one-time, 15-minute tokens (hashed in DB, atomically consumed). Device secrets are 256-bit and stored hashed. The token is passed to the daemon via environment, never argv. The installer verifies the binary's SHA-256.
- **Daemon transport:** refuses non-https servers except loopback. Revoking a device disconnects it immediately and stops its daemon.
- **Remote control is an allowlist, not a shell.** The server can only call the verbs in `shared/rpc.ts`. **Both** the server and the daemon validate every parameter; the daemon never trusts the server. There is no generic command execution.
- **File access is confined by the device owner's local policy** (`daemon/policy.ts`):
  - Workspaces must be inside the user's home (extra roots only via a local `policy.json`), never the home itself, never credential dirs (`.ssh`, `.aws`, `.gnupg`, agent config dirs, `AppData`, ...).
  - Paths are validated (no `..`, no absolute, no `.git`) and re-checked with `realpath` (symlink escapes blocked).
  - Secret-looking files (`.env*`, `*.pem`, `*.key`, `id_*`, `.npmrc`, ...) are hidden from trees/status and excluded from diffs; reads are refused.
- **Git is hardened:** hooks disabled, `core.fsmonitor` off, no external diff/textconv, no prompts. Repos whose *local* config could execute programs (`core.sshCommand`, `credential.helper`, filters, ...) are refused.
- **Audit trail:** every mutating call is written to the device's `daemon.log`, which syncs to the server.

Not yet done: code-signing of daemon binaries, per-device capability scoping, a service (boot-time) install on Windows.

## Agent sessions (read-only, opt-in)

The workspace **Agent** tab can run Claude Code, Codex or opencode against a workspace. It is off by default and can only be
enabled on the device itself, by creating `policy.json` in the Doroko config dir
(`%LOCALAPPDATA%\Doroko` on Windows, `~/.config/doroko` on Linux, `~/Library/Application Support/Doroko` on macOS):

```json
{ "agents": { "enabled": true, "trustRepoConfig": false } }
```

- Agents run in their read-only modes (Claude: plan mode with edit/shell tools disallowed; Codex: `--sandbox read-only`; opencode: `plan` agent). They can read and explain code, not change it.
- The prompt is sent on stdin, never on a command line. The environment is minimal, output is capped, runs time out after 15 minutes, at most 2 run at once.
- Repos containing agent config that can execute code (`.claude`, `.codex`, `.opencode`, `.mcp.json`, `opencode.json`) are refused unless `trustRepoConfig` is true.
- Starting and stopping runs is written to the device log (the prompt text is not).

## Dev

`bun run dev` (build web + watch server), `bun run typecheck`, `bun scripts/e2e.ts` (hermetic end-to-end test: real server + daemon + throwaway repo).
