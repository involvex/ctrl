# agentd

Rust process supervisor + pairing/auth sidecar for `@involvex/ctrl` (Plan §11 slices 1–2).

Spawns a child, waits for a **loopback** HTTP health URL, prints one status JSON line on stdout, then holds until stop or child exit. Also serves pairing and bearer auth (`agentd serve`) for protocol parity with `ctrl-a`. Default bind is loopback; LAN (`0.0.0.0`) is opt-in and requires `CTRL_GATEWAY_TOKEN`. The Bun gateway (`ctrl-a`) remains the production backend; contract tests stay Bun.

## Commands

```bash
# Supervise a child until healthy (or fail)
cargo run -p agentd -- run \
  --bin /path/to/binary \
  --arg '--flag' \
  --health-url http://127.0.0.1:8080/healthz \
  --health-timeout-ms 30000

# Pairing / auth HTTP (default 127.0.0.1)
# Auth: CTRL_GATEWAY_TOKEN set → bearer required (pairing + /healthz stay public)
cargo run -p agentd -- serve [--port <n>]

# Explicit LAN bind (requires CTRL_GATEWAY_TOKEN)
CTRL_GATEWAY_TOKEN=secret cargo run -p agentd -- serve --host 0.0.0.0 [--port <n>]
# or: CTRL_AGENTD_HOST=0.0.0.0 CTRL_GATEWAY_TOKEN=secret cargo run -p agentd -- serve

# Test fixture: bind 127.0.0.1:0, print port, serve GET /healthz
cargo run -p agentd -- fixture-http

# Sleep until killed (test helper)
cargo run -p agentd -- hold
```

### Status JSON (`run`)

Healthy:

```json
{
  "state": "running",
  "pid": 1234,
  "healthUrl": "http://127.0.0.1:8080/healthz"
}
```

Failed (non-zero exit):

```json
{ "state": "failed", "error": "..." }
```

### Pairing routes (`serve`)

| Method | Path                  | Auth                                                               |
| ------ | --------------------- | ------------------------------------------------------------------ |
| `GET`  | `/healthz`            | public                                                             |
| `GET`  | `/api/v1/pairing`     | public (`required`, `port`, `urls`, `lastAck`)                     |
| `POST` | `/api/v1/pairing/ack` | public (optional `{ "label" }`)                                    |
| other  |                       | `401` when `CTRL_GATEWAY_TOKEN` set and bearer/query token missing |

`urls`: loopback `http://127.0.0.1:<port>` when bound to `127.0.0.1`; LAN IPv4 URLs (UDP-route probes + ctrl-a preference scoring) when bound to `0.0.0.0`.

LAN bind without a token is refused at startup.

## Verify

```bash
cargo test -p agentd
```

## Optional Bun wire-up

Set `CTRL_AGENTD_BIN` to this binary so `@involvex/ctrl-r` `LocalOpenAiSidecar` (llama / litert) spawns `agentd run --bin … --health-url http://127.0.0.1:<port>/v1/models` instead of direct `spawn`. Unset keeps Bun direct spawn (production default).

## Out of scope

Client/desktop/CLI switchover to `agentd`, QR pairing UI, storage, and agent loop. Bun gateway remains production.
