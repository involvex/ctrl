# agentd

Rust process supervisor sidecar for `@involvex/ctrl` (Plan §11 slice 1).

Spawns a child, waits for a **loopback** HTTP health URL, prints one status JSON line on stdout, then holds until stop or child exit. The Bun gateway (`ctrl-a`) remains the production backend; contract tests stay Bun.

## Commands

```bash
# Supervise a child until healthy (or fail)
cargo run -p agentd -- run \
  --bin /path/to/binary \
  --arg '--flag' \
  --health-url http://127.0.0.1:8080/healthz \
  --health-timeout-ms 30000

# Test fixture: bind 127.0.0.1:0, print port, serve GET /healthz
cargo run -p agentd -- fixture-http

# Sleep until killed (test helper)
cargo run -p agentd -- hold
```

### Status JSON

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

## Verify

```bash
cargo test -p agentd
```

## Out of scope (this slice)

Pairing/auth/LAN, storage, agent loop, and wiring `CTRL_AGENTD_BIN` into llama/litert sidecars.
