# `@involvex/ctrl` – Universal Agent Plan

Lokale Agent-Plattform mit Expo (Android/Web), Electron (Desktop), Bun-Gateway (`@involvex/ctrl-a`) und späterem Rust-Backend.

## 1. Leitentscheidungen

- **Gateway als eigener Prozess:** Bun + TypeScript in `packages/ctrl-a`, kompiliert mit `bun build --compile`. Eingebettet, lokaler Daemon oder LAN-Server.
- **Desktop-Shell:** Electron. Startet und überwacht das Gateway; Tray, Autostart, Updates, Secrets.
- **Mobile und Web:** Separate Expo-Apps (`apps/mobile`, `apps/web`) mit Expo Router.
- **Local-first identity:** Persona and transcript live on each client. Generators are interchangeable (on-device LiteRT, cloud via host, peer PC gateway). Opening chat does not require the gateway.
- **Gateway is the home node:** Tools, MCP, channels, backups, and append-only sync when reachable — not a requirement to chat.
- **Clients speak the gateway protocol when paired** (`@involvex/ctrl-s` / `ctrl-i`); on-device LiteRT is a local generator plug inside the same chat UI.
- **Rust später:** Backend `agentd` ersetzt das Gateway schrittweise, abgesichert durch Contract-Tests (`ctrl-t`).
- **Nicht im Scope:** Flutter, Ionic als Hauptarchitektur, alles in Rust.
- **Naming & Publish:** Siehe [Namespace_and_Design.md](Namespace_and_Design.md) und [ADR-0002](adr/ADR-0002-ctrl-naming-and-publish.md). Nur `ctrl-f5` ist publishable.
- **Quality:** Bun-native only — [CodeQuality.md](CodeQuality.md), [ADR-0003](adr/ADR-0003-bun-native-quality.md).

## 2. Architektur

```text
Electron Desktop | Expo Android | Expo Web/PWA | CLI (ctrl-f5)
        \            |              |           /
         ------- AgentClient (HTTP / WebSocket) -------
                          |
                 Gateway @involvex/ctrl-a (Bun + TS)
   Sessions | Workspaces | Agents | Jobs | Events | Auth
   Agent Loop | Tool Router | Context Builder | Permissions
   Provider Registry | MCP | Skills | Knowledge | Memory
        |                    |                  |
  Provider Adapter     Runtime Adapter    Channel Adapter
  OpenAI-kompatibel    llama-server       Webhook, Telegram
  Custom HTTP, CLI     LiteRT-LM          Discord, Slack
```

Regel: Cloud and PC providers go through the paired gateway. On-device LiteRT runs locally as a generator plug. Identity/transcript stay on the client; sync is append-only when the home node is up.

## 3. Monorepo

```text
ctrl/
├─ apps/
│  ├─ desktop/        # Electron: main, preload, renderer (Vite + React)
│  ├─ mobile/         # Expo Android
│  ├─ web/            # Expo Router Web/PWA
│  └─ cli/            # @involvex/ctrl-f5 (publishable)
├─ packages/
│  ├─ ctrl-a/         # Gateway (Bun Binary)
│  ├─ ctrl-s/         # Protocol: Zod, Events, JSON Schema / OpenAPI
│  ├─ ctrl-r/         # Runtimes & Providers
│  ├─ ctrl-z/         # Memory, SQLite, Storage
│  ├─ ctrl-space/     # Shared Matrix UI tokens / components
│  ├─ ctrl-c/         # Channels
│  ├─ ctrl-m/         # MCP Client
│  ├─ ctrl-t/         # Contract tests
│  ├─ ctrl-k/         # Knowledge
│  ├─ ctrl-i/         # Typed Agent Client
│  ├─ ctrl-x/         # Agent Core (loop, tools, context)
│  ├─ ctrl-l/         # Logger
│  ├─ ctrl-comma/     # Config
│  └─ ctrl-slash/     # Skills
├─ crates/            # later: agentd
├─ native/android-litert/
└─ docs/
```

### Scaffold vs. later packages

