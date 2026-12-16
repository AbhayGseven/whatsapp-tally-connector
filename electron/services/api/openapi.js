// The WhatsApp API's own documentation, served by the connector:
//   GET /v1/openapi.json   OpenAPI 3.1 (Postman / Swagger tools can import it)
//   GET /v1/docs           a readable page with examples (no outside scripts)
// Both need no key: they hold no secrets, only how to call the API.
import { EVENTS } from './webhooks.js';

const ref = (name) => ({ $ref: `#/components/schemas/${name}` });
const json = (schema, description = 'OK') => ({ description, content: { 'application/json': { schema } } });
const body = (properties, required = []) => ({
  required: true,
  content: { 'application/json': { schema: { type: 'object', required, properties } } },
});
const errors = {
  401: json(ref('Error'), 'Missing or invalid API key (invalid_key)'),
  402: json(ref('Error'), 'Subscription not active (subscription_inactive)'),
  403: json(ref('Error'), 'Not in the plan / not allowed (api_not_in_plan, forbidden_account, not_group_admin)'),
  422: json(ref('Error'), 'Invalid input (validation_error)'),
  429: json(ref('Error'), 'Limit reached (rate_limited, daily_limit_reached, group_limit_reached, queue_full: too many messages waiting for the number or from this key; see Retry-After and retry_after_seconds)'),
  503: json(ref('Error'), 'Subscription not confirmed in the last hour (license_unverified)'),
};
const from = { type: 'string', description: 'Sending number: phone, label or account id. Optional with one number or a default.' };
const wait = { type: 'integer', minimum: 0, maximum: 10, description: 'Wait up to N seconds for the result in this reply.' };
const job = (summary, properties, required, extra = {}) => ({
  summary,
  requestBody: body({ ...properties, wait }, required),
  responses: { 202: json(ref('Job'), 'Queued (job_id)'), 200: json(ref('Job'), 'Finished within "wait"'), ...errors },
  ...extra,
});
const groupPath = { name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'Group id, e.g. 120363000000000000@g.us' };
const phones = { type: 'array', items: { type: 'string' }, maxItems: 50 };

