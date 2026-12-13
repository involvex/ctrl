# ROADMAP

Living backlog for `@involvex/ctrl`. Historical phase notes stay in [docs/Plan.md](docs/Plan.md). Operator soak stays in [docs/soak-v0.md](docs/soak-v0.md).

Root `package.json` is `0.9.0` (Release workflow syncs artifact names from the tag). Published on `origin`: `v0.2.0`, `v0.3.0`, `v0.4.0`, `v0.5.0` (APK incomplete), `v0.5.1`, `v0.6.0`, `v0.7.0`, `v0.8.0`, `v0.8.1`, `v0.8.2`, `v0.9.0`. Optional `v0.2.1` remains soak-gated.

## Now

_(empty — promote from Later when ready)_

## Next

_(empty)_

## Later

- [ ] Rust `agentd` storage writes / migrations / knowledge — schema v6 is frozen; agent loop only with a clear reason; contract tests stay Bun.
- [ ] Monetization — sponsors in [docs/funding.md](docs/funding.md); needs an explicit product decision before any billing code.
- [ ] Extract `ctrl-space`, `ctrl-l`, `ctrl-comma` — only when a second caller needs shared UI tokens, logging, or config.
- [ ] Non-MVP from Plan §10 — WhatsApp, plugin marketplace, multi-agent orchestration, inbound internet exposure, automatic skill generation, full OpenAI compatibility, separate vector database.

## Operator (not agent work)

- [ ] Soak rows 1–6 in [docs/soak-v0.md](docs/soak-v0.md) — pending on your hardware; do not push `v0.2.1` until green ([docs/RELEASE-v0.md](docs/RELEASE-v0.md)). Cutting `v0.5.0` does not mark soak pass.
- [x] Cut `v0.3.0` / `v0.4.0` for device knowledge and local model install (on `origin`).
- [x] Cut `v0.5.0` — knowledge edit/delete + attachment blobs + HF quant picker + pinned local-bin fetch ([docs/RELEASE-v0.md](docs/RELEASE-v0.md)). Android APK job failed (foojay portal); use `v0.5.1`.
- [x] Cut `v0.5.1` — skip flaky foojay-resolver portal fetch so Release publishes APK ([docs/RELEASE-v0.md](docs/RELEASE-v0.md)).
- [x] Cut `v0.6.0` — CLI leftovers: restart, knowledge wrappers, Discord/Slack channel add ([docs/RELEASE-v0.md](docs/RELEASE-v0.md)).
- [x] Cut `v0.7.0` — phone multi-path `.litertlm` catalog, replace-to-switch; APK + Windows assets on Release ([docs/RELEASE-v0.md](docs/RELEASE-v0.md)).
- [x] Share phone LiteRT catalog — free announcement draft in [SHARE.md](SHARE.md) (human posts; agent does not publish).
- [x] Cut `v0.8.0` — optional semantic rerank after hybrid RRF (`CTRL_RERANK`; default off) ([docs/RELEASE-v0.md](docs/RELEASE-v0.md)).
- [x] Cut `v0.8.1` — Rust `agentd` process supervisor sidecar + `bun run release` ([docs/RELEASE-v0.md](docs/RELEASE-v0.md)).
- [x] Cut `v0.8.2` — `agentd` loopback pairing / bearer auth ([docs/RELEASE-v0.md](docs/RELEASE-v0.md)).
- [x] Cut `v0.9.0` — `agentd` opt-in LAN bind + optional `CTRL_AGENTD_BIN` sidecar wire-up ([docs/RELEASE-v0.md](docs/RELEASE-v0.md)).

## Done

- [x] Phases 0–8 (architecture through featured CLI)
- [x] Local-first chat (LiteRT | gateway | zen)
- [x] Vector / hybrid search + in-process HNSW
- [x] Skills + MCP config
- [x] Discord / Slack inbound
- [x] Channel-inbound tool approvals
- [x] Multi-conversation append-only sync
- [x] Skills authoring UI
- [x] Device knowledge (local notes / memory / chunks) — v0.3.0 features
- [x] Desktop HF GGUF download + llama `-m` — v0.4.0 features
- [x] Device knowledge edit/delete sync with last-write-wins tombstones
- [x] Device attachment blob download (`GET /api/v1/attachments/:id/blob`, on-demand mobile/web)
- [x] Desktop HF quantization picker (Q4_K_M / Q5_K_M or Q6_K / Q8_0 per model)
- [x] Phone model files gap documented — one resident `.litertlm`, no phone GGUF runner; no fake picker
- [x] Known-good fetch of `llama-server` / `litert-lm` (pinned URL + sha256; skip when CTRL_*_BIN set)
- [x] CLI leftovers — `ctrl-f5 restart`, knowledge search/reindex/status, Discord/Slack channel add + usage
- [x] Phone multi-path `.litertlm` catalog (replace-to-switch; one engine; no phone GGUF)
- [x] Semantic reranking — optional cross-encoder second stage after RRF (`CTRL_RERANK`; default off)
- [x] Rust `agentd` process manager — spawn, loopback HTTP health, status JSON, stop; Bun gateway unchanged (`cargo test -p agentd`)
- [x] Rust `agentd` loopback pairing / bearer auth — `serve` on `127.0.0.1`; mirrors `ctrl-a` public pairing paths + `CTRL_GATEWAY_TOKEN`; Bun gateway remains production
- [x] Rust `agentd` opt-in LAN bind — `serve --host 0.0.0.0` (or `CTRL_AGENTD_HOST`); requires `CTRL_GATEWAY_TOKEN`; pairing lists LAN URLs; production LAN stays on `ctrl-a`
- [x] Optional `CTRL_AGENTD_BIN` wire-up for llama/litert sidecars — Bun `LocalOpenAiSidecar` spawns `agentd run` when set; unset keeps direct spawn (production)
- [x] Freeze `ctrl-z` schema v6 + Rust `agentd` read-only storage slice — `agentd db check --path`; Bun `ctrl-a` remains the only writer; contract tests stay Bun