| Jetzt (Phase 0)                        | Später                                                                                                                             |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Root workspaces, `bunfig.toml`         | —                                                                                                                                  |
| `packages/ctrl-s`, `packages/ctrl-a`   | `ctrl-r`, `ctrl-z`, `ctrl-space`, `ctrl-c`, `ctrl-m`, `ctrl-t`, `ctrl-k`, `ctrl-i`, `ctrl-x`, `ctrl-l`, `ctrl-comma`, `ctrl-slash` |
| `apps/desktop`, `mobile`, `web`, `cli` | Electron lifecycle, LAN pairing, packaging                                                                                         |
| Docs + ADRs                            | `crates/`, `native/android-litert/`, threat-model                                                                                  |

**UI-Sharing:** Types, Hooks, API-Client, State Machines, Markdown-Renderer, Theme-Tokens und Form-Schemas über `ctrl-space` / `ctrl-i` / `ctrl-s`. Das Desktop-UI (Split-Panes, Shortcuts, Tray) bleibt **Vite + React**, nicht React Native Web als Primary.

Theme-Akzent: `#00ff66` (siehe Namespace).

## 4. Desktop-Host mit Electron

### Prozessmodell

```text
Electron Main
 ├─ Single-Instance-Lock
 ├─ Gateway-Child-Process (ctrl-a Binary, 127.0.0.1)
 ├─ Tray, Autostart, Updater, safeStorage
 └─ BrowserWindow (Renderer, Vite + React)
       └─ Preload: schmale, typisierte IPC-API
```

### Regeln

- Der Renderer nutzt HTTP/WebSocket zum Gateway. IPC nur für Native: Dateidialoge, Tray, Notifications, Autostart, Secrets.
- `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`. Jede IPC-Nachricht mit Zod (`ctrl-s`) validieren.
- CSP setzen, Navigation und `window.open` blockieren.
- SQLite liegt im Gateway (`bun:sqlite` via `ctrl-z`). Keine Native-Module-Rebuilds für Electron.
- Gateway-Token in `safeStorage`; Übergabe per Env oder Stdin.
- Sidecars (`llama-server`) verwaltet der `RuntimeManager` im Gateway (`ctrl-r`), nicht Electron.

### Gateway-Lifecycle

1. Electron startet die Binary mit zufälligem oder konfiguriertem Port.
2. Wartet auf `/healthz`.
3. Bei Absturz: Restart mit exponentiellem Backoff.
4. Beim Beenden: SIGTERM, Timeout, dann Kill.
5. Optional: Daemon-Modus nach UI-Close.

### Betriebsmodi

| Modus        | Bindung                      | Zweck                             |
| ------------ | ---------------------------- | --------------------------------- |
| embedded     | Prozess-intern oder Loopback | Android, einfache Desktop-Nutzung |
| local-daemon | 127.0.0.1:7331               | Desktop, CLI, IDE-Plugins         |
| lan-server   | 0.0.0.0:7331                 | nur explizit aktivierbar          |

LAN: Pairing-Code, Token pro Gerät, Widerruf, Origin/IP-Checks, Rate Limiting, Audit Log, optional TLS.

## 5. Provider- und Runtime-Abstraktion

Intern gilt ein kanonisches Format (in `ctrl-s`), nicht das OpenAI-Schema.

```ts
export interface ModelProvider {
  id: string;
  capabilities(): Promise<ModelCapabilities>;
  listModels(): Promise<ModelDescriptor[]>;
  generate(
    req: GenerateRequest,
    ctx: ProviderContext
  ): AsyncIterable<AgentEvent>;
  cancel?(runId: string): Promise<void>;
}

export type AgentEvent =
  | { type: 'run.started'; runId: string }
  | { type: 'message.delta'; text: string }
  | { type: 'reasoning.delta'; text: string }
  | { type: 'tool.requested'; call: ToolCall }
  | { type: 'tool.started'; callId: string }
  | { type: 'tool.completed'; callId: string; result: unknown }
  | { type: 'usage.updated'; usage: TokenUsage }
  | { type: 'run.completed'; finishReason: string }
  | { type: 'run.failed'; error: SerializedError };
```

