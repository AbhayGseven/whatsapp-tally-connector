# WhatsApp Connector — HTTP API Reference

The WhatsApp Tally Connector exposes a local HTTP API (version `v1`) for sending
WhatsApp messages, managing groups, checking numbers, and receiving events via
webhooks. It is served by the desktop app itself and sends through the linked
WhatsApp number(s).

---

## 1. Base URL

The API server runs on the PC where the connector is installed.

| Access | Base URL |
|--------|----------|
| Same PC | `http://127.0.0.1:8085/v1` |
| LAN (if "Allow LAN" is on) | `http://<pc-ip>:8085/v1` |
| Public (via tunnel) | `https://<your-tunnel-domain>/v1` |

The port (default **8085**) and public mode are set on the app's **WhatsApp API** page.

> The API server only runs while:
> - the API is **enabled** on the WhatsApp API page, **and**
> - the subscription is **active** and includes the WhatsApp API, **and**
> - the license was confirmed with the license server within the last hour.

---

## 2. Authentication

Every endpoint **except** `GET /v1/health` requires an API key, created on the
WhatsApp API page (up to 10 keys). Send it as either header:

```
Authorization: Bearer <api-key>
```
or
```
X-API-Key: <api-key>
```

Missing or invalid key → **401 `invalid_key`**.

---

## 3. Common behaviors

### 3.1 Sending is asynchronous (jobs)
`POST /v1/messages/text`, `/messages/media`, and group actions **queue a job** and
return a `job_id` immediately with HTTP **202** (`status: "queued"`). The message is
actually sent later through the connector's action queue (which enforces rate limits
and waits if WhatsApp is not connected).

To get the result:
- **Poll** `GET /v1/jobs/{job_id}`, or
- **Subscribe** to the `job.completed` webhook, or
- Pass `"wait": <seconds>` (max **10**) in the request body to block until it
  finishes; if it finishes in time you get HTTP **200** with the final status,
  otherwise **202** and the `job_id` to poll.

### 3.2 Idempotency
Send header `Idempotency-Key: <your-id>` on send requests. A repeat within **24 hours**
returns the original job (with `"duplicate": true`) instead of sending again. Use it
to make retries safe.

### 3.3 Rate limits
- **Per API key:** `requestsPerMinute` (default **60**) → over limit returns **429 `rate_limited`**.
- **Daily messages:** if your plan sets a daily message limit → **429 `daily_limit_reached`**.
- **New/joined groups:** capped per hour → **429 `group_limit_reached`**.

### 3.4 Recipient format (`to`, `phone`, member lists)
- **Phone:** digits with country code, 8–15 digits, no `+` needed. e.g. `919876543210`.
  (`+`, spaces, `()`, `.`, `-` are stripped.)
- **Group:** a group id like `120363000000000000@g.us`.
- Member lists (`members`, `add`, `remove`, `promote`, `demote`, `approve`, `reject`)
  are arrays of phone numbers; **max 50 per request**.

### 3.5 Choosing which number sends (`from`)
If multiple WhatsApp numbers are linked, set `"from": "<phone or label>"` to pick one,
or set a default on the WhatsApp API page. With one linked number it is used
automatically. A logged-out number → **409 `account_not_connected`**.

---

## 4. Errors

All errors are JSON:

```json
{ "ok": false, "error": "<code>", "message": "<human text>" }
```

| HTTP | `error` code | Meaning |
|------|--------------|---------|
| 400 | `validation_error` | Body is not valid JSON / not an object |
| 401 | `invalid_key` | Missing or wrong API key |
| 402 | `subscription_inactive` | Subscription not active |
| 403 | `api_not_in_plan` | Plan does not include the WhatsApp API |
| 404 | `not_found` | No such endpoint |
| 405 | `method_not_allowed` | Wrong HTTP method for the path |
| 409 | `account_not_connected` | The chosen number is logged out |
| 413 | `validation_error` | Media larger than the limit (default 16 MB) |
| 422 | `validation_error` | A field is missing or malformed |
| 429 | `rate_limited` / `daily_limit_reached` / `group_limit_reached` | Too many requests |
| 503 | `license_unverified` | License not confirmed with server in the last hour |

