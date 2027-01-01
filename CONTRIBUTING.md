# Contributing to `immich-remote-render`

Thank you for contributing. Please read [AGENTS.md](AGENTS.md) and [CONTEXT.md](CONTEXT.md) before opening a pull request.

## Local Development Setup

Requirements:
- Node.js 22+ and npm
- Docker (only required for `make docker-build` and `make verify-docker`)

```sh
npm install
npm run build
npm test
```

## Testing Tiers

1. **Unit tests:** `npm run test:unit`
2. **ESM hook contract tests:** `npm run build && npm run test:contract`
3. **End-to-end integration tests:** `npm run test:integration`
4. **Live Immich v4.0.1 Docker parity:** `make verify-docker`

## Pull Request Guidelines

- Branch off `main` using descriptive branch names (`feat/...`, `fix/...`, `docs/...`).
- Follow Conventional Commits (`feat(plugin): ...`, `fix(renderer): ...`, `docs: ...`).
- Keep PRs scoped along package/contract seams.
- Report every verification tier honestly as `verified` (with exact commands) or `unrun`.
- Keep all commit messages, PR descriptions, and committed docs focused strictly on product behavior.