Adapter v1 (`ctrl-r`): `OpenAICompatibleProvider`, `CliProvider`, `MockProvider`, `LlamaCppProvider`.

### Lokale Runtimes

- **Desktop:** Gateway verwaltet `llama-server` als Sidecar.
- **Android:** Zuerst externer Endpoint (Desktop-Gateway im LAN); später LiteRT-LM Native Module.

## 6. Datenmodell und Speicher

```text
Workspace
├─ Agents (Instructions, Modell, Tools, MCP, Skills, Memory- und Permission-Policy)
├─ Conversations (Messages, Runs, Tool Calls, Attachments, Branches)
├─ Knowledge Sources, Skills, MCP Servers, Provider Profiles, Policies
```

```text
data/  app.db | blobs/ | workspaces/ | skills/ | knowledge/ | models/ | logs/
```

- Secrets nicht in `app.db`: Desktop `safeStorage`, Android Keystore.
- Context, Knowledge, Memory, Skills getrennt.
- Skills ohne automatische Systemrechte — Permission Policy.
- Versionierte Migrationen; genau ein Backend besitzt die DB.

## 7. Channels

Channels (`ctrl-c`) sind dünne Transportadapter (`start`, `stop`, `sendMessage`, `onMessage`).

Reihenfolge: Webhook, Telegram, Discord, Slack, WhatsApp zuletzt.

Identitäten: `ExternalUser → ChannelIdentity → LocalUser → Workspace-Rechte`.

## 8. API

Interne API unter `/api/v1`: Workspaces, Conversations, Runs, Providers, Models, Skills, MCP, Pairing.

Kompatibilitätsschicht: `/v1/models`, `/v1/chat/completions`, `/v1/responses`, `/v1/embeddings` — Adapter auf den Core, nicht das Domain-Modell.

## 9. Phasenplan

**Phase 0 – Architecture Spike:** Bun Workspace, Expo Android/Web, Electron-Shell, `ctrl-s`, WebSocket-Streaming, Electron startet Gateway-Binary, Android verbindet sich im LAN. Abbruchkriterium: Dieselbe Conversation auf Desktop und Android, Streaming auf beiden, keine Provider-Logik in der UI.

**Phase 1 – Chat MVP:** Workspace-/Conversation-CRUD, Streaming, OpenAI-kompatibler Provider, Markdown/Code, Stop/Retry, SQLite (`ctrl-z`), Export/Import, Mock Provider.

**Phase 2 – Agent Runtime:** Tool Registry, Approval-UI, Shell-/FS-Tool mit Sandbox, Agent Profiles, Cancellation, Timeouts, Audit Log, MCP (`ctrl-m`).

**Phase 3 – Desktop Host:** Electron-Lifecycle, Tray, Autostart, Updater, `safeStorage`, `llama-server`-Sidecar, lokaler OpenAI-Endpoint, LAN-Pairing, Packaging.

**Phase 4 – Personal Knowledge:** Attachments, Extraktion, Chunking, FTS, Memory-Review-UI, Context Inspector (`ctrl-k` / `ctrl-z`). Vector/hybrid search follows in Phase 11 ([ADR-0004](adr/ADR-0004-vector-search.md)).

**Phase 5 – Channels:** Telegram, Discord, Slack, Identity Mapping, Queue/Retry, Rate Limits (`ctrl-c`).

**Phase 6 – On-Device-Inferenz (Android):** Native Module, LiteRT-LM, Capability Detection, Thermal/Battery-Policies.

**Phase 7 – Sync (host-centric):** Gateway owns the DB. Clients never sync SQLite files peer-to-peer. MVP = on-host backup snapshots (create / list / restore) of workspace exports under `data/backups/`; desktop UI + contract tests. Later = passphrase-encrypted backups. Incremental pull/push between devices is out of MVP (see §10).

**Phase 8 – Featured CLI (`ctrl-f5`):** Publishable ops tool after Sync. Full local ops: config file (`CTRL_*` / `~/.config/ctrl/config.json`), gateway start/stop/restart/status (spawn `ctrl-a`), pairing/token, workspaces + interactive/one-shot chat (`streamChat`), thin wrappers for knowledge/channels. Shell tab-completions for **bash** and **PowerShell** (`ctrl-f5 completion bash|powershell`). Speaks only HTTP/WS protocol via `ctrl-i` (prep for Rust `agentd`).

