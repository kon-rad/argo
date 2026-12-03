# Edge Device Protocol (`ESP32` / Constrained Nodes)

Constrained hardware nodes such as ESP32 microcontrollers speak the same `/api/nodes` HTTPS protocol as workstations and servers without an IoT bridge. An edge firmware implements a **4-endpoint core subset** (plus optional edge-to-host job submission) using `esp_http_client`, `mbedTLS` (with a pinned root CA), `cJSON`, and NVS flash.

---

## 1. Machine Registry Declaration

Declare an edge node in the private host registry (`machines/edge-01.yaml`) with `slots: 1`, the compiled command IDs it supports, and an optional `maxPayloadBytes` ceiling:

```yaml
id: edge-01
enabled: true
slots: 1
maxPayloadBytes: 8192
commands:
  - display-card
  - led-status
```

When the device polls, the gateway enforces the effective payload limit:

```text
effectiveMaxPayloadBytes = min(machine.maxPayloadBytes, request.maxPayloadBytes)
```

Any queued job whose UTF-8 serialized `payload` exceeds `effectiveMaxPayloadBytes` is skipped for that device and left queued for larger nodes.

---

## 2. The 4-Endpoint Edge Subset

All authenticated calls send:

```http
Authorization: Bearer <host-token>
Content-Type: application/json
```

Replace `<host-token>` with the `sbn_...` credential stored in encrypted NVS after pairing.

### Step 1 — Start Pairing (`POST /api/nodes/pair/start`)

Request:

```http
POST /api/nodes/pair/start HTTP/1.1
Host: board.example.com
Content-Type: application/json

{
  "machine": "edge-01"
}
```

Response (`200 OK`, `Cache-Control: no-store`):

```json
{
  "code": "ABCD-EFGH",
  "deviceCode": "<43-char-poll-code>",
  "expiresAt": "2026-12-02T16:10:00.000Z",
  "intervalSeconds": 3
}
```

Display `code` (`ABCD-EFGH`) on the device screen or serial console. The owner opens `https://board.example.com/pair`, verifies the code matches, and approves `edge-01`.

### Step 2 — Poll Pairing (`POST /api/nodes/pair/poll`)

Request (repeat every `intervalSeconds` until approved or expired):

```http
POST /api/nodes/pair/poll HTTP/1.1
Host: board.example.com
Content-Type: application/json

{
  "deviceCode": "<43-char-poll-code>"
}
```

Response while pending (`200 OK`):

```json
{
  "status": "pending"
}
```

Response once approved (`200 OK`):

```json
{
  "status": "approved",
  "machine": "edge-01",
  "token": "<host-token>"
}
```

Persist `token` into an encrypted NVS partition (`hosts/token`) and discard `deviceCode`.

### Step 3 — Wake & Long-Poll (`POST /api/nodes/poll`)

An edge node wakes on timer or interrupt and calls `POST /api/nodes/poll` (or `POST /api/nodes/queue/poll`) with its memory budget (`maxPayloadBytes`) and optional long-poll hold window (`waitMs`, clamped to `0..25000` ms, accepted in the JSON body or as `?waitMs=...`):

```http
POST /api/nodes/poll HTTP/1.1
Host: board.example.com
Authorization: Bearer <host-token>
Content-Type: application/json

{
  "protocol": "v1",
  "maxPayloadBytes": 8192,
  "waitMs": 10000
}
```

Response when no matching job arrives within `waitMs` (`200 OK`):

```json
{
  "item": null
}
```

The device can enter deep sleep immediately when `item` is `null`.

A node that can run only some item types adds `"acceptedTypes": ["command"]` (1 to 16 type names). The server applies it in the candidate query, before any row is locked or reserved, so other items stay queued for a worker that can handle them. An empty list is refused with 400. Without the field every type is offered.

Response when a matching job is claimed (`200 OK`):

```json
{
  "item": {
    "protocolVersion": 1,
    "id": "nj_0123456789abcdef0123",
    "type": "command",
    "subtype": "display-card",
    "schemaVersion": 1,
    "idempotencyKey": "card-display-001",
    "source": {
      "kind": "owner",
      "actor": "owner",
      "host": null
    },
    "cardId": null,
    "target": {
      "mode": "machine",
      "machineId": "edge-01"
    },
    "requirements": {},
    "effectClass": "idempotent_with_key",
    "payload": {
      "title": "Build Green",
      "lines": ["All checks passed"]
    },
    "artifacts": [],
    "lease": {
      "attemptId": "att_fedcba9876543210fedc",
      "generation": 1,
      "registryRevision": "0000000000000000000000000000000000000000000000000000000000000000",
      "deadlineAt": "2026-12-02T16:05:00.000Z",
      "heartbeatIntervalMs": 30000
    }
  }
}
```

