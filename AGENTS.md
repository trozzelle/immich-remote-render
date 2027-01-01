# AGENTS.md — `immich-remote-render` Contributor & Engineering Guide

`immich-remote-render` offloads heavy media processing from stock `ghcr.io/immich-app/immich-server` containers to one or more remote `immich-remote-renderer` Docker containers over LAN HTTP, with an optional shared-mount fast path and configurable per-job-domain offline policies.

## Platform & Architectural Invariants

1. **Host Independence:**
   - The plugin attaches purely to stock `ghcr.io/immich-app/immich-server` containers via a read-only mount and `NODE_OPTIONS=--import /opt/immich-remote-render/register.mjs`. Never assume a specific NAS vendor, host OS, or external orchestration layer.
   - Runtime bundles (`dist/plugin/{register,loader,runtime-hook}.mjs`, `dist/renderer/server.mjs`) must be completely self-contained ESM bundles requiring zero external `node_modules` inside target containers.
2. **Immich Seam Safety (`docs/adr/0001-esm-preload-repository-seam.md`):**
   - Only intercept `repositories/media.repository.js`, `repositories/metadata.repository.js`, and `cores/storage.core.js`.
   - The Startup Contract Self-Check must validate every hooked prototype method on load and fail safe to unmodified local execution on drift — never crash `immich-server`.
   - `register.mjs` must remain completely dormant when `IMMICH_REMOTE_RENDER_URLS` is empty, when invoked as `immich-admin`, or when `microservices` worker is excluded (`IMMICH_WORKERS_INCLUDE=api` or `IMMICH_WORKERS_EXCLUDE=microservices`).
3. **Data & Security Invariants:**
   - `MetadataRepository.writeTags()` always executes locally in `immich-server` so original assets and sidecars are never overwritten over HTTP.
   - The renderer must refuse to bind non-loopback addresses without `RENDERER_API_KEY` unless `RENDERER_ALLOW_INSECURE_NO_AUTH=true` is explicitly set.
   - Shared-mount fast-path reads and opt-in direct writes must canonicalize paths via `fs.realpath()` and reject escapes outside `RENDERER_ALLOWED_ROOTS` / `RENDERER_ALLOWED_WRITE_ROOTS` with `403`.
   - All file-producing outputs must write to `<target>.irr.<rand>.tmp` and atomically `rename()` into place.
   - All logs and error strings must pass through `@immich-remote-render/protocol` secret redaction (`redactText` / `redactUrl` / `redactHeaders`).
4. **Error Taxonomy Invariant (`docs/adr/0003-offline-policy-and-error-taxonomy.md`):**
   - Deterministic media failures (`422 MEDIA_ERROR`) must **never** trip the renderer circuit breaker; they re-throw directly to Immich so Immich's built-in 3-tier transcode fallback (`hwaccel decode+encode` → `sw decode + hwaccel encode` → `CPU`) works transparently.

## Evidence & Verification Discipline

- Never claim parity or hardware acceleration without running the corresponding verification gate.
- Every PR description and verification report must explicitly state each tier as **`verified`** (with exact commands run) or **`unrun`**:
  - `Unit (protocol/plugin/renderer): verified | unrun`
  - `Contract (Node ESM hook): verified | unrun`
  - `Integration (plugin <-> renderer): verified | unrun`
  - `Docker parity (immich-server v4.0.1): verified | unrun`
  - `GPU NVENC/VAAPI hardware encode: verified | unrun`
- **Unrun is never implied passed.**

## Build & Test Commands

```sh
npm install                  # install workspace dependencies
npm run typecheck            # TypeScript composite build check
npm run build                # typecheck + esbuild zero-dep runtime bundles
npm run test:unit            # unit tests across protocol, plugin, renderer
npm run test:contract        # real Node --import ESM loader hook contract tests
npm run test:integration     # live plugin <-> renderer end-to-end integration tests
make docker-build            # build immich-remote-renderer layered on stock immich-server
make verify-docker           # run live Immich v4.0.1 parity & startup contract verification
```

## Git, Worktree & PR Review Workflow

1. **Base branch & worktrees:** Base branch is `main`. Develop all features in isolated branches or `git worktree`s (never commit features directly to `main`).
2. **Conventional Commits:** Use `feat(protocol): ...`, `feat(plugin): ...`, `feat(renderer): ...`, `fix(...): ...`, `test(...): ...`, `docs: ...`, `chore: ...`, `ci: ...`.
3. **Product-only prose:** Commit messages, PR descriptions, review comments, and committed docs must describe only product behavior and verification — never local filesystem paths, personal hostnames, scratch folders, or AI/agent workflow references. Keep local specs, plans, and working notes untracked under `.superpowers/` excluded via `.git/info/exclude`.
4. **Two-round PR review & explicit merge gate:**
   - Open PRs along clean contract seams (`protocol` → disjoint `plugin` / `renderer` → integration/Docker).
   - **Round 1 review:** Formal review scoped to the PR diff, posted as a PR review comment. If clean with zero Critical/High findings and no subsequent changes, Round 2 may be skipped.
   - **Remediation:** Address all valid findings, re-verify affected tiers, push updates, and post a change summary comment.
   - **Round 2 re-review:** Confirm clean resolution of all findings before requesting merge approval.
   - **Never merge into `main` without explicit maintainer approval.**