**Phase 9 – Rust-Backend (optional):** Siehe Abschnitt 11 (was Phase 8).

## 10. Nicht ins MVP

WhatsApp, Cross-Device-Konfliktlösung, autonomes Long-Term-Memory, eigener Vector-DB-Server, Model-Downloader, eingebettetes Android-LLM, Plugin-Marketplace, Multi-Agent-Orchestrierung, Internetzugriff von außen, automatische Skill-Generierung, volle OpenAI-Kompatibilität.

## 11. Weg zum Rust-Backend (`agentd`)

### Voraussetzungen

1. `ctrl-s` ist Quelle der Wahrheit (JSON Schema / OpenAPI).
2. Contract-Tests (`ctrl-t`) gegen jedes Backend über HTTP/WebSocket.
3. Ein Prozess besitzt die DB; Schema versioniert.
4. CLI spricht nur das Protokoll.

### Migrationsreihenfolge

1. RuntimeManager / Process-Manager als Rust-Sidecar.
2. Pairing, Auth, LAN-Server.
3. Storage-Layer bei Bedarf (Schema vorher einfrieren).
4. Agent Loop nur bei klarem Grund.

Typen für Rust aus dem Schema (`typify`, `progenitor`).

## 12. Contract-Test-Strategie

- **Ort:** `packages/ctrl-t`, unabhängig vom Backend; Ziel über `BASE_URL`.
- **Fixtures:** Request/Response- und Event-Sequenzen.
- **Mock Provider:** deterministische Events.
- **Prüfungen:** JSON Schema, Event-Reihenfolge, Auth/Pairing, Cancel/Timeouts, Migrationen.
- **CI:** Gegen Bun-Gateway bei jedem Commit; später parallel gegen `agentd`.

## 13. Technische Leitplanken

- Zod an jeder Prozessgrenze (`ctrl-s`), auch IPC.
- Strukturierte Events und `AbortSignal` überall.
- Provider Capability Detection.
- Migrationsfähiges SQLite; getrennte Secrets.
- Permission Policy und Audit Log.
- Standardbindung `127.0.0.1`.
- Threat Model in `docs/threat-model` vor Phase 2 und vor LAN.

## 14. ADR-0001: Electron als Desktop-Runtime

**Status:** Akzeptiert

**Kontext:** Desktop soll lokales Gateway starten, Tray, Autostart, Updates und Secrets bieten und TypeScript mit dem Monorepo teilen.

**Entscheidung:** Electron als Shell. Gateway bleibt eigener Bun-Prozess (`ctrl-a`). Renderer ist normaler Gateway-Client; IPC nur für Native.

**Konsequenzen:** Höherer RAM/Bundle akzeptiert; CI-Matrix früh; Security-Checkliste pflegen; Tauri später möglich, weil Renderer reines Web ist.

**Alternativen:** Tauri 2, Ionic/Capacitor, Flutter.

## 15. Nächste Schritte

