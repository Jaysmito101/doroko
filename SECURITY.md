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
3. On deploy, `onbuild` (`bun run build`) automatically compiles daemons embedding the public key only, scans binaries, and signs `dist/daemon/manifest.sig.json` with an advancing monotonic sequence number (`DOROKO_DATA/release-seq` / epoch seconds). The builds are then packed (`.gz`); the signature always covers the unpacked program.
4. Approve the signed update in a trusted browser. Devices must already trust the release key or receive it through a signed key rotation.

A signing key on the server is convenient, but whoever takes over the server can then sign builds. Trusted browsers must still approve each one; signing on another machine or in CI (`bun scripts/release.ts`) removes the risk entirely from the server.

## Signature Verification Order

The self-updater (`daemon/update.ts`) requires approval from a trusted browser of the device's pinned account.
The approval covers the device and exact signed manifest. Dashboard approvals can wait up to seven days for an offline device.
CLI requests wait up to ten minutes and include a fresh request ID in the browser signature, including for `--force`.
The platform installers leave enrolled devices' binaries in place, including when renewing enrollment.

1. Fetch and verify the **Ed25519 signature** on `manifest.sig.json`, along with `expiresAt` (blocking replayed stale builds) and monotonic `releaseSeq` (blocking version rollback).
2. Download the binary to a staging file (`.new`).
3. Verify the downloaded **SHA-256 hash**.
4. Verify the downloaded **exact byte size**.
5. Run `<binary>.new version` self-check, back up the prior good binary (`doroko.prev`), and swap atomically.

## Key Rotation & Revocation Path

1. Keep `doroko-2026-backup` stored offline (or in a separate hardware token).
2. When rotating or revoking a compromised key, build a new release signed by any still-trusted key (or the backup key) whose manifest `keys` array marks the old key `"revoked": true` and includes the new replacement public key(s).
3. Installed daemons verify the signature using the currently trusted keyring, update `<configDir>/release-state.json` with the new keyring, record `release_key_changed` in the device's security activity, and immediately reject the revoked key on all future updates.

## Branch Protection & Build Rules

A push to `main` with a new version is released, once a reviewer of the `release` environment approves it. The same repository also publishes the static
site, so whoever controls it could change both the builds and the page that approves them: protect the account with a passkey.

Configure GitHub repository rulesets on `main` and `v*` tags (the workflow creates those tags):
- Require pull requests + code-owner review before merging.
- Require signed commits and signed tags.
- Disable force-pushes and tag deletions.
- Require status checks (`verify` job in `.github/workflows/release.yml`, using `bun install --frozen-lockfile` + `bun audit`) before release.
- Keep `DOROKO_RELEASE_PRIVATE_KEY` scoped strictly to the protected `release` deployment environment so untrusted PRs never have access to signing credentials.

## Local Owner Controls

- `doroko updates --remote off` disables dashboard-initiated updates. The CLI still requires a trusted browser to approve each request.
- The updater ignores legacy settings for unattended and unsigned updates. It refuses `--rollback` because a local backup lacks approval for the current request. For a repair, request a signed reinstall with `doroko update --force`.
- These controls govern Doroko's updater. A process with write access to the installation directory can still replace files directly.
- The daemon refuses to run as `root` (uid 0), Windows `SYSTEM`, or from group/world-writable folders.
