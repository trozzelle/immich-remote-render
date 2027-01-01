# ADR 0002: Hybrid File Transport and Stateful Remote Image Sessions

## Status

Accepted

## Context

Large video transcodes benefit from zero-copy access when an NFS/SMB mount is available, yet requiring shared mounts breaks zero-config deployments similar to Immich's Remote Machine Learning. Separately, Immich's `MediaService` decodes a photo once (`decodeImage`), then runs `generateThumbhash` and up to three `generateThumbnail` calls concurrently against the decoded native `Bitmap` before calling `[Symbol.dispose]()`.

## Decision

1. **Hybrid Transport:** Stream inputs and outputs over LAN HTTP by default (`application/octet-stream` + base64url `X-IRR-Options` header for single-file calls, `multipart/form-data` for `copy-tag-group`), with zero RAM buffering. When `IMMICH_REMOTE_RENDER_PATH_MAPPINGS` matches a path inside the renderer's canonical `RENDERER_ALLOWED_ROOTS`, use zero-copy local reads (falling back transparently to HTTP streaming on `409 PATH_NOT_ACCESSIBLE`). Direct writes on shared mounts are opt-in (`IMMICH_REMOTE_RENDER_WRITE_DIRECT=true` + `RENDERER_ALLOWED_WRITE_ROOTS`).
2. **Remote Image Sessions:** `decodeImage()` opens a pinned session on the renderer (`POST /v1/image/sessions`) storing the native `Bitmap` in a bounded, TTL-evicted `SessionRegistry`. Subsequent `generateThumbnail` and `generateThumbhash` calls reference the `sessionId` so raw decoded pixels never cross the network. On mid-session disconnect, `RemoteBitmap` recovers via deduplicated lazy local re-decode (`fallback`) or lazy remote session re-open (`wait`).

## Consequences

- Zero-mount deployments work immediately; NFS/SMB deployments avoid copying multi-GB videos over HTTP.
- Each photo is transferred and decoded at most once per thumbnail pipeline run, with bounded memory even if `immich-server` crashes mid-job.
