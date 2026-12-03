# agentd

Rust process supervisor + loopback pairing/auth sidecar for `@involvex/ctrl` (Plan §11 slices 1–2).

Spawns a child, waits for a **loopback** HTTP health URL, prints one status JSON line on stdout, then holds until stop or child exit. Also serves loopback pairing and bearer auth (`agentd serve`) for protocol parity with `ctrl-a`. The Bun gateway (`ctrl-a`) remains the production backend; contract tests stay Bun.

## Commands

```bash
# Supervise a child until healthy (or fail)
cargo run -p agentd -- run \
  --bin /path/to/binary \
  --arg '--flag' \
  --health-url http://127.0.0.1:8080/healthz \
  --health-timeout-ms 30000

# Loopback pairing / auth HTTP (127.0.0.1 only)
# Auth: CTRL_GATEWAY_TOKEN set → bearer required (pairing + /healthz stay public)
cargo run -p agentd -- serve [--port <n>]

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
| `GET`  | `/api/v1/pairing`     | public (`required`, `port`, loopback `urls`, `lastAck`)            |
| `POST` | `/api/v1/pairing/ack` | public (optional `{ "label" }`)                                    |
| other  |                       | `401` when `CTRL_GATEWAY_TOKEN` set and bearer/query token missing |

This slice is **loopback protocol parity** only. No `0.0.0.0` bind, QR, or client switchover.

## Verify

```bash
cargo test -p agentd
```

## Out of scope

LAN bind (`0.0.0.0`), storage, agent loop, and wiring `CTRL_AGENTD_BIN` into llama/litert sidecars.
