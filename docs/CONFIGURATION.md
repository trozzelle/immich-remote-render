# Configuration & Deployment Guide

## Plugin Environment Variables (`immich-server` Container)

| Variable | Default | Description |
|---|---|---|
| `NODE_OPTIONS` | — | `--import /opt/immich-remote-render/register.mjs` |
| `IMMICH_REMOTE_RENDER_ENABLED` | `true` (when URLs set) | Master enable/disable switch |
| `IMMICH_REMOTE_RENDER_URLS` | — | Comma-separated, priority-ordered renderer URLs |
| `IMMICH_REMOTE_RENDER_API_KEY` | — | Shared Bearer API key (`IMMICH_REMOTE_RENDER_API_KEY_FILE` also supported) |
| `IMMICH_REMOTE_RENDER_OFFLINE_POLICY` | `wait` | Global offline policy: `wait` \| `fallback` |
| `IMMICH_REMOTE_RENDER_POLICY_VIDEO` | inherits global | Override for `video`: `wait` \| `fallback` \| `local` |
| `IMMICH_REMOTE_RENDER_POLICY_THUMBNAIL` | inherits global | Override for `thumbnail`: `wait` \| `fallback` \| `local` |
| `IMMICH_REMOTE_RENDER_POLICY_METADATA` | inherits global | Override for `metadata`: `wait` \| `fallback` \| `local` |
| `IMMICH_REMOTE_RENDER_WAIT_TIMEOUT_MS` | `0` | Max wait in ms under `wait` policy (`0` = indefinite until shutdown) |
| `IMMICH_REMOTE_RENDER_HEALTH_INTERVAL_MS` | `10000` | Background health probe interval (ms) |
| `IMMICH_REMOTE_RENDER_HEALTH_TIMEOUT_MS` | `3000` | Per-probe timeout (ms) |
| `IMMICH_REMOTE_RENDER_FAILURE_THRESHOLD` | `2` | Consecutive transport failures before tripping circuit breaker |
| `IMMICH_REMOTE_RENDER_VIDEO_TIMEOUT_MS` | `3600000` | Max request timeout for video transcodes (ms) |
| `IMMICH_REMOTE_RENDER_REQUEST_TIMEOUT_MS` | `120000` | Max request timeout for image, frame, probe, and metadata calls (ms) |
| `IMMICH_REMOTE_RENDER_PATH_MAPPINGS` | — | Optional `localPrefix=remotePrefix,...` for shared-mount fast path |
| `IMMICH_REMOTE_RENDER_WRITE_DIRECT` | `false` | Opt-in direct atomic writes to mapped output paths on shared mount |
| `IMMICH_REMOTE_RENDER_LOG_LEVEL` | `info` | `debug` \| `info` \| `warn` \| `error` |

## Renderer Environment Variables (`immich-remote-renderer` Container)

| Variable | Default | Description |
|---|---|---|
| `RENDERER_HOST` | `0.0.0.0` | Listen address |
| `RENDERER_PORT` | `3004` | Listen port |
| `RENDERER_API_KEY` | — | Required for non-loopback binds (`RENDERER_API_KEY_FILE` also supported) |
| `RENDERER_ALLOW_INSECURE_NO_AUTH` | `false` | Explicit opt-out for unauthenticated non-loopback binds |
| `RENDERER_TMP_DIR` | `/tmp/immich-remote-render` | Scratch directory for streamed uploads/outputs |
| `RENDERER_ALLOWED_ROOTS` | — | Comma-separated canonical read roots for shared-mount fast path |
| `RENDERER_ALLOWED_WRITE_ROOTS` | — | Comma-separated canonical write roots for opt-in direct writes |
| `RENDERER_MAX_UPLOAD_BYTES` | `21474836480` | Streaming upload byte limit (20 GiB) |
| `RENDERER_MAX_VIDEO_CONCURRENCY` | `2` | Max concurrent video jobs |
| `RENDERER_MAX_IMAGE_CONCURRENCY` | `min(8, cpus)` | Max concurrent image jobs |
| `RENDERER_MAX_METADATA_CONCURRENCY` | `min(8, cpus)` | Max concurrent metadata/probe jobs |
| `RENDERER_MAX_QUEUED_JOBS` | `32` | Queue depth per domain before `503 BUSY` |
| `RENDERER_MAX_SESSIONS` | `64` | Max concurrent decoded image sessions |
| `RENDERER_SESSION_TTL_MS` | `120000` | Idle TTL before auto-closing orphaned image sessions |
| `RENDERER_VIDEO_TIMEOUT_MS` | `3600000` | Max execution time for video transcodes (ms) |
| `RENDERER_REQUEST_TIMEOUT_MS` | `120000` | Max execution time for image/metadata calls (ms) |
| `RENDERER_LOG_LEVEL` | `info` | `debug` \| `info` \| `warn` \| `error` |

## Deployment Topologies

1. **Zero-Mount HTTP (Recommended Default):** Leave `IMMICH_REMOTE_RENDER_PATH_MAPPINGS` and `RENDERER_ALLOWED_ROOTS` unset. Files stream over LAN HTTP with zero shared filesystem configuration.
2. **Read-Only Shared Mount Fast Path:** Mount Immich's media library `:ro` into the renderer container at `/mnt/immich-data`, set `RENDERER_ALLOWED_ROOTS=/mnt/immich-data` on the renderer, and set `IMMICH_REMOTE_RENDER_PATH_MAPPINGS=/data=/mnt/immich-data` on `immich-server`. Inputs are read with zero copy while outputs return safely over HTTP.
3. **Direct-Write Shared Mount Fast Path:** Mount `:rw`, set `RENDERER_ALLOWED_WRITE_ROOTS=/mnt/immich-data`, and set `IMMICH_REMOTE_RENDER_WRITE_DIRECT=true`. Outputs are written atomically via `.irr.<rand>.tmp` + rename.
4. **GPU Hardware Acceleration (NVIDIA NVENC / VAAPI):** Enable the `nvidia` or `vaapi` profile in `docker/compose.renderer.yml` and select NVENC or VAAPI in Immich's Admin UI under **Administration → Settings → Video Transcoding Settings**.