1. Monorepo mit Bun Workspaces anlegen; `ctrl-s` und `ctrl-a` (`/healthz`) — **done**.
2. Electron-Shell mit Gateway-Lifecycle — **done**.
3. Expo-Clients im LAN + WebSocket-Demo-Stream (`/ws/v1/demo`, `@involvex/ctrl-i`) — **done**.
4. Contract-Tests (`ctrl-t`) und CI-Matrix — **done**.
5. Dependabot, SECURITY.md, tag→GitHub Release workflow — **done** (see [ci-and-releases.md](ci-and-releases.md)).
6. Phase 1 Chat MVP — **done**: `ctrl-z` SQLite, workspace/conversation/message API, `ctrl-r` providers (mock + OpenAI-compatible), Markdown chat UI, export/import, contract tests.
7. Phase 2 Agent Runtime — **done**: `ctrl-x` tool registry + sandbox shell/fs, approval gate + desktop UI, cancel/timeouts, audit log, agent profiles, `ctrl-m` MCP stdio JSON-RPC, LLM-native tool calling (OpenAI-compatible + mock `!call`).
8. Phase 3 Desktop Host — **done**: Tray + close-to-tray, autostart, electron-updater scaffold, `safeStorage` (gateway token + OpenAI key), gateway bearer auth / LAN pairing, `ctrl-r` llama-server sidecar (`CTRL_LLAMA_BIN`), packaging via electron-builder.
9. Phase 4 Personal Knowledge — **done**: `ctrl-k` extract/chunk/FTS, attachments + blobs in `ctrl-z` (schema v3), memory review + context inspector APIs/UI.
10. Phase 5 Channels — **done**: `ctrl-c` adapters (webhook + mock telegram/discord/slack), identity mapping, outbox queue/retry/rate limits, gateway hooks + desktop panel.
11. Phase 6 On-Device Inference (Android) — **done**: LiteRT-LM Expo plugin (`react-native-litert-lm`), capability probe (ABI/RAM/battery), thermal/battery policy in `ctrl-s` (re-exported from `ctrl-r`), mobile `/on-device` UI with download retries + filesystem `.litertlm` import (CDN mid-stream failures), `expo-dev-client`, release ProGuard consumer-rules plugin, `native/android-litert` docs.
12. Phase 7 Sync — **done** (MVP + 7b): host backups under `data/backups/` (`BackupStore`), `/api/v1/backups` create/list/get/restore, optional passphrase AES-256-GCM encryption, desktop panel + `ctrl-f5 backup`, contracts. No device↔device SQLite sync.
13. Phase 8 Featured CLI (`ctrl-f5`) — **done**: LAN pair QR; gateway `0.0.0.0`; Metro host auto-fill; `start`/`stop`/`status`/`chat`/`backup`; `completion bash|powershell`.
14. Phase 9 Rust `agentd` — optional. Provider selection persists in `data/provider.json` (non-secret); desktop/mobile/web provider + knowledge + tools + channels lockstep. Desktop nav panels are exclusive (one open at a time; Escape closes). Telegram Bot API real (poll + send); Discord/Slack outbound real (webhook / bot HTTP).
15. Phase 10 — Local-first chat (done this slice):
    - One chat UI with generator picker `litert` | `gateway` | `zen`; `/on-device` is model setup only.
    - Local brain (`ctrl.mobile.brain.v1`) + append-only sync when gateway health succeeds.
    - Empty Android ABI counts as arm64 for LiteRT policy; policy disables LiteRT only, not chat.
    - Standalone `android:release` = Gradle `assembleRelease` (embedded JS; no Metro `:8081`/`:8082`).
    - Out of this pass: Rust `agentd`, Discord/Slack inbound SDKs, vector search.
16. Phase 11 — Personal Knowledge vector & hybrid search (done this slice):
    - Schema v5 `knowledge_vectors` (raw `float32` BLOBs, cascade with chunks); cosine scoring in-process inside `ctrl-k` (see [ADR-0004](adr/ADR-0004-vector-search.md)).
    - `Embedder` contract in `ctrl-s`; `ctrl-r` embedders `hash` (deterministic default, offline), `openai`/`llama`/`litert` via OpenAI-compatible `/embeddings`, `off`.
    - `searchKnowledge` gains `mode: fts | vector | hybrid`; hybrid fuses `bm25` + cosine with reciprocal rank fusion (k = 60); hits gain `score` + `source`.
    - Embed on ingest (failure tolerated), `POST /api/v1/workspaces/:id/knowledge/reindex`, `GET /api/v1/embeddings` status; desktop knowledge panel gets mode picker, status line, reindex button; unit + contract tests.
    - Out of this pass: cross-workspace search (done via `/api/v1/knowledge/search`), re-embedding on model switch (use `reindex --force`), semantic reranking. ANN index: shipped as in-process HNSW (see `packages/ctrl-k/src/ann`).