---

## 5. Endpoints

### 5.1 Health

```
GET /v1/health          (no auth)
```
```json
{ "ok": true, "service": "whatsapp-tally-connector", "ready": true }
```
`ready: false` means a subscription/license problem is blocking the API.

---

### 5.2 List linked numbers

```
GET /v1/accounts
```
```json
{
  "ok": true,
  "accounts": [
    { "id": "7ee6…", "label": "WhatsApp 1", "phone": "919651292995",
      "status": "connected", "default": true }
  ]
}
```
`status`: `connected` | `connecting` | `disconnected` | `logged_out` | `unknown`.

---

### 5.3 Send a text message

```
POST /v1/messages/text
```
**Body**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `to` | string | ✅ | Phone (with country code) or group id |
| `text` | string | ✅ | Max **4096** chars |
| `from` | string | — | Which linked number sends |
| `wait` | number | — | Seconds to wait for the result (max 10) |

**Example**
```bash
curl -X POST http://127.0.0.1:8085/v1/messages/text \
  -H "Authorization: Bearer <key>" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: invoice-5521" \
  -d '{"to":"919876543210","text":"Your invoice is ready."}'
```

**Response (202)** — see [Job object](#55-job-status).

---

### 5.4 Send media (document / image / audio / video)

```
POST /v1/messages/media
```
Provide **either** `url` **or** `base64` (not both).

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `to` | string | ✅ | Phone or group id |
| `url` | string | one of | Public `http(s)` link; connector downloads it |
| `base64` | string | one of | Base64 file content |
| `mimetype` | string | — | e.g. `application/pdf`; inferred from filename if omitted |
| `filename` | string | — | Shown to the recipient |
| `caption` | string | — | Max **1024** chars |
| `from` | string | — | Which linked number sends |
| `wait` | number | — | Seconds to wait (max 10) |

Max size: **16 MB** (configurable as `maxMediaMb`). Over → **413**.

**Example (by URL)**
```bash
curl -X POST http://127.0.0.1:8085/v1/messages/media \
  -H "Authorization: Bearer <key>" \
  -H "Content-Type: application/json" \
  -d '{"to":"919876543210","url":"https://example.com/invoice.pdf","caption":"Invoice #5521"}'
```

**Response (202)** — a [Job object](#55-job-status).

---

### 5.5 Job status

```
GET /v1/jobs/{job_id}
```
```json
{
  "ok": true,
  "job_id": "job_1a2b…",
  "type": "send_text",
  "status": "sent",
  "from": "919651292995",
  "to": "919876543210",
  "created_at": "2026-12-12T10:00:00.000Z",
  "finished_at": "2026-12-12T10:00:02.000Z",
  "wa_message_id": "3EB0…",
  "delivery": { "status": "delivered", "delivered_at": "…", "read_at": null },
  "result": "Sent to 919876543210.",
  "error": null
}
```
`status`: `queued` | `running` | `sent` | `failed`.
On failure, `error` is `{ "code": "...", "message": "..." }`.

---

### 5.6 Check if a number is on WhatsApp

```
POST /v1/numbers/check
```
**Body:** `{ "phone": "919876543210" }` → returns a job; poll `/v1/jobs/{id}` for the result.

---

## 6. Groups

### List groups
```
GET /v1/groups
```
```json
{ "ok": true, "groups": [
  { "group_id": "1203…@g.us", "name": "Sales", "size": 42,
    "i_am_admin": true, "from": "919651292995" }
] }
```

### Group details
```
GET /v1/groups/{group_id}
```
Returns `group_id`, `name`, `size`, `i_am_admin`, settings, and `members`
(`[{ "phone": "...", "admin": true|false }]`).

### Create a group
```
POST /v1/groups
```
| Field | Required | Notes |
|-------|----------|-------|
| `name` | ✅ | Max 100 chars |
| `members` | — | Array of phones (max 50) |
| `description` | — | Max 2048 chars |

### Join via invite
```
POST /v1/groups/join
```
**Body:** `{ "invite": "https://chat.whatsapp.com/XXXXXXXX" }` (full link or just the code).

### Update members
```
POST /v1/groups/{group_id}/members
```
**Body:** `{ "add": [...], "remove": [...], "send_invite_to_failed": true }`

### Manage admins
```
POST /v1/groups/{group_id}/admins
```
**Body:** `{ "promote": [...], "demote": [...] }`

### Invite link
```
POST /v1/groups/{group_id}/invite
```
**Body:** `{ "reset": false }` — returns the current link; `reset: true` makes a new one.

### Join requests
```
POST /v1/groups/{group_id}/requests
```
**Body:** `{ "approve": [...], "reject": [...] }`

### Leave
```
POST /v1/groups/{group_id}/leave
```

> Group actions are asynchronous: each returns a `job_id`; poll `/v1/jobs/{id}`.

---

## 7. Webhooks

Register a URL to receive events pushed from the connector.

### Manage webhooks
```
GET    /v1/webhooks                 list
POST   /v1/webhooks                 { "url": "...", "events": [...] }   → returns secret (201)
DELETE /v1/webhooks/{id}            remove
POST   /v1/webhooks/{id}/test       send a test "ping"
```
On create, the response includes a one-time **`secret`** (`whsec_…`) — store it to
verify signatures. If `events` is empty, **all** events are sent.

### Event types
| Event | Fires when |
|-------|-----------|
| `message.received` | A message arrives to a linked number |
| `message.status` | A message you sent is delivered / read / played |
| `job.completed` | Any API job finishes (sent or failed; result included) |
| `account.status` | A number connects / disconnects / logs out / is removed |
| `group.members` | People join / leave / are promoted / demoted |
| `group.updated` | Group name, description, or settings change |
| `group.join_request` | Someone requests to join a group |

### Delivery format
The connector POSTs JSON to your URL:

```http
POST <your-url>
Content-Type: application/json
User-Agent: WhatsApp-Tally-Connector-Webhook/1
X-GWT-Event: message.received
X-GWT-Delivery: <delivery-id>
X-GWT-Timestamp: <unix-seconds>
X-GWT-Signature: sha256=<hex>
```
```json
{ "id": "evt_…", "event": "message.received",
  "created_at": "2026-12-12T10:00:00.000Z", "data": { } }
```

### Verifying the signature
Compute HMAC-SHA256 over `"<X-GWT-Timestamp>." + <raw request body>` using your
webhook **secret**, hex-encode it, and compare to `X-GWT-Signature` (after the
`sha256=` prefix). Reject if it doesn't match.

```js
// Node.js example
import crypto from 'node:crypto';
function verify(secret, timestamp, rawBody, signatureHeader) {
  const expected = 'sha256=' + crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.`).update(rawBody)
    .digest('hex');
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signatureHeader));
}
```
Respond with HTTP **2xx** to acknowledge; non-2xx is retried.

---

## 8. Quick start

```bash
# 1. Is the API up?
curl http://127.0.0.1:8085/v1/health

# 2. Which numbers are linked?
curl http://127.0.0.1:8085/v1/accounts -H "Authorization: Bearer <key>"

# 3. Send a message
curl -X POST http://127.0.0.1:8085/v1/messages/text \
  -H "Authorization: Bearer <key>" -H "Content-Type: application/json" \
  -d '{"to":"919876543210","text":"Hello from the connector API"}'

# 4. Check the result (job_id from step 3)
curl http://127.0.0.1:8085/v1/jobs/<job_id> -H "Authorization: Bearer <key>"
```

---

*This document describes API version `v1`. Sending uses the connector's linked
WhatsApp session, so responsible sending limits apply to avoid number bans.*