export function openApi(serverUrl = 'http://127.0.0.1:3000/v1') {
  return {
    openapi: '3.1.0',
    info: {
      title: 'WhatsApp Tally Connector - WhatsApp API',
      version: '1.0.0',
      description:
        'Send WhatsApp messages, files and group actions through the numbers linked in the connector, and receive events by webhook. ' +
        'Every request needs an API key (WhatsApp API page of the connector) and an active subscription that includes the API.',
    },
    servers: [{ url: serverUrl }],
    security: [{ bearer: [] }, { apiKey: [] }],
    components: {
      securitySchemes: {
        bearer: { type: 'http', scheme: 'bearer', description: 'Authorization: Bearer gwt_…' },
        apiKey: { type: 'apiKey', in: 'header', name: 'X-API-Key' },
      },
      schemas: {
        Error: {
          type: 'object',
          properties: {
            ok: { const: false },
            error: { type: 'string' },
            message: { type: 'string' },
            scope: { enum: ['number', 'key'], description: 'queue_full only: which limit is reached.' },
            waiting: { type: 'integer', description: 'queue_full only: messages waiting now.' },
            limit: { type: 'integer', description: 'queue_full only: the limit.' },
            retry_after_seconds: { type: 'integer', description: 'queue_full only: an estimate, also in the Retry-After header.' },
          },
        },
        Job: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            job_id: { type: 'string' },
            type: { type: 'string' },
            status: { enum: ['queued', 'sent', 'failed'] },
            from: { type: ['string', 'null'] },
            to: { type: ['string', 'null'] },
            created_at: { type: 'string', format: 'date-time' },
            finished_at: { type: ['string', 'null'] },
            wa_message_id: { type: ['string', 'null'] },
            delivery: { type: ['object', 'null'], properties: { status: { enum: ['delivered', 'read', 'played', null] }, delivered_at: {}, read_at: {} } },
            result: { description: 'What the job found or did (number check, group results).' },
            error: { type: ['object', 'null'], properties: { code: { type: 'string' }, message: { type: 'string' } } },
            queue: {
              type: 'object',
              description:
                'Only while queued. Replies to people waiting in a chat (AI Assistant, approvals) are sent first; API keys take turns.',
              properties: {
                ahead: { type: 'integer', description: 'Jobs on the same WhatsApp number that go before this one.' },
                estimated_send_at: { type: ['string', 'null'], format: 'date-time', description: 'An estimate; null while the number cannot send.' },
                estimate: { const: true },
                waiting_reason: { type: ['string', 'null'], description: 'Why it cannot be sent now (e.g. number not connected).' },
              },
            },
          },
        },
      },
    },
    paths: {
      '/health': { get: { summary: 'Is the API ready (no key needed)', security: [], responses: { 200: json({ type: 'object' }) } } },
      '/accounts': { get: { summary: 'The linked WhatsApp numbers', responses: { 200: json({ type: 'object' }), ...errors } } },
      '/messages/text': {
        post: job('Send a text message', { from, to: { type: 'string', description: 'Phone with country code, or a group id' }, text: { type: 'string', maxLength: 4096 } }, ['to', 'text'], {
          parameters: [{ name: 'Idempotency-Key', in: 'header', schema: { type: 'string' }, description: 'Same key within 24 h returns the first job.' }],
        }),
      },
      '/messages/media': {
        post: job(
          'Send an image, video, audio file or document',
          {
            from,
            to: { type: 'string' },
            caption: { type: 'string', maxLength: 1024 },
            filename: { type: 'string' },
            mimetype: { type: 'string' },
            url: { type: 'string', description: 'A public http(s) address (give url or base64)' },
            base64: { type: 'string', description: 'The file itself, or a data: URI (max 16 MB)' },
          },
          ['to'],
        ),
      },
      '/numbers/check': { post: job('Is a number on WhatsApp? (result.exists)', { from, phone: { type: 'string' } }, ['phone']) },
      '/jobs/{id}': {
        get: {
          summary: 'Job status (queued → sent / failed), delivery and result',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, { name: 'wait', in: 'query', schema: wait }],
          responses: { 200: json(ref('Job')), 404: json(ref('Error')), ...errors },
        },
      },
      '/groups': {
        get: { summary: 'Groups of the linked numbers', parameters: [{ name: 'from', in: 'query', schema: { type: 'string' } }], responses: { 200: json({ type: 'object' }), ...errors } },
        post: job('Create a group', { from, name: { type: 'string', maxLength: 100 }, members: phones, description: { type: 'string' }, send_invite_to_failed: { type: 'boolean' } }, ['name', 'members']),
      },
      '/groups/join': { post: job('Join a group from an invite link', { from, invite: { type: 'string' } }, ['invite']) },
      '/groups/{id}': {
        get: { summary: 'Group details and members', parameters: [groupPath], responses: { 200: json({ type: 'object' }), ...errors } },
        patch: job(
          'Change name, description or settings (admin)',
          {
            from,
            name: { type: 'string' },
            description: { type: 'string' },
            only_admins_send: { type: 'boolean' },
            only_admins_edit: { type: 'boolean' },
            only_admins_add: { type: 'boolean' },
            join_approval: { type: 'boolean' },
            disappearing_seconds: { enum: [0, 86400, 604800, 7776000] },
          },
          [],
          { parameters: [groupPath] },
        ),
      },
      '/groups/{id}/members': { post: job('Add / remove members (admin)', { from, add: phones, remove: phones, send_invite_to_failed: { type: 'boolean' } }, [], { parameters: [groupPath] }) },
      '/groups/{id}/admins': { post: job('Promote / demote admins (admin)', { from, promote: phones, demote: phones }, [], { parameters: [groupPath] }) },
      '/groups/{id}/invite': { post: job('Invite link; reset: true makes a new one (admin)', { from, reset: { type: 'boolean' } }, [], { parameters: [groupPath] }) },
      '/groups/{id}/requests': { post: job('Join requests: list, approve, reject (admin)', { from, approve: phones, reject: phones }, [], { parameters: [groupPath] }) },
      '/groups/{id}/leave': { post: job('Leave the group', { from }, [], { parameters: [groupPath] }) },
      '/webhooks': {
        get: { summary: 'Webhooks', responses: { 200: json({ type: 'object' }), ...errors } },
        post: {
          summary: 'Add a webhook (the signing secret is returned once)',
          requestBody: body({ url: { type: 'string' }, events: { type: 'array', items: { enum: [...EVENTS] } } }, ['url']),
          responses: { 201: json({ type: 'object' }), ...errors },
        },
      },
      '/webhooks/{id}': { delete: { summary: 'Remove a webhook', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: json({ type: 'object' }), ...errors } } },
      '/webhooks/{id}/test': { post: { summary: 'Send a "ping" event now', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: json({ type: 'object' }), ...errors } } },
    },
  };
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