17. Ship v0 (standalone daily-driver) — see [standalone-local.md](standalone-local.md), [soak-v0.md](soak-v0.md), [RELEASE-v0.md](RELEASE-v0.md). Operator soak rows may still be pending on hardware.
18. Skills + MCP configure (done this slice):
    - `@involvex/ctrl-slash` — builtin `knowledge-assistant`, `data/skills/` + `skills.json`, `applySkillsToProfile` on each run.
    - MCP persist `data/mcp.json`; gateway `POST/DELETE /api/v1/mcp/servers`, `POST /api/v1/mcp/reload`; skills `GET/POST/PATCH/DELETE /api/v1/skills`.
    - Desktop tools panel: add/remove MCP, reload, skill toggles; mobile/web skill enable.
19. Channels inbound lockstep (done this slice):
    - Discord Bot Gateway WebSocket (`MESSAGE_CREATE`) → `onInbound`; Slack Socket Mode (`apps.connections.open` + Events API envelopes) → `onInbound`.
    - Config: Discord `botToken`; Slack `botToken` + `appToken` (xapp). Without tokens, create/start/send stay no-op for contracts.
    - Desktop/mobile/web channel create UI for all four kinds; `running` = inbound connected.
20. Client parity (done this slice):
    - Mobile cascade + web chat handle `approval.requested` / `approval.resolve` (desktop already did).
    - Desktop exclusive conversations panel: list / create / switch / rename (`PATCH /api/v1/conversations/:id`).
    - Mobile/web: knowledge reindex + MCP reload buttons.
    - Out of this pass: channel-inbound approvals (no chat WS client on those runs).
    - Still parked: incremental device sync, Rust `agentd`, monetization, `ctrl-space` / `ctrl-l` / `ctrl-comma`.
21. Channel-inbound approvals (done this slice):
    - Gateway `ApprovalBroker` + `GET /ws/v1/workspaces/:workspaceId/approvals`; `ctrl-i` `streamApprovals`.
    - Channel `onInbound` audits events; fan-out includes `source` / `channelId` context.
    - No workspace listener → immediate deny (default); `CTRL_CHANNEL_APPROVAL_FALLBACK=timeout|deny`.
    - Desktop / mobile / web subscribe and show channel source badge on the approval UI.
22. Daily-driver harden + client admin parity (done this slice):
    - Contracts: bearer (tokened pass), pairing ack, models, profiles; channel approval contracts.
    - Release workflow builds Android APK + Windows; soak gate = rows 1–6 (operator Status still pending hardware).
    - Web: chat-first hub, agents/conversations/backups, knowledge mode + MCP upsert, channel delete, model picker.
    - Mobile: MCP upsert/delete, knowledge hybrid/vector/fts + embedding status, channel delete.
    - Still parked: incremental device sync, Rust `agentd`, monetization, `ctrl-space` / `ctrl-l` / `ctrl-comma`.
23. Daily-driver polish + soak prep (done this slice):
    - CLI TTY approve/deny for chat + `streamApprovals` for channel tools (non-TTY auto-deny).
    - Desktop panel extract: `ToolsPanel`, `BackupsPanel`, `ChannelsPanel`.
    - Soak matrix automated re-check; `v0.2.1` tag recipe in RELEASE-v0 (push only after hardware 1–6).
    - Still parked: incremental device sync, Rust `agentd`, monetization, `ctrl-space` / `ctrl-l` / `ctrl-comma`.
24. Conversation continuity — multi-conversation append-only sync (done this slice):
    - Shared merge + `syncClientBrain` in `@involvex/ctrl-i` (mobile/web thin wrappers).
    - Every local thread maps to its own host conversation (no `conversations[0]` fallback).
    - Pull unseen host threads into the local brain; pin `gatewayWorkspaceId` after first success.
    - Live chat `ensureGatewayConversation` uses the pinned workspace + active thread mapping.
    - Still parked: knowledge/memory replication, conflict resolution, Rust `agentd`, monetization, `ctrl-space` / `ctrl-l` / `ctrl-comma`.
25. Skills authoring UI (done this slice):
    - Desktop / mobile / web tools: create user skills (id, name, description, instructions, tool names).
    - Edit + delete for non-builtin skills; builtins remain toggle-only via existing PATCH enabled.
    - Uses existing `POST/PATCH/DELETE /api/v1/skills` (`createSkill` / `updateSkill` / `deleteSkill` in ctrl-i).
