# Changelog

All notable changes to `immich-remote-render` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- Shared `@immich-remote-render/protocol` package with Zod schemas, error taxonomy, secret redaction, and lossless `exiftool-vendored` / `Buffer` wire codec.
- Self-contained Node ESM preload plugin (`@immich-remote-render/plugin`) for stock `ghcr.io/immich-app/immich-server` containers with startup contract verification, dormancy guards, hybrid HTTP + shared-mount transport, remote image sessions, multi-renderer failover, and per-domain offline policies (`wait`, `fallback`, `local`).
- Remote renderer HTTP service and Docker image (`@immich-remote-render/renderer`) layered onto `ghcr.io/immich-app/immich-server:v4.0.1` with constant-time Bearer auth, canonical path containment, per-domain concurrency semaphores, and bounded image session management.
- Compose templates (CPU, NVIDIA NVENC, VAAPI) and live Immich v4.0.1 parity verification tooling.