// A readable page built from the same description (served with a strict CSP: no scripts).
export function docsPage(serverUrl = 'http://127.0.0.1:3000/v1') {
  const spec = openApi(serverUrl);
  const rows = [];
  for (const [path, methods] of Object.entries(spec.paths)) {
    for (const [method, op] of Object.entries(methods)) {
      const props = op.requestBody?.content['application/json'].schema;
      const fields = props
        ? Object.entries(props.properties)
            .map(([k, v]) => `<code>${esc(k)}</code>${props.required?.includes(k) ? '<b>*</b>' : ''}`)
            .join(', ')
        : '';
      rows.push(`<tr><td><span class="m ${method}">${method.toUpperCase()}</span></td><td><code>/v1${esc(path)}</code></td><td>${esc(op.summary)}${fields ? `<div class="f">${fields}</div>` : ''}</td></tr>`);
    }
  }
  const base = esc(serverUrl);
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>WhatsApp API - WhatsApp Tally Connector</title>
<style>
body{font:15px/1.55 system-ui,-apple-system,Segoe UI,sans-serif;margin:0;color:#1d2622;background:#f6f8f7}
main{max-width:980px;margin:0 auto;padding:32px 20px 60px}
h1{font-size:26px;margin:0 0 4px}h2{font-size:19px;margin:34px 0 10px;border-bottom:1px solid #dfe6e2;padding-bottom:6px}
p,li{color:#33403a}code,pre{font-family:ui-monospace,Consolas,monospace;font-size:13px}
pre{background:#14201b;color:#e7f2ec;padding:14px 16px;border-radius:8px;overflow:auto}
table{width:100%;border-collapse:collapse;background:#fff;border:1px solid #dfe6e2;border-radius:8px}
td{padding:9px 10px;border-top:1px solid #edf1ef;vertical-align:top}.f{margin-top:3px;font-size:12.5px;color:#5c6b64}
.m{display:inline-block;min-width:54px;text-align:center;font:600 11px ui-monospace,monospace;padding:3px 6px;border-radius:5px;color:#fff}
.get{background:#2f6fb2}.post{background:#1f8a4c}.patch{background:#a86b00}.delete{background:#b3261e}
.note{background:#fff;border:1px solid #dfe6e2;border-left:4px solid #1f8a4c;padding:10px 14px;border-radius:6px}
</style></head><body><main>
<h1>WhatsApp API</h1>
<p>Send WhatsApp messages, files and group actions through the numbers linked in WhatsApp Tally Connector, and receive events by webhook.</p>
<p class="note">Base address: <code>${base}</code> · Machine-readable: <a href="openapi.json"><code>openapi.json</code></a> (import into Postman or Swagger tools)</p>

<h2>1. Authentication</h2>
<p>Create a key on the connector's <b>WhatsApp API</b> page and send it with every request: <code>Authorization: Bearer gwt_…</code> (or <code>X-API-Key: gwt_…</code>).
The API answers only while the connector's subscription is active and includes the API.</p>

<h2>2. Send a message</h2>
<pre>curl -X POST ${base}/messages/text \\
  -H "Authorization: Bearer gwt_YOUR_KEY" -H "Content-Type: application/json" \\
  -d '{"to": "919876543210", "text": "Your invoice is ready"}'</pre>
<pre>&lt;?php
$ch = curl_init("${base}/messages/text");
curl_setopt_array($ch, [CURLOPT_POST =&gt; true, CURLOPT_RETURNTRANSFER =&gt; true,
  CURLOPT_HTTPHEADER =&gt; ["Authorization: Bearer gwt_YOUR_KEY", "Content-Type: application/json"],
  CURLOPT_POSTFIELDS =&gt; json_encode(["to" =&gt; "919876543210", "text" =&gt; "Your invoice is ready"])]);
$job = json_decode(curl_exec($ch), true);   // ["ok" =&gt; true, "job_id" =&gt; "job_…", "status" =&gt; "queued"]</pre>
<pre>import requests
r = requests.post("${base}/messages/text",
    headers={"Authorization": "Bearer gwt_YOUR_KEY"},
    json={"to": "919876543210", "text": "Your invoice is ready", "wait": 10})
print(r.json())   # status "sent" (or "queued" if WhatsApp was slower than 10 s)</pre>

<h2>3. How it works</h2>
<ul>
<li>Changes are <b>jobs</b>: the reply is <code>202</code> with a <code>job_id</code>; <code>GET /v1/jobs/{id}</code> shows <code>queued → sent / failed</code>, delivery (delivered / read) and the result. Add <code>"wait": 10</code> to get the result in the same reply.</li>
<li><code>from</code> chooses the sending number (phone, label or account id); without it the default number is used.</li>
<li><code>Idempotency-Key</code> header: the same key within 24 hours returns the first job instead of sending twice.</li>
<li>Limits: requests per minute per key, the plan's daily message limit, 16 MB per file, 5 new or joined groups per hour, 50 people per group request. Messages follow the connector's speed limit per number.</li>
<li><b>Queue order</b>: per WhatsApp number, replies to people waiting in a chat (AI Assistant, voucher approvals) go first, then API messages (API keys take turns with each other), then reminder batches. A queued job's reply has <code>queue.ahead</code> and an estimated <code>queue.estimated_send_at</code> (<code>null</code> with <code>waiting_reason</code> while the number cannot send).</li>
<li><b>Queue caps</b>: at most a set number of messages may wait per WhatsApp number and per key (default 500 and 300, set on the connector's WhatsApp API page). More gives <code>429 queue_full</code> with a <code>Retry-After</code> header: wait that many seconds and send again.</li>
<li>Replies are JSON: <code>{"ok": true, …}</code> or <code>{"ok": false, "error": "&lt;code&gt;", "message": "…"}</code>.</li>
</ul>

<h2>4. Endpoints</h2>
<table>${rows.join('')}</table>
<p class="f"><b>*</b> required</p>

<h2>5. Webhooks</h2>
<p>Events are POSTed to your URL as <code>{"id", "event", "created_at", "data"}</code>: ${EVENTS.map((e) => `<code>${e}</code>`).join(', ')}.
Check the signature before trusting the body; answer with any 2xx within 10 s (otherwise retried for 24 hours).</p>
<pre>import hashlib, hmac, time
def valid(secret, headers, raw_body):
    ts = headers["X-GWT-Timestamp"]
    expected = "sha256=" + hmac.new(secret.encode(), ts.encode() + b"." + raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, headers["X-GWT-Signature"]) and abs(time.time() - int(ts)) &lt; 300</pre>

<h2>6. Errors</h2>
<table>
<tr><td><code>401 invalid_key</code></td><td>missing, wrong or deleted API key</td></tr>
<tr><td><code>402 subscription_inactive</code></td><td>the connector's subscription is not active</td></tr>
<tr><td><code>403 api_not_in_plan · forbidden_account · not_group_admin</code></td><td>not allowed</td></tr>
<tr><td><code>404 account_not_found · group_not_found · job_not_found</code></td><td>not found</td></tr>
<tr><td><code>409 account_not_connected · ambiguous_account</code></td><td>number logged out (scan the QR again) / "from" matches several numbers</td></tr>
<tr><td><code>422 validation_error</code></td><td>bad input; the message says what</td></tr>
<tr><td><code>429 rate_limited · daily_limit_reached · group_limit_reached</code></td><td>a limit is reached</td></tr>
<tr><td><code>429 queue_full</code></td><td>too many messages already wait for this WhatsApp number (<code>scope: "number"</code>) or from this key (<code>"key"</code>); try again after the <code>Retry-After</code> seconds</td></tr>
<tr><td><code>503 license_unverified</code></td><td>the connector could not confirm its subscription for an hour (internet?)</td></tr>
</table>
<p>Job errors (in <code>error.code</code>): <code>not_on_whatsapp</code>, <code>account_not_found</code>, <code>send_failed</code>, <code>cancelled</code>, <code>media_not_found</code>, <code>media_download_failed</code>, <code>not_group_admin</code>, <code>group_not_found</code>, <code>invite_invalid</code>.</p>
</main></body></html>`;
}
