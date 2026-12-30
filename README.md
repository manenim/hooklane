# Hooklane

Deliver a webhook to several services and recover one failed destination without sending the successful ones again. Built with NestJS, Fastify, TypeScript and PostgreSQL.

An order is paid. Fulfilment accepts it, but the notification service is offline. Hooklane records each attempt independently. Once notifications recover, an operator replays just that delivery. The receiver sees the original event ID so it can recognise duplicate work.

## Try the sandbox

Build a disposable instance with Docker. The sandbox uses a private PostgreSQL cluster and two real HTTP receivers on loopback. It discards state on shutdown and cannot target external servers.

```sh
docker build --target sandbox -t hooklane-sandbox .
docker run --rm -p 127.0.0.1:3300:3300 hooklane-sandbox
```

Open [the console](http://localhost:3300) and wait for Customer notifications to exhaust three attempts. Select **Restore & replay**. The history should show three 503s followed by a 204. Fulfilment should still have only one attempt. Use **Endpoints** to pause a receiver or take it offline again. The [interactive API](http://localhost:3300/docs) accepts the API key from the console.

## Connect a service

Use the runtime target with persistent PostgreSQL for your own HTTPS receivers. On a machine with Docker Compose, export the following variables once and persist their values in your secret store. Losing the encryption key makes existing signing secrets unreadable. Use a hostname you control.

```sh
export POSTGRES_PASSWORD="$(openssl rand -hex 24)"
export ADMIN_KEY="$(openssl rand -hex 32)"
export ENCRYPTION_KEY="$(openssl rand -hex 32)"
export DESTINATION_HOSTS="hooks.example.org"
docker compose up --build -d
export BASE=http://localhost:3300
curl -fsS -X POST "$BASE/v1/workspaces" -H "Authorization: Bearer $ADMIN_KEY"
```

Keep the admin key server-side. Set API_KEY to the returned workspace apiKey. Paste the same workspace key into the console for inspection. Register a receiver and save its signing secret from the response. Allowed destinations use exact listed hosts, HTTPS port 443, public IPv4 addresses and paths without embedded credentials, query strings or fragments.

```sh
curl -fsS "$BASE/v1/endpoints" -H "Authorization: Bearer $API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"name":"Orders","url":"https://hooks.example.org/orders","attempts":5}'

curl -fsS "$BASE/v1/events" -H "Authorization: Bearer $API_KEY" \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: paid-270' \
  -d '{"type":"order.paid","data":{"id":"ord_270","amount":1250000,"currency":"NGN"}}'
```

An HTTP 202 acknowledges durable scheduling. Repeat the second request with the same key and payload to recover the event ID. Changing the payload under a used key returns 409. Preserve the order of JSON properties on retries. Each event goes to every endpoint registered in that workspace, including paused destinations whose work waits for resume.

### Verify at the receiver

Read the exact UTF-8 request bytes before parsing JSON. The signing key is the literal string returned on registration. This Node.js example assumes lowercase header names.

```js
const { createHmac, timingSafeEqual } = require('node:crypto')
function authentic(headers, bytes, secret) {
  const id = headers['webhook-id']
  const time = headers['webhook-timestamp']
  if (!id || !/^\d+$/.test(time) || Math.abs(Date.now()/1000 - Number(time)) > 300) return false
  const expected = createHmac('sha256', secret).update(id + '.' + time + '.').update(bytes).digest()
  return (headers['webhook-signature'] || '').split(' ').some(value =>
    /^v1=[a-f0-9]{64}$/.test(value) && timingSafeEqual(expected, Buffer.from(value.slice(3), 'hex')))
}
```

Reject invalid signatures. Commit a unique receipt for the event ID alongside the business change before replying 2xx. An interrupted response can cause another attempt. During rotation Hooklane signs with both keys for five minutes.

## Architecture

```mermaid
flowchart TD
  Publisher -->|POST event| API[NestJS API]
  Console -->|Inspect or replay| API
  API -->|One transaction| PG[(PostgreSQL)]
  PG -->|Claim due work| Workers[Worker pool]
  Workers -->|Signed HTTPS| A[Fulfilment]
  Workers -->|Signed HTTPS| B[Notifications]
  Workers -->|Record outcome and schedule| PG
```

The transaction serialises publication per workspace, checks the request key and inserts one row per destination. This avoids a separate broker write. Heavy publishers in one workspace contend on that lock. Benchmark that trade-off before increasing traffic.

Workers use SKIP LOCKED to claim a delivery and reserve the next slot for its endpoint. The database transaction closes before network I/O. Workers get a 20-second lease. Only its current holder can commit an outcome. If a process dies after a receiver commits but before recording success, another worker may send the same event again. Attempt history covers outcomes recorded by the worker. Delivery order is not guaranteed.

```mermaid
stateDiagram-v2
  [*] --> Queued
  Queued --> Running : claim
  Running --> Running : reclaim expired lease
  Running --> Delivered : 2xx
  Running --> Retrying : transient failure
  Retrying --> Running : backoff elapsed
  Running --> Dead : permanent failure or exhausted
  Dead --> Queued : replay current cycle
  Delivered --> [*]
```

- A five-second timeout, connection failure, 408, 425, 429 or 5xx triggers exponential backoff with up to 25% jitter. The first delay starts at five seconds, or one second in the sandbox. Other unsuccessful responses end the cycle immediately.
- One endpoint can start at most five requests per second. Five consecutive transient failures pause new claims for that endpoint for 30 seconds. Pausing manually also leaves in-flight attempts running.
- Replay increments the cycle under a conditional update. Two operators racing to replay the same cycle produce one accepted request and one conflict. The database preserves earlier attempts.
- API keys are hashed. Signing secrets are encrypted with AES-GCM and bound to the endpoint ID. Payloads are stored in clear text. Use synthetic data in the sandbox. Demo workspaces expire after 24 hours or earlier on restart.

## Operations and verification

Use Node 22.12+, OpenSSL, and a dedicated disposable PostgreSQL database for tests. The worker tests consume pending deliveries in that database.

```sh
npm ci
TEST_DATABASE_URL=postgres://localhost/hooklane_test npm test
```

The suite exercises concurrent publication, competing workers, stale lease completion, isolation, replay races, signing, destination rules, a local TLS endpoint, OpenAPI validation and the browser console in jsdom.

For separate processes, run the API with ROLE=api and additional instances with ROLE=worker against the same database, destination allowlist and encryption key. The default starts both. Provision the schema before scaling workers. Set NODE_OPTIONS=--require=./telemetry.cjs and configure an OTLP collector for optional HTTP and PostgreSQL tracing. GET /metrics with an admin bearer key exposes process-local counters and latency on the combined service. GET /health checks database connectivity.

This first release uses a shared per-IP request limit, a 32 KiB request cap and a latest-200 delivery view. It has no per-user roles or automated retention for self-hosted event data. Before handling sensitive workloads, configure TLS termination, network egress policy, backups, retention and per-tenant limits. The sandbox runs a single instance and is intended for temporary evaluation.

[OpenAPI specification](public/openapi.json) · [Queue implementation](src/worker.ts) · [Database schema](schema.sql) · [Integration tests](tests)
