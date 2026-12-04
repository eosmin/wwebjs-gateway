# System endpoints

Probes, the metrics scrape and the system report. None of them needs a session.

| Route | Auth | Answers |
| --- | --- | --- |
| `GET /health` | public | Liveness: `200` while the process runs. It does not look at Postgres or Redis, so an orchestrator does not restart a process that only needs its dependencies back, and it stays `200` during shutdown. |
| `GET /ready` | public | Readiness: `200` when Postgres and Redis answer, the folder of the saved logins (`WWEBJS_DATA_PATH`) is writable and the gateway is not shutting down, `503` otherwise. |
| `GET /metrics` | `METRICS_TOKEN` bearer or an admin key | Prometheus text format; the series are listed in [metrics.md](metrics.md). |
| `GET /v1/system/info` | admin key | Gateway, whatsapp-web.js and Node versions, uptime, the session count per status, and the status and WhatsApp Web version of each session, marked as verified or not. |

## Readiness

Both probes are built on `@nestjs/terminus` and answer its result format. `/ready` pings Postgres
(`SELECT 1`) and Redis (`PING`) on every call, each bounded to 2 seconds, checks that the folder of the
saved logins (`dataPath`) is writable, and says which one failed:

```json
{
  "status": "error",
  "info": { "postgres": { "status": "up", "responseTime": 3 } },
  "error": { "redis": { "status": "down", "responseTime": 2001 } },
  "details": {
    "postgres": { "status": "up", "responseTime": 3 },
    "redis": { "status": "down", "responseTime": 2001 },
    "dataPath": { "status": "up", "responseTime": 1 }
  }
}
```

`status` is `ok` (200), `error` (503) or `shutting_down` (503). On `SIGTERM`/`SIGINT` Terminus
marks the result `shutting_down` before the connections close, so the balancer stops sending
traffic while in-flight work drains; `/health` then reports `shutting_down` with `200`. Use `/ready`
for the platform health check and `/health` for liveness. A failing check is logged as a warning
with the name and the reason of each indicator that is down. The reason is never in the answer:
the route is public and the message of a driver error can name hosts, ports and users.

## Metrics access

```bash
curl -H "Authorization: Bearer $METRICS_TOKEN" http://localhost:3000/metrics
```

The route is public for the API key guard and checks its own credentials: the bearer must equal
`METRICS_TOKEN` (compared in constant time), or the request must carry an admin key. When
`METRICS_TOKEN` is not set only an admin key works. Anything else is `401 UNAUTHORIZED`; a session
key is `403 INSUFFICIENT_SCOPE`.

## System info

```json
{
  "gatewayVersion": "0.0.0",
  "wwebjsVersion": "1.34.8",
  "nodeVersion": "24.20.0",
  "uptimeSeconds": 3600,
  "verifiedWwebBuild": "2.3000.1000000000",
  "sessions": {
    "total": 2,
    "byStatus": { "ready": 1, "qr": 1, "failed": 0 },
    "items": [
      { "id": "support-line", "status": "ready", "wwebVersion": "2.3000.1000000000", "wwebBuildVerified": true },
      { "id": "sales", "status": "qr", "wwebVersion": null, "wwebBuildVerified": null }
    ]
  }
}
```

The versions are those of `package.json` (whatsapp-web.js is pinned to an exact version) and of the
running Node. `byStatus` has every status, zero included. `items` lists every session; `wwebVersion` is
read from the page of a session that is ready, and is `null` for any other (or when the page does not
answer in time), so one stuck browser never fails the report. `verifiedWwebBuild` is the value of
`WWEB_VERIFIED_BUILD` (`null` when unset) and `wwebBuildVerified` says whether the session runs it:
`false` is "build not verified", `null` means there is nothing to compare (none named, or no
`wwebVersion`). The pages are asked in parallel and each call is bounded by `WA_CALL_TIMEOUT_MS`, so the report takes at most that long. The `status` of a session that runs is the one in memory, which can be a moment ahead of the stored row.

## Finding the cause of a `502 WHATSAPP_ERROR`

The error an API client gets says only what failed (`sendMessage failed`): the text of the library can hold chat ids and numbers. The cause stays in the log, one line per failed call into whatsapp-web.js (every operation, `initialize` included), at `warn` level for the faults (`PAGE_ERROR`, `MAPPING`, `AFTER_DISPATCH`, `UNKNOWN`) and at `debug` for what a busy gateway makes routine (`TIMEOUT`, `BROWSER_GONE`, `GATEWAY_ERROR`, `CHAT_NOT_FOUND`):

```
sendMessage failed [PAGE_ERROR] (Error): Data passed to getter must include an id property
```

The line is `<operation> failed [<code>] (<error type>): <message>`, and the session is in the logger name (`WwebjsAdapter:<sessionId>`). The code does not change with the wording of the library: `PAGE_ERROR` (WhatsApp Web or the library failed), `TIMEOUT`, `BROWSER_GONE` (the browser or the page went away), `MAPPING` (our mapper could not read the answer), `AFTER_DISPATCH` (the library failed after the page sent the message, so the outcome is unknown), `GATEWAY_ERROR` (an error of the gateway itself) and `UNKNOWN`. In the message, chat ids are replaced by `[id]`, digit runs of 7 or more by `#`, long opaque tokens that mix letters and digits (a QR string, for one) by `[redacted]`, and it is cut at 200 characters; the text of a message is never logged.