26. Device knowledge (v0.3.0 — done this slice):
    - Client brain v2: `notes` / `memory` / `chunks` with `migrateClientBrainState` from v1.
    - Append-only push/pull in `syncClientBrain` (upload notes, create memory, `GET …/knowledge/chunks`).
    - Mobile/web knowledge screens work unpaired (local FTS); vector/hybrid stays paired-gateway.
    - LiteRT turns prepend `assembleLocalContextPrefix` (pinned memory + local hits).
    - Still parked: edit/delete conflict resolution, binary blob download, Rust `agentd`, monetization, `ctrl-space` / `ctrl-l` / `ctrl-comma`.
27. Local model install (v0.4.0 — done this slice):
    - Pin one Hugging Face GGUF `downloadUrl` + `filename` on each `HfModelEntry` (Q4_K_M); unit-test URL/filename shape.
    - Desktop Providers HF catalog: Download into `userData/models/`, progress via existing download channel; skip re-fetch when the file is already on disk.
    - Persist selected GGUF path in `userData/local-llama-model.json`; `LocalBackendsManager.start('llama')` appends `-m <path>` unless `CTRL_LLAMA_ARGS` already has `-m`/`--model`.
    - Still parked at the time: edit/delete conflict resolution (shipped in §28), phone GGUF, quantization picker, auto-download of `llama-server` / `litert-lm`, Rust `agentd`, monetization, `ctrl-space` / `ctrl-l` / `ctrl-comma`.
28. Device knowledge edit/delete sync (done this slice):
    - Notes gain `updatedAt` + `deletedAt` tombstones; memory tombstones archive on the host via `PATCH /api/v1/memory/:id`.
    - Last-write-wins merge in `syncClientBrain` / `mergeGatewayKnowledge` / `mergeGatewayMemory`.
    - Host `PATCH`/`DELETE /api/v1/attachments/:id` (schema v6 `updated_at` / `deleted_at`); re-ingest without re-seeding memory.
    - Still parked: binary blob download onto the device, phone GGUF / quantization picker, auto-download of `llama-server` / `litert-lm`, Rust `agentd`, monetization, `ctrl-space` / `ctrl-l` / `ctrl-comma`.
    - Living order for remaining work: [ROADMAP.md](../ROADMAP.md).
29. Device attachment blob download (done this slice):
    - Host `GET /api/v1/attachments/:id/blob` serves raw bytes (404 when missing or soft-deleted).
    - `downloadAttachmentBlob` / `storeLocalNoteBlob` in `@involvex/ctrl-i`; mobile/web knowledge UI downloads on demand (not every sync).
    - Still parked: phone GGUF / quantization picker, auto-download of `llama-server` / `litert-lm`, Rust `agentd`, monetization, `ctrl-space` / `ctrl-l` / `ctrl-comma`.
30. Desktop HF quantization picker (done this slice):
    - `ctrl-r` catalog entries expose a short `quantizations[]` (Q4_K_M default + higher quants) with pinned HF resolve URLs.
    - Desktop Providers panel select → download uses the chosen quant filename/`-m` path.
    - Still parked: phone GGUF / multi-`.litertlm` picker, auto-download of `llama-server` / `litert-lm`, Rust `agentd`, monetization, `ctrl-space` / `ctrl-l` / `ctrl-comma`.
31. Phone model files gap (done this slice — docs only):
    - Confirmed `react-native-litert-lm` holds one resident `.litertlm`; no phone GGUF runner.
    - Documented in [standalone-local.md](standalone-local.md); no fake multi-model picker.
    - Still parked: auto-download of `llama-server` / `litert-lm`, optional app multi-path catalog, Rust `agentd`, monetization, `ctrl-space` / `ctrl-l` / `ctrl-comma`.