If the TCP connection drops while long-polling, the server cancels the wait via `AbortSignal` and releases the request handler immediately.

### Step 4 — Execute & Finish (`POST /api/nodes/attempts/:id/finish`)

After running the compiled handler, report the fenced terminal outcome:

```http
POST /api/nodes/attempts/att_fedcba9876543210fedc/finish HTTP/1.1
Host: board.example.com
Authorization: Bearer <host-token>
Content-Type: application/json

{
  "generation": 1,
  "outcome": "succeeded",
  "result": {
    "displayed": true
  }
}
```

Response (`200 OK`):

```json
{
  "attemptId": "att_fedcba9876543210fedc",
  "state": "succeeded",
  "jobState": "succeeded"
}
```

Valid `outcome` values are `"succeeded"`, `"failed"`, `"cancelled"`, and `"unknown"`. Re-sending the exact same terminal outcome for `(attemptId, generation)` is idempotent (`200 OK`). A stale or mismatched fence returns `409 Conflict`.

---

## 3. NVS Brownout-Safe Receipt Persistence

Battery-powered nodes can brown out or lose Wi-Fi between executing a physical action (printing, toggling a relay, updating an e-ink screen) and receiving the `200 OK` from `/finish`. Follow this NVS state machine so an action never double-executes:

1. **Before polling:** Check NVS slot `hosts/pending_finish`.
   - If a pending receipt `{ attemptId, generation, outcome, result }` is present, POST it to `/api/nodes/attempts/:attemptId/finish` first.
   - On `200 OK` or `409 Conflict`, erase `hosts/pending_finish` and proceed to normal polling.
   - On network/5xx error, back off and retry on next wake without polling for new work.
2. **After claiming an item:** Dispatch to the compiled handler for `item.subtype`.
3. **Immediately after handler completion (before HTTP finish):** Write `{ attemptId, generation, outcome, result }` to NVS slot `hosts/pending_finish` and commit NVS.
4. **Deliver finish:** Call `POST /api/nodes/attempts/:attemptId/finish`.
5. **Clear receipt:** On `200 OK` or `409 Conflict`, erase `hosts/pending_finish` and return to sleep or the next poll.

---

## 4. Edge-to-Host Triggers (`POST /api/nodes/items`)

An edge device can also trigger work on a paired workstation or build node (e.g., `worker-01`) through the same gateway using `POST /api/nodes/items`:

```http
POST /api/nodes/items HTTP/1.1
Host: board.example.com
Authorization: Bearer <host-token>
Content-Type: application/json

{
  "type": "command",
  "subtype": "word-count",
  "schemaVersion": 1,
  "idempotencyKey": "edge-01:btn:1733155200",
  "targetMachine": "worker-01",
  "payload": {
    "text": "hello from edge sensor"
  }
}
```

Response (`201 Created`):

```json
{
  "id": "nj_abcdef0123456789abcd",
  "state": "queued",
  "approvalMode": "auto",
  "type": "command",
  "subtype": "word-count",
  "idempotencyKey": "edge-01:btn:1733155200"
}
```

Because `idempotencyKey` is deduplicated per `(workspace, actor, idempotencyKey)`, retrying a button trigger after a transient Wi-Fi drop will never enqueue a duplicate job.

---

## 5. Conformance Checklist

- **TLS:** Verify the server certificate against a pinned root CA bundle in `mbedTLS`; never disable certificate verification.
- **Buffer bounds:** Always pass `maxPayloadBytes` matching the device's `cJSON` heap budget and declare the same ceiling in `machines/<id>.yaml`.
- **Long-poll cap:** Keep `waitMs` within `0..25000` ms and set the HTTP client read timeout to at least `waitMs + 5000` ms.
- **Idempotency:** Always persist `hosts/pending_finish` in NVS before posting `/finish`, and include a deterministic `idempotencyKey` on every `POST /api/nodes/items` call.
