# Notes for agents working on Doroko

## Every daemon change bumps the daemon version

Devices only pick up a change when they see a newer daemon version, so **any change under `daemon/`, or under `shared/` that the daemon
uses, must bump `version` in `package.json`** (patch: `0.4.2` → `0.4.3`) in the same commit. Without it the change never reaches anyone's
devices: the server keeps reporting the old version as current and nothing updates.

- `shared/version.ts` reads `DAEMON_VERSION` from `package.json`; there is nothing else to edit for a plain version bump.
- **Wire changes** (a new or changed RPC, peer op, or message an older daemon or server cannot understand) also bump `PROTOCOL_VERSION` in
  `shared/version.ts`, add its line to `PROTOCOL_FIRST_VERSION` with the new package version, and extend the comment. A protocol bump
  forces every older daemon to update before it can connect (`shared/version.test.ts` checks the bookkeeping).
- Web-only (`web/`) and server-only (`server/`) changes do not need a daemon version bump.

## Anything people see follows the design system

Before changing `web/`, read `docs/design.md`: which component and which value to use when. `#/design` in the app shows all of them.

- Build from `web/ui.tsx` and the values in `web/styles/tokens.css`. No handmade colours, text sizes, corners, spacing or bare `<button>`s.
- `bun scripts/design-check.ts` says what breaks that; `bun test web/design.test.ts` fails on it. Never edit `web/design-baseline.json` by hand.

## Before committing

- `bun run typecheck` must be clean.
- Run the tests for what you touched, e.g. `bun test daemon/bridge`, `bun test shared`, `bun test web`.
- Commit straight to `main`; never push without being asked. No AI co-author trailers in commits.
