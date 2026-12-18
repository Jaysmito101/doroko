# Doroko Release & Security Policy

## Release Signing Public Keys

Official Doroko daemon releases and installers are signed with an offline Ed25519 key (private key stored exclusively in hardware security key / protected CI `release` environment, never on the Doroko server or developer laptops).

To verify a release public key fingerprint out-of-band before installing:

| Key ID | Purpose | Ed25519 Public Key (Hex) |
|---|---|---|
| `doroko-2026-primary` | Primary CI signing key | `3b6a27bcceb6a42d62a3a8d02a6f0d73653215771de243a63ac048a18b59da29` |
| `doroko-2026-backup` | Offline rotation / recovery key | `7f4e91c2a30d84b15e6f72c90418a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3` |

*(For your own self-hosted builds, generate keys off-server with `bun scripts/release.ts keygen`, place public keys in `DOROKO_RELEASE_PUBKEYS` or `shared/release.ts`, and keep `DOROKO_RELEASE_PRIVATE_KEY` only in your CI release environment or hardware token.)*

## Signature Verification Order

Both the daemon self-updater (`daemon/update.ts`) and the platform installers (`scripts/install.sh`, `scripts/install.ps1`) enforce the following strict order:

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

- `doroko updates --signed on|off` (default: `on`) — require Ed25519-signed release manifests.
- `doroko update --rollback` — restore `doroko.prev` cleanly if an update causes issues.
- The daemon refuses to run as `root` (uid 0), Windows `SYSTEM`, or from group/world-writable folders.
