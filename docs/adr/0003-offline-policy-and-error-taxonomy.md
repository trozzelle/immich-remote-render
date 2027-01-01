# ADR 0003: Per-Domain Offline Policies and Strict Error Taxonomy

## Status

Accepted

## Context

Remote renderers on home LANs may be rebooted, asleep, or temporarily saturated by other workloads. Treating deterministic media failures (e.g., an unsupported codec or hardware-decode mismatch) the same as network outages would either trip circuit breakers unnecessarily or break Immich's own 3-tier transcode hardware-acceleration fallback loop (`hwaccel decode+encode` → `sw decode + hwaccel encode` → `CPU`).

## Decision

1. **Strict Error Taxonomy:**
   - Transport/timeout/`502`/`504` errors map to `RendererUnavailableError` and increment the circuit breaker.
   - Concurrency/queue saturation maps to `503 BUSY` (`RendererBusyError`) and triggers immediate spillover to the next healthy renderer without tripping the circuit breaker.
   - Deterministic `ffmpeg`/`ffprobe`/`@immich/native-core`/`exiftool` errors map to `422 MEDIA_ERROR` (`MediaExecutionError`), never trip the circuit breaker, and re-throw directly to Immich.
2. **Per-Domain Offline Policy (`wait` | `fallback` | `local`):**
   - Configured independently for `video`, `thumbnail`, and `metadata`.
   - `wait` parks on an event-driven health waiter with zero host CPU (while BullMQ renews the job lock automatically) and aborts cleanly on `SIGINT`/`SIGTERM`.
   - `fallback` invokes the unmodified local Immich repository method in-process.
   - `local` disables remote routing for that domain.

## Consequences

- Heavy video jobs can safely wait for a remote GPU host without burning low-power host CPU or failing BullMQ retries, while lighter jobs can optionally fall back locally.
- Immich's native transcode fallback loop continues to function identically on remote GPUs.
