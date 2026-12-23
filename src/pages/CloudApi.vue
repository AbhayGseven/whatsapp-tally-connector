<script setup>
import { confirmBox } from '../utils/confirmBox.js';
import { computed, onMounted, onUnmounted, reactive, ref } from 'vue';
import { useStatusStore } from '../stores/status.js';
import { formatTimestamp } from '../utils/format.js';
import InfoRow from '../components/InfoRow.vue';

const status = useStatusStore();
const data = ref(null);
const loading = ref(false);
const busy = ref(null);
const message = ref(null);
const shownSecret = ref(null); // { kind: 'key' | 'webhook', value } - shown once
const form = reactive({ port: 3000, allowLan: false, requestsPerMinute: 60, maxQueuedPerNumber: 500, maxQueuedPerKey: 300, publicMode: 'ngrok', ngrokDomain: '', customUrl: '', cloudflareHostname: '' });
const ngrokToken = ref('');
const cloudflareToken = ref('');
const newKey = reactive({ label: '', account: '' });
const newHook = reactive({ url: '', events: [] });
let timer = null;

const apiInPlan = computed(() => status.license.apiEnabled === true);
const accounts = computed(() => data.value?.accounts ?? []);
const allEvents = computed(() => data.value?.events ?? []);
const sub = computed(() => data.value?.subscription ?? null);
const publicUrl = computed(() => data.value?.tunnel?.apiUrl ?? null);
const baseUrl = computed(() => publicUrl.value ?? data.value?.server?.localUrl ?? 'http://127.0.0.1:3000/v1');

const SERVER = {
  listening: { label: 'Running', tone: 'ok' },
  off: { label: 'Off', tone: 'idle' },
  error: { label: 'Problem', tone: 'bad' },
};
const TUNNEL = {
  online: { label: 'Online', tone: 'ok' },
  starting: { label: 'Starting…', tone: 'warn' },
  needs_token: { label: 'Needs ngrok authtoken', tone: 'warn' },
  needs_url: { label: 'Enter your public address', tone: 'warn' },
  no_route: { label: 'Connected, route missing', tone: 'warn' },
  error: { label: 'Problem', tone: 'bad' },
  off: { label: 'Off', tone: 'idle' },
};
const serverState = computed(() => SERVER[data.value?.server?.state] ?? SERVER.off);
const tunnelState = computed(() => TUNNEL[data.value?.tunnel?.state] ?? TUNNEL.off);
const JOB_TONES = { sent: 'ok', queued: 'warn', failed: 'bad' };
const accountLabel = (a) => (a.phone ? `+${a.phone}` : a.label || a.id) + (a.label && a.phone ? ` (${a.label})` : '');
const example = computed(
  () =>
    `curl -X POST ${baseUrl.value}/messages/text \\\n  -H "Authorization: Bearer <your API key>" -H "Content-Type: application/json" \\\n  -d '{"to": "919876543210", "text": "Hello from my software"}'`,
);

function fillForm(o) {
  Object.assign(form, {
    port: o.settings.port,
    allowLan: o.settings.allowLan,
    requestsPerMinute: o.settings.requestsPerMinute,
    maxQueuedPerNumber: o.settings.maxQueuedPerNumber,
    maxQueuedPerKey: o.settings.maxQueuedPerKey,
    publicMode: o.settings.publicMode,
    ngrokDomain: o.settings.ngrokDomain,
    customUrl: o.settings.customUrl,
    cloudflareHostname: o.settings.cloudflareHostname,
  });
}

async function load({ refill = false } = {}) {
  loading.value = true;
  try {
    data.value = await window.connector.api.overview();
    if (refill) fillForm(data.value);
  } catch (error) {
    message.value = { tone: 'bad', text: error.message };
  } finally {
    loading.value = false;
  }
}

async function act(kind, action, success) {
  busy.value = kind;
  message.value = null;
  try {
    const result = await action();
    if (success) message.value = { tone: 'ok', text: typeof success === 'function' ? success(result) : success };
    await load();
    return result;
  } catch (error) {
    message.value = { tone: 'bad', text: error.message };
    return null;
  } finally {
    busy.value = null;
  }
}