32. Pinned local binary fetch (done this slice):
    - Desktop Host **download known-good**: platform pin + sha256 for llama.cpp `llama-server` archives and LiteRT-LM CLI files.
    - Skips when `CTRL_LLAMA_BIN` / `CTRL_LITERT_LM_BIN` already points at a file; no silent background download.
    - Still parked: optional phone multi-path catalog, Rust `agentd`, monetization, `ctrl-space` / `ctrl-l` / `ctrl-comma`.
33. CLI leftovers / Phase 8 finish (done this slice):
    - `ctrl-f5 restart` (stop then start; reuses managed port/host meta).
    - Thin knowledge wrappers: `search` / `reindex` / `status` via `@involvex/ctrl-i`.
    - Channel add + usage for Discord (`botToken`) and Slack (`botToken` + `appToken`); completions updated.
    - Still parked at the time: optional phone multi-path catalog (shipped — app-owned catalog + replace-to-switch), Rust `agentd`, monetization, `ctrl-space` / `ctrl-l` / `ctrl-comma`. Living order: [ROADMAP.md](../ROADMAP.md).
34. Phone multi-path `.litertlm` catalog (done this slice):
    - App-owned catalog (`ctrl.mobile.litert.catalog`) + active `modelSource`; import/download upsert; forget removes list entry only.
    - Model setup lists local files; tap switches active path and unloads a different loaded engine; Load still explicit.
    - `policyRequestForSource` loosens non-E2B RAM floor; chat `generate` re-reads active source.
    - Still parked: Rust `agentd`, monetization, `ctrl-space` / `ctrl-l` / `ctrl-comma`. Living order: [ROADMAP.md](../ROADMAP.md).
35. Semantic reranking (v0.8.0 — done this slice):
    - Optional second-stage cross-encoder after hybrid RRF / vector retrieval (`CTRL_RERANK=off|llama|litert|http`; default off).
    - Cohere-style `POST /v1/rerank`; failures degrade to prior order; explicit `mode: fts` never reranks.
    - `GET /api/v1/embeddings` reports `rerank`; desktop/mobile/web status line; hit `rerankScore`.
    - Still parked: Rust `agentd`, monetization, `ctrl-space` / `ctrl-l` / `ctrl-comma`. Living order: [ROADMAP.md](../ROADMAP.md).
36. Rust `agentd` opt-in LAN bind (done this slice):
    - `agentd serve --host 0.0.0.0` (or `CTRL_AGENTD_HOST`); default remains `127.0.0.1`.
    - LAN bind refused without `CTRL_GATEWAY_TOKEN`; pairing `urls` list LAN IPv4 (ctrl-a preference order) when bound widely.
    - Public `/healthz` + pairing; bearer on other routes. No client/CLI switchover — Bun `ctrl-a` stays production LAN.
    - Still parked: `CTRL_AGENTD_BIN` sidecar wire-up, storage layer, agent loop, monetization, `ctrl-space` / `ctrl-l` / `ctrl-comma`. Living order: [ROADMAP.md](../ROADMAP.md).
37. Optional `CTRL_AGENTD_BIN` wire-up (done this slice):
    - When `CTRL_AGENTD_BIN` is set, `LocalOpenAiSidecar` (llama / litert) spawns `agentd run --bin … --arg … --health-url http://127.0.0.1:<port>/v1/models`.
    - Unset/empty keeps Bun direct `spawn` (production default). Status PID is the supervised child from agentd JSON.
    - Still parked: storage layer, agent loop, monetization, `ctrl-space` / `ctrl-l` / `ctrl-comma`. Living order: [ROADMAP.md](../ROADMAP.md).
38. Schema freeze v6 + agentd read-only storage (done this slice):
    - `ctrl-z` exports `SCHEMA_VERSION = 6` as frozen; bump only after explicit unfreeze on both Bun and Rust sides.
    - `agentd db check --path <sqlite>` opens read-only (`rusqlite` bundled), refuses non-v6, lists workspaces (camelCase JSON).
    - Bun `ctrl-a` remains the only writer; no HTTP storage routes; contract tests stay on Bun gateway.
    - Still parked: storage writes/migrations/knowledge, agent loop, monetization, `ctrl-space` / `ctrl-l` / `ctrl-comma`. Living order: [ROADMAP.md](../ROADMAP.md).
