# Doroko Release & Security Policy

## Release Signing Public Keys

When built and deployed on a single server via `.frontrunner` (`onbuild=bun run build`), `scripts/build-daemon.ts` automatically compiles hardened binaries, embeds only the public verification key (`DOROKO_RELEASE_PUBKEYS`, derived automatically if only `DOROKO_RELEASE_PRIVATE_KEY` is set), scans binaries for leaked secrets, and signs `manifest.sig.json` with a monotonic `releaseSeq`. For CI builds (`.github/workflows/release.yml`), keep `DOROKO_RELEASE_PRIVATE_KEY` strictly in a protected CI `release` environment or hardware token.

Built-in default development/rotation public keys in `shared/release.ts` (generate and configure your own production key via `bun scripts/release.ts keygen --id doroko-prod-1`):

| Key ID | Purpose | Ed25519 Public Key (Hex) |
|---|---|---|
| `doroko-2026-primary` | Default keyring slot 1 | `40246009febbab94850edcdfdbbd5918805e9624a81e1950f6d2f627b9826edf` |
| `doroko-2026-backup` | Default keyring slot 2 | `452211e26f93797364d782384c44df98bf5cc21e6908345f528e0401b9723a30` |

### Production Frontrunner Setup
1. Generate a production Ed25519 keypair: `bun scripts/release.ts keygen --id doroko-prod-1` (back up the secret key offline).
2. Add `DOROKO_RELEASE_PRIVATE_KEY` as a secret environment variable on the Frontrunner app (and optionally `DOROKO_RELEASE_KEY_ID` / `DOROKO_RELEASE_PUBKEYS` when rotating keys).
3. On deploy, `onbuild` (`bun run build`) automatically compiles daemons embedding the public key only, scans binaries, and signs `dist/daemon/manifest.sig.json` with an advancing monotonic sequence number (`DOROKO_DATA/release-seq` / epoch seconds).
4. Reinstall existing machines once with the updated `/install.ps1` or `/install.sh` (or run `doroko update --force` with the matching key in `DOROKO_RELEASE_PUBKEYS`), and future updates verify automatically.

A signing key on the server is convenient, but whoever takes over the server can then sign builds. Trusted browsers must still approve each one; signing on another machine or in CI (`bun scripts/release.ts`) removes the risk entirely from the server.

## Signature Verification Order

Both the daemon self-updater (`daemon/update.ts`) and the platform installers (`scripts/install.sh`, `scripts/install.ps1`) enforce the following strict order:

0. (Self-updater, for any update not started by `doroko update` on the device or allowed in advance with `doroko updates --auto on`) Require an **approval signed by a trusted browser** of the device's account, for exactly this release and device, at most 7 days old. A device without an account key updates only locally.
1. Fetch and verify the **Ed25519 signature** on `manifest.sig.json`, along with `expiresAt` (blocking replayed stale builds) and monotonic `releaseSeq` (blocking version rollback).
2. Download the binary to a staging file (`.new`).
3. Verify the downloaded **SHA-256 hash**.
4. Verify the downloaded **exact byte size**.
5. Run `<binary>.new version` self-check, back up the prior good binary (`doroko.prev`), and swap atomically.

## Key Rotation & Revocation Path

1. Keep `doroko-2026-backup` stored offline (or in a separate hardware token).
2. When rotating or revoking a compromised key, build a new release signed by any still-trusted key (or the backup key) whose manifest `keys` array marks the old key `"revoked": true` and includes the new replacement public key(s).
3. Installed daemons verify the signature using the currently trusted keyring, update `<configDir>/release-state.json` with the new keyring, surface a `release_key_changed` audit event, and immediately reject the revoked key on all future updates.

## Branch Protection & Build Rules

Configure GitHub repository rulesets on `main` and `v*` tags:
- Require pull requests + code-owner review before merging.
- Require signed commits and signed tags.
- Disable force-pushes and tag deletions.
- Require status checks (`verify` job in `.github/workflows/release.yml`, using `bun install --frozen-lockfile` + `bun audit`) before release.
- Keep `DOROKO_RELEASE_PRIVATE_KEY` scoped strictly to the protected `release` deployment environment so untrusted PRs never have access to signing credentials.

## Local Owner Controls

The following safety switches can only be toggled locally via the `doroko` CLI (never from the web dashboard):

- `doroko updates --signed on|off` (default: `on`) — require Ed25519-signed release manifests for `doroko update` on the device. Approved and automatic updates always require one.
- `doroko updates --auto on|off` (default: `off`) — install newer signed builds without a trusted browser's approval.
- `doroko update --rollback` — restore `doroko.prev` cleanly if an update causes issues.
- The daemon refuses to run as `root` (uid 0), Windows `SYSTEM`, or from group/world-writable folders.