async function copy(text) {
  try {
    await window.connector.app.copyText(text);
    message.value = { tone: 'ok', text: 'Copied.' };
  } catch (error) {
    message.value = { tone: 'bad', text: error.message };
  }
}

const toggleEnabled = () =>
  act('enabled', () => window.connector.api.saveSettings({ enabled: !data.value.settings.enabled }), () => 'Saved.');

const saveConnection = () =>
  act('settings', async () => {
    const o = await window.connector.api.saveSettings({
      ...form,
      port: Number(form.port),
      requestsPerMinute: Number(form.requestsPerMinute),
      maxQueuedPerNumber: Number(form.maxQueuedPerNumber),
      maxQueuedPerKey: Number(form.maxQueuedPerKey),
    });
    fillForm(o);
    return o;
  }, 'Saved. The API restarted with the new settings.');

async function saveToken() {
  const done = await act('token', () => window.connector.api.setNgrokToken(ngrokToken.value), 'ngrok authtoken saved.');
  if (done) ngrokToken.value = '';
}

const removeToken = () => act('token', () => window.connector.api.setNgrokToken(''), 'ngrok authtoken removed.');

async function saveCloudflareToken() {
  const done = await act('cftoken', () => window.connector.api.setCloudflareToken(cloudflareToken.value), 'Cloudflare tunnel token saved.');
  if (done) cloudflareToken.value = '';
}
const removeCloudflareToken = () =>
  act('cftoken', () => window.connector.api.setCloudflareToken(''), 'Cloudflare tunnel token removed.');

const setDefault = (event) => act('default', () => window.connector.api.setDefault(event.target.value), 'Default number saved.');

async function createKey() {
  const made = await act('key', () => window.connector.api.createKey(newKey.label, newKey.account), 'API key created.');
  if (made?.key) {
    shownSecret.value = { kind: 'key', value: made.key };
    newKey.label = '';
    newKey.account = '';
  }
}

async function deleteKey(key) {
  if (!await confirmBox(`Delete the API key "${key.label}"? Software using it stops working at once.`)) return;
  act(`del:${key.id}`, () => window.connector.api.deleteKey(key.id), 'API key deleted.');
}

async function addWebhook() {
  const events = newHook.events.length === allEvents.value.length ? [] : [...newHook.events];
  const made = await act('hook', () => window.connector.api.addWebhook(newHook.url, events), 'Webhook added.');
  if (made?.secret) {
    shownSecret.value = { kind: 'webhook', value: made.secret };
    newHook.url = '';
  }
}

const testWebhook = (h) =>
  act(`test:${h.webhook_id}`, () => window.connector.api.testWebhook(h.webhook_id), (r) =>
    r.delivered ? `Test delivered (HTTP ${r.statusCode}).` : `Test failed: ${r.error}`,
  );

async function removeWebhook(h) {
  if (!await confirmBox(`Remove the webhook ${h.url}?`)) return;
  act(`rm:${h.webhook_id}`, () => window.connector.api.removeWebhook(h.webhook_id), 'Webhook removed.');
}

onMounted(async () => {
  if (!apiInPlan.value) return;
  await load({ refill: true });
  newHook.events = [...allEvents.value];
  timer = setInterval(() => {
    if (!busy.value) load();
  }, 10_000);
});
onUnmounted(() => clearInterval(timer));
</script>

