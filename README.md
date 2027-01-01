# immich-remote-render

Offload heavy Immich media processing — video transcoding, thumbnail & editor generation, and metadata extraction — from any stock `ghcr.io/immich-app/immich-server` container to a more powerful LAN machine running `immich-remote-renderer` in Docker (CPU, NVIDIA NVENC, VAAPI, or QSV).

## Highlights

- **Zero Immich image fork:** Drops into any stock `ghcr.io/immich-app/immich-server` container with one read-only bind mount and `NODE_OPTIONS=--import /opt/immich-remote-render/register.mjs`.
- **100% Immich runtime parity:** The remote renderer container layers directly onto `ghcr.io/immich-app/immich-server:${IMMICH_VERSION}`, running the exact same `@immich/native-core`, `ffmpeg`/`ffprobe`, `thumbhash`, and `exiftool-vendored`.
- **Zero-mount HTTP by default + optional NFS/SMB fast path:** Streams files over LAN HTTP without exposing PostgreSQL or Redis; automatically switches to zero-copy local reads (and opt-in direct atomic writes) when path mappings are configured.
- **Per-job-domain offline policies:** Configure `wait`, `fallback`, or `local` independently for `video`, `thumbnail`, and `metadata`, plus multi-renderer priority failover.
- **Fail-safe upgrades:** Startup Contract Self-Check verifies expected repository methods exist on boot and falls back safely to unmodified local execution if an upstream update removes or renames them, complemented by live release parity checks.

## Quick Start

### 1. Build the Plugin Bundle & Renderer Image

```sh
npm install
npm run build
make docker-build IMMICH_VERSION=v4.0.1
```

### 2. Start `immich-remote-renderer` on the Renderer Host

Generate a shared API key (`openssl rand -hex 32`) and launch via [docker/compose.renderer.yml](docker/compose.renderer.yml):

```sh
RENDERER_API_KEY=<your-secret-key> docker compose -f docker/compose.renderer.yml --profile cpu up -d
```

For NVIDIA NVENC or VAAPI GPU passthrough, use `--profile nvidia` or `--profile vaapi` with [docker/compose.renderer.yml](docker/compose.renderer.yml).

### 3. Attach the Plugin to Your `immich-server` Stack

Copy `dist/plugin/` alongside your Immich Compose files and apply [docker/compose.immich-override.yml](docker/compose.immich-override.yml):

```yaml
services:
  immich-server:
    volumes:
      - ./plugin:/opt/immich-remote-render:ro
    environment:
      NODE_OPTIONS: --import /opt/immich-remote-render/register.mjs
      IMMICH_REMOTE_RENDER_URLS: http://<renderer-host>:3004
      IMMICH_REMOTE_RENDER_API_KEY: <your-secret-key>
      IMMICH_REMOTE_RENDER_OFFLINE_POLICY: wait
```

## Documentation

- [Architecture](docs/ARCHITECTURE.md)
- [Configuration & Deployment Guide](docs/CONFIGURATION.md)
- [Architecture Decision Records](docs/adr/)
- [Contributor & Engineering Guide](AGENTS.md)
- [Domain Context](CONTEXT.md)
