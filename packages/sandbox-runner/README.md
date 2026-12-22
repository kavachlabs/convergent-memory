# `@cm/sandbox-runner`

Isolated HTTP sandbox runner for Convergent Memory (`POST /probe` and `GET /healthz`). Runs outside `workerd` so tier-2 room probes (`@cm/server` `SandboxAdapter`) and generalised dream probes (`@cm/dream`) never execute untrusted verification logic inside Durable Objects.

## Security & Fail-Closed Contract

- **Auth required & fail-closed:** `SANDBOX_TOKEN` is mandatory. If `SANDBOX_TOKEN` is unset or empty, both `GET /healthz` and `POST /probe` fail closed with HTTP `503`.
- **Constant-time verification:** Bearer tokens are compared via SHA-256 + `crypto.timingSafeEqual`.
- **Strict input validation:** Every `POST /probe` body is validated against `@cm/shared` (`parseRoomId`, `parseFix`, `checkFixForRoom`, `isValidRange`, `HEX64_RE`, `CLAIM_ID_RE`), rejecting tier-3 kinds and lookalike `min_version` dependency smuggling with `400`.
- **Isolated execution:** Each probe runs inside an ephemeral `mkdtempSync` directory in child `node` processes with stripped environment variables (`SANDBOX_TOKEN` and host env are never passed) and a strict `SIGTERM` -> `SIGKILL` timeout.
- **Outcome grounding:** A probe passes (`passed: true`) only when the unpatched check fails (`before_status >= 400` or `before_exit_code !== 0`) AND the patched check succeeds (`after_status < 400` and `after_exit_code === 0`). Verdicts are cached by `probe_id` in an LRU cache.

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `SANDBOX_TOKEN` | _(required)_ | Shared bearer secret; service returns `503` if unset |
| `PORT` / `SANDBOX_PORT` | `8795` | HTTP listen port |
| `HOST` | `0.0.0.0` | HTTP bind address |
| `SANDBOX_RUNNER_ID` | `cm-sandbox-runner-v1` | Closed runner identifier (`SANDBOX_RUNNER_RE`) |
| `SANDBOX_TIMEOUT_MS` | `10000` | Per-subprocess timeout in ms (clamped `50..60000`) |
| `SANDBOX_FIXTURES_DIR` | _(optional)_ | Optional directory of `<probe_id>/verify.mjs` or `<error_sig>/verify.mjs` fixture overrides |

## HTTP Endpoints

- `GET /healthz` -> `200 { ok: true, runner, cached }` when configured, `503 { ok: false, error: "sandbox_unconfigured" }` when `SANDBOX_TOKEN` is unset.
- `POST /probe` -> Accepts a `RoomSandboxProbeRequest` or `DreamSandboxProbeRequest` from `@cm/shared` and returns a `SandboxVerdict` compatible with `parseSandboxVerdict` / `verdictPasses`:
  ```json
  {
    "probe_id": "probe_123",
    "passed": true,
    "before_status": 400,
    "after_status": 200,
    "before_exit_code": 2,
    "after_exit_code": 0,
    "runner": "cm-sandbox-runner-v1",
    "duration_ms": 42,
    "cached": false
  }
  ```

## `docker-compose` Snippet

To wire the sandbox into `deploy/local-cluster/docker-compose.yml` on the `drill` TEST-NET-2 network (so `workerd` nodes and `dream` can reach it at `http://198.51.100.70:8795/probe`):

```yaml
services:
  sandbox:
    build:
      context: ../..
      dockerfile: packages/sandbox-runner/Dockerfile
    container_name: rooms-sandbox
    restart: always
    environment:
      PORT: "8795"
      SANDBOX_TOKEN: ${SANDBOX_TOKEN}
      SANDBOX_TIMEOUT_MS: "10000"
    ports:
      - "127.0.0.1:8795:8795"
    networks:
      drill:
        ipv4_address: 198.51.100.70
```

Then set `SANDBOX_URL=http://198.51.100.70:8795/probe` and the matching `SANDBOX_TOKEN` in `rooms.env` and `dream.env`.