<template>
  <header class="page-header">
    <h1>WhatsApp API</h1>
    <span class="pill" :class="`pill--${apiInPlan ? (sub?.ready ? 'ok' : 'bad') : 'idle'}`">
      {{ !apiInPlan ? 'Not in your plan' : sub?.ready ? 'Ready' : 'Not available' }}
    </span>
  </header>

  <p v-if="message" class="alert" :class="`alert--${message.tone}`">{{ message.text }}</p>

  <section v-if="!apiInPlan" class="card">
    <h2>Use WhatsApp from your own software</h2>
    <p class="muted">
      With the WhatsApp API, your website, ERP or CRM can send messages, files and group actions through the WhatsApp
      numbers linked here, and receive incoming messages. It is not part of your current subscription: please contact
      sales to add it.
    </p>
  </section>

  <template v-else-if="data">
    <section v-if="shownSecret" class="card secret">
      <h2>{{ shownSecret.kind === 'key' ? 'Your new API key' : 'Your webhook signing secret' }}</h2>
      <p class="muted">Copy it now and keep it safe. It is not shown again.</p>
      <div class="row">
        <code class="mono">{{ shownSecret.value }}</code>
        <button type="button" class="btn btn--primary" @click="copy(shownSecret.value)">Copy</button>
        <button type="button" class="btn" @click="shownSecret = null">Done</button>
      </div>
    </section>

    <!-- status -->
    <section class="card">
      <div class="card__head">
        <h2>Status</h2>
        <label class="switch">
          <input type="checkbox" :checked="data.settings.enabled" :disabled="!!busy" @change="toggleEnabled" />
          <span>API {{ data.settings.enabled ? 'on' : 'off' }}</span>
        </label>
      </div>
      <p v-if="sub?.problem" class="alert alert--bad">{{ sub.problem }}</p>
      <p v-if="data.server.error" class="alert alert--bad">{{ data.server.error }}</p>
      <p v-if="data.tunnel.error" class="alert alert--bad">{{ data.tunnel.error }}</p>
      <dl>
        <InfoRow label="API on this PC">
          <span class="pill" :class="`pill--${serverState.tone}`">{{ serverState.label }}</span>
          <span v-if="data.server.localUrl" class="mono small"> {{ data.server.localUrl }}</span>
        </InfoRow>
        <InfoRow v-for="u in data.server.lanUrls" :key="u" label="Office network" mono>{{ u }}</InfoRow>
        <InfoRow label="From the internet">
          <span class="pill" :class="`pill--${tunnelState.tone}`">{{ tunnelState.label }}</span>
          <template v-if="publicUrl">
            <span class="mono small"> {{ publicUrl }}</span>
            <button type="button" class="btn btn--small" @click="copy(publicUrl)">Copy</button>
          </template>
        </InfoRow>
        <InfoRow label="Subscription checked">
          {{ formatTimestamp(sub?.verifiedAt) }}
          <span class="muted small">(the API pauses if not confirmed for {{ sub?.freshForMinutes }} minutes)</span>
        </InfoRow>
        <InfoRow label="Today">
          {{ data.today.messages }} message{{ data.today.messages === 1 ? '' : 's' }}
          <span v-if="sub?.dailyMessageLimit"> of {{ sub.dailyMessageLimit }}</span>
          · {{ data.today.jobs }} job{{ data.today.jobs === 1 ? '' : 's' }}
          <span v-if="data.today.failed" class="bad"> · {{ data.today.failed }} failed</span>
        </InfoRow>
        <InfoRow label="Waiting to send">
          <span v-if="!data.waiting?.length" class="muted">Nothing waiting.</span>
          <span v-for="w in data.waiting" :key="w.accountId" class="waiting-row">
            <b>{{ w.number }}</b>: {{ w.total }} of {{ data.settings.maxQueuedPerNumber }}
            <span class="muted small">({{ w.keys.map((k) => `${k.label} ${k.count}`).join(', ') }})</span>
          </span>
          <span class="muted small block">AI replies and approvals are sent first; API keys take turns.</span>
        </InfoRow>
        <InfoRow v-if="data.pendingDeliveries" label="Webhook events waiting">{{ data.pendingDeliveries }}</InfoRow>
      </dl>
    </section>

    <!-- connection settings -->
    <section class="card">
      <h2>Connection</h2>
      <p v-if="data.settings.managed" class="alert alert--info">
        Managed by your provider for this Tally: port, office network and internet access are set there and
        applied automatically. Contact them to change them.
      </p>
      <form class="form" @submit.prevent="saveConnection">
        <fieldset class="plain" :disabled="data.settings.managed">
        <div class="row">
          <label class="field small-field">
            <span>Port</span>
            <input v-model="form.port" type="number" min="1024" max="65535" />
          </label>
          <label class="field small-field">
            <span>Requests per minute (per key)</span>
            <input v-model="form.requestsPerMinute" type="number" min="1" max="6000" />
          </label>
          <label class="field small-field" title="More waiting API messages for one WhatsApp number are refused with 429 queue_full until some are sent.">
            <span>Max waiting per number</span>
            <input v-model="form.maxQueuedPerNumber" type="number" min="10" max="10000" />
          </label>
          <label class="field small-field" title="One API key may have at most this many messages waiting on a number, so one app cannot take the whole number.">
            <span>Max waiting per key</span>
            <input v-model="form.maxQueuedPerKey" type="number" min="1" max="10000" />
          </label>
          <label class="check">
            <input v-model="form.allowLan" type="checkbox" /> Allow other computers on the office network
          </label>
        </div>
        <label class="field">
          <span>Reach the API from the internet</span>
          <select v-model="form.publicMode">
            <option value="cloudflare">Cloudflare Tunnel (your own)</option>
            <option value="ngrok">ngrok (built in)</option>
            <option value="custom">My own tunnel / address</option>
            <option value="off">Off (only this PC / office network)</option>
          </select>
        </label>
        <label v-if="form.publicMode === 'ngrok'" class="field">
          <span>ngrok domain (optional, keeps the same address)</span>
          <input v-model="form.ngrokDomain" type="text" placeholder="my-shop.ngrok-free.app" spellcheck="false" />
        </label>
        <label v-if="form.publicMode === 'cloudflare'" class="field">
          <span>Your public hostname (routed to this API in your Cloudflare tunnel)</span>
          <input v-model="form.cloudflareHostname" type="text" placeholder="https://whatsapp.your-company.com" spellcheck="false" />
        </label>
        <label v-if="form.publicMode === 'custom'" class="field">
          <span>Public address of your tunnel</span>
          <input v-model="form.customUrl" type="url" placeholder="https://whatsapp.my-company.com" spellcheck="false" />
        </label>
        </fieldset>
        <div v-if="!data.settings.managed">
          <button type="submit" class="btn btn--primary" :disabled="!!busy">{{ busy === 'settings' ? 'Saving…' : 'Save' }}</button>
        </div>
      </form>
      <p v-if="data.settings.managed && form.publicMode === 'cloudflare'" class="muted small">
        Cloudflare tunnel token: {{ data.cloudflareTokenSet ? 'set by your provider' : 'not set yet by your provider' }}.
      </p>
      <p v-if="data.settings.managed && form.publicMode === 'ngrok'" class="muted small">
        ngrok authtoken: {{ data.ngrokTokenSet ? 'set by your provider' : 'not set yet by your provider' }}.
      </p>

      <div v-if="form.publicMode === 'cloudflare' && !data.settings.managed" class="token">
        <h3>Cloudflare tunnel token</h3>
        <ol class="muted small steps">
          <li>In your Cloudflare account: Zero Trust → Networks → Tunnels → <b>Create a tunnel</b> (type Cloudflared).</li>
          <li>Copy the token from the install command shown there (the long text after <span class="mono">--token</span>).</li>
          <li>Under <b>Public Hostname</b> add your hostname with service <span class="mono">HTTP</span> → <span class="mono">localhost:{{ form.port }}</span>.</li>
          <li>Paste the token here and save the hostname above. The connector runs the tunnel itself; nothing else to install.</li>
        </ol>
        <p class="muted small">
          This PC's own tunnel: the token is stored encrypted here only.
          <strong v-if="data.cloudflareTokenSet">A token is saved.</strong>
        </p>
        <form class="row" @submit.prevent="saveCloudflareToken">
          <input v-model="cloudflareToken" type="password" placeholder="Paste the tunnel token" autocomplete="off" spellcheck="false" />
          <button type="submit" class="btn" :disabled="!!busy || !cloudflareToken.trim()">Save token</button>
          <button v-if="data.cloudflareTokenSet" type="button" class="btn" :disabled="!!busy" @click="removeCloudflareToken">Remove</button>
        </form>
      </div>

      <div v-if="form.publicMode === 'ngrok' && !data.settings.managed" class="token">
        <h3>ngrok authtoken</h3>
        <p class="muted small">
          From dashboard.ngrok.com → Your Authtoken. It is stored encrypted on this PC.
          <strong v-if="data.ngrokTokenSet">A token is saved.</strong>
        </p>
        <form class="row" @submit.prevent="saveToken">
          <input v-model="ngrokToken" type="password" placeholder="Paste the authtoken" autocomplete="off" spellcheck="false" />
          <button type="submit" class="btn" :disabled="!!busy || !ngrokToken.trim()">Save token</button>
          <button v-if="data.ngrokTokenSet" type="button" class="btn" :disabled="!!busy" @click="removeToken">Remove</button>
        </form>
      </div>
    </section>

    <!-- default number -->
    <section class="card">
      <h2>Default WhatsApp number</h2>
      <p class="muted intro">Used when a request does not say which number to send from ("from").</p>
      <select :value="data.defaultAccount ?? ''" :disabled="!!busy || !accounts.length" @change="setDefault">
        <option value="">None (requests must name the number if there are several)</option>
        <option v-for="a in accounts" :key="a.id" :value="a.id">{{ accountLabel(a) }}</option>
      </select>
    </section>

    <!-- keys -->
    <section class="card">
      <h2>API keys</h2>
      <p class="muted intro">
        Your software sends a key with every request: <span class="mono">Authorization: Bearer &lt;key&gt;</span>
        (or <span class="mono">X-API-Key</span>). Requests without a valid key are refused.
      </p>
      <table v-if="data.keys.length" class="table">
        <thead><tr><th>Name</th><th>Starts with</th><th>Only for</th><th>Last used</th><th></th></tr></thead>
        <tbody>
          <tr v-for="k in data.keys" :key="k.id">
            <td>{{ k.label }}</td>
            <td class="mono">{{ k.prefix }}…</td>
            <td>{{ k.account || 'Any number' }}</td>
            <td>{{ k.lastUsedAt ? formatTimestamp(k.lastUsedAt) : 'Never' }}</td>
            <td class="right"><button type="button" class="btn btn--small" :disabled="!!busy" @click="deleteKey(k)">Delete</button></td>
          </tr>
        </tbody>
      </table>
      <p v-else class="muted">No API keys yet.</p>
      <form v-if="data.keys.length < data.maxKeys" class="row" @submit.prevent="createKey">
        <input v-model="newKey.label" type="text" placeholder="Name, e.g. Website" maxlength="140" required />
        <select v-model="newKey.account">
          <option value="">Any number</option>
          <option v-for="a in accounts" :key="a.id" :value="a.phone || a.label">Only {{ accountLabel(a) }}</option>
        </select>
        <button type="submit" class="btn btn--primary" :disabled="!!busy || !newKey.label.trim()">Create key</button>
      </form>
    </section>

    <!-- webhooks -->
    <section class="card">
      <h2>Webhooks</h2>
      <p class="muted intro">Your software's address that receives events: incoming messages, delivery, groups …</p>
      <table v-if="data.webhooks.length" class="table">
        <thead><tr><th>URL</th><th>Events</th><th>Last result</th><th></th></tr></thead>
        <tbody>
          <tr v-for="h in data.webhooks" :key="h.webhook_id">
            <td class="mono url">{{ h.url }} <span v-if="!h.enabled" class="pill pill--bad">off</span></td>
            <td class="small">{{ h.events.length === allEvents.length ? 'All' : h.events.join(', ') }}</td>
            <td class="small">
              {{ h.last_status || '—' }}
              <span v-if="h.failures_in_a_row" class="bad"> ({{ h.failures_in_a_row }} failed in a row)</span>
            </td>
            <td class="right nowrap">
              <button type="button" class="btn btn--small" :disabled="!!busy" @click="testWebhook(h)">
                {{ busy === `test:${h.webhook_id}` ? 'Testing…' : 'Test' }}
              </button>
              <button type="button" class="btn btn--small" :disabled="!!busy" @click="removeWebhook(h)">Remove</button>
            </td>
          </tr>
        </tbody>
      </table>
      <p v-else class="muted">No webhooks yet.</p>
      <form class="form" @submit.prevent="addWebhook">
        <input v-model="newHook.url" type="url" placeholder="https://your-app.example.com/whatsapp-events" required />
        <div class="events">
          <label v-for="e in allEvents" :key="e" class="check"><input v-model="newHook.events" type="checkbox" :value="e" /> <span class="mono">{{ e }}</span></label>
        </div>
        <div>
          <button type="submit" class="btn btn--primary" :disabled="!!busy || !newHook.url.trim() || !newHook.events.length">Add webhook</button>
        </div>
      </form>
    </section>

    <!-- how to call -->
    <section class="card">
      <h2>Try it</h2>
      <p class="muted intro">
        Full documentation for your developer (no key needed):
        <span class="mono">{{ baseUrl }}/docs</span>
        <button type="button" class="btn btn--small" @click="copy(`${baseUrl}/docs`)">Copy</button>
      </p>
      <pre class="example">{{ example }}</pre>
      <button type="button" class="btn btn--small" @click="copy(example)">Copy</button>
    </section>

    <!-- activity -->
    <section class="card">
      <div class="card__head">
        <h2>Recent API activity</h2>
        <button type="button" class="btn btn--small" :disabled="loading" @click="load()">{{ loading ? 'Loading…' : 'Refresh' }}</button>
      </div>
      <table v-if="data.recentJobs.length" class="table">
        <thead><tr><th>When</th><th>What</th><th>To</th><th>From</th><th>Status</th></tr></thead>
        <tbody>
          <tr v-for="j in data.recentJobs" :key="j.job_id">
            <td class="nowrap">{{ formatTimestamp(Date.parse(j.created_at)) }}</td>
            <td>{{ j.type.replace('_', ' ') }}</td>
            <td class="mono">{{ j.to }}</td>
            <td class="mono">{{ j.from || '—' }}</td>
            <td>
              <span class="pill" :class="`pill--${JOB_TONES[j.status] ?? 'idle'}`">{{ j.status }}</span>
              <span v-if="j.delivery?.status" class="muted small"> · {{ j.delivery.status }}</span>
              <div v-if="j.error" class="small bad">{{ j.error.message }}</div>
            </td>
          </tr>
        </tbody>
      </table>
      <p v-else class="muted">Nothing yet.</p>
    </section>
  </template>
</template>

<style scoped>
.intro { margin-bottom: 12px; font-size: 13px; }
.small { font-size: 12px; }
.mono { font-family: var(--font-mono); }
.bad { color: var(--bad, #b42318); }
.right { text-align: right; }
.nowrap { white-space: nowrap; }
.url { word-break: break-all; }
.table { width: 100%; border-collapse: collapse; font-size: 13px; margin-bottom: 14px; }
.table th, .table td { text-align: left; padding: 8px; border-bottom: 1px solid var(--line); vertical-align: top; }
.table th { font-size: 12px; color: var(--muted); font-weight: 600; }
.row { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
.form { display: flex; flex-direction: column; gap: 12px; max-width: 720px; }
.field { display: flex; flex-direction: column; gap: 6px; font-size: 13px; color: var(--muted); }
.small-field { width: 200px; }
.check { display: flex; gap: 6px; align-items: center; font-size: 13px; }
.events { display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: 4px 12px; font-size: 12px; }
input[type='text'], input[type='url'], input[type='number'], input[type='password'], select {
  font: inherit; padding: 7px 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); color: var(--fg);
}
input[type='text'], input[type='password'] { min-width: 260px; }
.token { margin-top: 18px; padding-top: 14px; border-top: 1px solid var(--line); }
.token h3 { font-size: 14px; margin: 0 0 4px; }
.steps { margin: 4px 0 8px; padding-left: 18px; }
.plain { border: 0; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 12px; }
.alert--info { background: #e3edfb; color: #1d4f91; }
.secret { border: 2px solid var(--accent); }
.secret code { padding: 8px 10px; background: var(--bg); border-radius: 6px; word-break: break-all; }
.card__head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; }
.switch { display: flex; gap: 8px; align-items: center; font-size: 13px; font-weight: 600; }
.example { background: var(--bg); padding: 10px 12px; border-radius: 8px; font-size: 12px; white-space: pre-wrap; word-break: break-all; }
.btn--small { padding: 4px 10px; font-size: 12px; }
.pill { display: inline-block; padding: 2px 9px; border-radius: 999px; font-size: 12px; font-weight: 600; background: #eef1f0; color: #44514c; }
.pill--ok { background: #dff3e6; color: #176b3a; }
.pill--warn { background: #fdf1d7; color: #8a5a00; }
.pill--bad { background: #fbe2e0; color: #a1251b; }
.waiting-row { display: block; }
.block { display: block; }
</style>
