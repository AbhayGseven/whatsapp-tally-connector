<script setup>
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { useStatusStore } from '../stores/status.js';

const api = () => window.connector.queue;
const status = useStatusStore();

const settings = reactive({ whatsappPerMinute: 10, whatsappEveryMin: 1, tallyPerMinute: 20, tallyEveryMin: 1, tallyRequestsPerMinute: 30, tallyRequestsEveryMin: 1, maxAttempts: 3, waitRetryMinutes: 1, keepDays: 15, paused: false });
const counts = ref({ pending: 0, waiting: 0, running: 0, done: 0, failed: 0, cancelled: 0 });
const settingsMsg = ref(null);
const saving = ref(false);
const confirmPause = ref(false); // "Pause the queue?" box open
const editing = ref(false); // settings form open (closed: one-line summary)
const saved = reactive({}); // the settings as saved (to see unsaved changes)
const RECOMMENDED = Object.freeze({ whatsappPerMinute: 10, whatsappEveryMin: 1, tallyPerMinute: 20, tallyEveryMin: 1, tallyRequestsPerMinute: 30, tallyRequestsEveryMin: 1, maxAttempts: 3, waitRetryMinutes: 1, keepDays: 15 });
const FIELDS = Object.keys(RECOMMENDED);
const dirty = computed(() => FIELDS.some((k) => Number(settings[k]) !== Number(saved[k])));
const isRecommended = computed(() => FIELDS.every((k) => Number(settings[k]) === RECOMMENDED[k]));
const busyAll = ref(false);

const filters = reactive({ status: '', feature: '', priority: '', search: '' });
// 1 instant (someone waits in the chat), 2 normal (WhatsApp API, sends), 3 bulk (reminders)
const PRIORITIES = { 1: { text: 'Instant', tone: 'instant' }, 2: { text: 'Normal', tone: 'normal' }, 3: { text: 'Bulk', tone: 'bulk' } };
const jobs = ref([]);
const PAGE_SIZE = 10;
const page = ref(1);
const pages = ref(1);
const total = ref(0);
const listError = ref(null);
const openId = ref(null);
const detail = ref(null);
const actionMsg = ref(null);

const FEATURES = { 'voucher-approval': 'Voucher Approval', outstanding: 'Outstanding Reminders', whatsapp_api: 'WhatsApp API' };
const LANES = { whatsapp: 'WhatsApp', tally: 'Tally', incoming: 'Received' };
const companyName = (id) => status.companies.find((c) => c.id === id)?.name ?? (id ? 'Removed company' : '—');
const when = (ms) => (ms ? new Date(ms).toLocaleString() : '—');
// Short time for the list: today -> "3:03 PM", earlier -> "3 Dec, 3:03 PM".
function short(ms) {
  if (!ms) return '—';
  const d = new Date(ms);
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? time : `${d.toLocaleDateString([], { day: 'numeric', month: 'short' })}, ${time}`;
}

function stateOf(job) {
  if (job.status === 'pending' && job.waitReason) return { text: 'Waiting', tone: 'warn' };
  if (job.status === 'pending' && job.attempts > 0) return { text: 'Will retry', tone: 'warn' };
  return (
    {
      pending: { text: 'Pending', tone: 'info' },
      running: { text: 'Running', tone: 'info' },
      done: { text: 'Done', tone: 'ok' },
      failed: { text: 'Failed', tone: 'bad' },
      cancelled: { text: 'Cancelled', tone: '' },
    }[job.status] ?? { text: job.status, tone: '' }
  );
}
const noteOf = (job) => job.waitReason || (job.status === 'done' ? job.result : job.lastError) || '';
const EVENT = { queued: 'Queued', waiting: 'Waiting', started: 'Started', done: 'Done', error: 'Error', failed: 'Failed', retry: 'Retry', cancelled: 'Cancelled', restarted: 'Restarted', note: 'Note' };

async function loadOverview() {
  try {
    const o = await api().overview();
    counts.value = o.counts;
    Object.assign(saved, o.settings);
    // While the form is open the user's unsaved values stay.
    if (!saving.value && !editing.value) Object.assign(settings, o.settings);
    else settings.paused = o.settings.paused;
  } catch (error) {
    settingsMsg.value = { tone: 'bad', text: error.message };
  }
}

async function loadJobs() {
  try {
    const r = await api().list({ ...filters, page: page.value, pageSize: PAGE_SIZE });
    jobs.value = r.jobs;
    total.value = r.total;
    pages.value = r.pages;
    page.value = r.page; // fewer pages than before (e.g. after a filter): the last one
    listError.value = null;
    if (openId.value) detail.value = await api().get(openId.value);
  } catch (error) {
    listError.value = error.message;
  }
}

const reload = () => Promise.all([loadOverview(), loadJobs()]);

async function saveSettings(patch = {}) {
  saving.value = true;
  settingsMsg.value = null;
  try {
    // Pause / Resume saves only that switch, never half-edited values.
    const body = patch.paused === undefined ? { ...settings } : { ...saved, paused: patch.paused };
    const result = await api().saveSettings(body);
    Object.assign(saved, result);
    if (patch.paused === undefined) {
      Object.assign(settings, result);
      editing.value = false;
    } else settings.paused = result.paused;
    settingsMsg.value = { tone: 'ok', text: patch.paused === undefined ? 'Settings saved.' : result.paused ? 'Queue paused: nothing is sent or read from Tally until you resume.' : 'Queue running again.' };
  } catch (error) {
    settingsMsg.value = { tone: 'bad', text: error.message };
  } finally {
    saving.value = false;
  }
  loadOverview();
}

function cancelEdit() {
  Object.assign(settings, { ...saved, paused: settings.paused });
  editing.value = false;
  settingsMsg.value = null;
}
const useRecommended = () => Object.assign(settings, RECOMMENDED);

async function allJobs(kind) {
  busyAll.value = true;
  actionMsg.value = null;
  try {
    if (kind === 'failed') {
      const r = await api().retryFailed();
      actionMsg.value = { tone: 'ok', text: `${r.retried} failed job(s) will run again.${r.skipped ? ` ${r.skipped} skipped (already queued again).` : ''}` };
    } else {
      const r = await api().runWaiting();
      actionMsg.value = { tone: 'ok', text: r.checked ? `${r.checked} waiting job(s) are checked now. Still not available → they wait again.` : 'Nothing is waiting.' };
    }
  } catch (error) {
    actionMsg.value = { tone: 'bad', text: error.message };
  } finally {
    busyAll.value = false;
  }
  reload();
}

const everyText = (n) => (Number(n ?? 1) === 1 ? 'min' : `${n} min`);
const summary = computed(() => [
  `${saved.whatsappPerMinute ?? '–'} msg / ${everyText(saved.whatsappEveryMin)} per number`,
  `${saved.tallyPerMinute ?? '–'} Tally / ${everyText(saved.tallyEveryMin)}`,
  `${saved.tallyRequestsPerMinute ?? '–'} Tally requests / ${everyText(saved.tallyRequestsEveryMin)}`,
  `${saved.maxAttempts ?? '–'} ${saved.maxAttempts === 1 ? 'try' : 'tries'} for real errors`,
  `retry every ${saved.waitRetryMinutes ?? '–'} min when offline`,
  `keep ${saved.keepDays ?? '–'} days`,
]);
const stateLine = computed(() => {
  const c = counts.value;
  const parts = [];
  if (c.running) parts.push(`${c.running} running`);
  if (c.pending - c.waiting > 0) parts.push(`${c.pending - c.waiting} in queue`);
  if (c.waiting) parts.push(`${c.waiting} waiting for WhatsApp / Tally`);
  if (c.failed) parts.push(`${c.failed} failed`);
  return parts.length ? parts.join(' · ') : 'Nothing to do right now — all actions are done.';
});

async function toggle(job) {
  if (openId.value === job.id) {
    openId.value = null;
    detail.value = null;
    return;
  }
  openId.value = job.id;
  detail.value = null;
  try {
    detail.value = await api().get(job.id);
  } catch (error) {
    actionMsg.value = { tone: 'bad', text: error.message };
  }
}

async function act(kind, job) {
  actionMsg.value = null;
  try {
    await api()[kind](job.id);
    actionMsg.value = { tone: 'ok', text: kind === 'retry' ? `Job #${job.id} will run again.` : `Job #${job.id} cancelled.` };
  } catch (error) {
    actionMsg.value = { tone: 'bad', text: error.message };
  }
  reload();
}

function goTo(n) {
  if (n < 1 || n > pages.value || n === page.value) return;
  page.value = n;
  openId.value = null;
  detail.value = null;
  loadJobs();
}
// Page numbers around the current one: 1 … 4 5 [6] 7 8 … 20
const pageList = computed(() => {
  const n = pages.value;
  const c = page.value;
  const out = [];
  for (let i = 1; i <= n; i += 1) {
    if (i === 1 || i === n || Math.abs(i - c) <= 1) out.push(i);
    else if (out.at(-1) !== '…') out.push('…');
  }
  return out;
});
const range = computed(() => {
  if (!total.value) return '';
  const from = (page.value - 1) * PAGE_SIZE + 1;
  return `${from}–${Math.min(page.value * PAGE_SIZE, total.value)} of ${total.value}`;
});

let searchTimer = null;
const firstPage = () => {
  page.value = 1;
  openId.value = null;
  detail.value = null;
  loadJobs();
};
watch(() => [filters.status, filters.feature, filters.priority], firstPage);
watch(
  () => filters.search,
  () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(firstPage, 300);
  },
);
// The main process tells when the queue changed (at most twice a second).
watch(() => status.snapshot?.queue?.version, reload);
onMounted(reload);

const tiles = computed(() => [
  { key: 'pending', label: 'In queue', hint: 'Not finished yet', value: counts.value.pending, tone: 'info' },
  { key: 'waiting', label: 'Waiting', hint: 'For WhatsApp / Tally / speed limit', value: counts.value.waiting, tone: 'warn' },
  { key: 'running', label: 'Running', hint: 'Right now', value: counts.value.running, tone: 'info' },
  { key: 'failed', label: 'Failed', hint: 'Needs your attention', value: counts.value.failed, tone: 'bad' },
  { key: 'done', label: 'Done', hint: `Last ${saved.keepDays ?? '–'} days`, value: counts.value.done, tone: 'ok' },
]);
</script>

<template>
  <header class="page-header">
    <h1>Action Queue</h1>
    <span class="muted">All WhatsApp messages and Tally work of Voucher Approval and Outstanding Reminders run from here — one by one, at a safe speed</span>
  </header>

  <!-- ============================== STATUS BAR ============================== -->
  <section class="card statusbar" :class="settings.paused ? 'statusbar--paused' : 'statusbar--running'">
    <div class="state">
      <span class="dot" aria-hidden="true"></span>
      <div>
        <div class="state__title">{{ settings.paused ? 'Queue is paused' : 'Queue is running' }}</div>
        <div class="state__line">{{ settings.paused ? 'Nothing is sent or read from Tally. New actions are kept and run when you resume.' : stateLine }}</div>
      </div>
    </div>
    <div class="state__actions">
      <button v-if="counts.waiting" class="btn btn--small" type="button" :disabled="busyAll || settings.paused" title="Check WhatsApp / Tally now instead of waiting for the next try" @click="allJobs('waiting')">
        ↻ Try waiting now ({{ counts.waiting }})
      </button>
      <button v-if="counts.failed" class="btn btn--small btn--warnline" type="button" :disabled="busyAll" title="Run every failed job again" @click="allJobs('failed')">
        ⟲ Retry all failed ({{ counts.failed }})
      </button>
      <button v-if="settings.paused" class="btn btn--primary" type="button" :disabled="saving" @click="saveSettings({ paused: false })">▶ Resume queue</button>
      <button v-else class="btn" type="button" :disabled="saving || confirmPause" @click="confirmPause = true">❚❚ Pause queue</button>
    </div>
  </section>

  <div v-if="confirmPause && !settings.paused" class="confirm-box" role="alertdialog" aria-label="Pause the queue?">
    <strong>Pause the Action Queue?</strong>
    <ul class="confirm-points">
      <li>No WhatsApp message is sent (approvals, reminders, replies) for any company.</li>
      <li>No Tally action runs (scans, reading outstanding, posting approved vouchers).</li>
      <li>New actions are still recorded and wait in the queue — nothing is lost.</li>
      <li>Everything continues, in order, when you click <b>Resume queue</b>.</li>
    </ul>
    <div class="confirm-actions">
      <button class="btn btn--danger" type="button" :disabled="saving" @click="confirmPause = false; saveSettings({ paused: true })">Yes, pause</button>
      <button class="btn" type="button" :disabled="saving" @click="confirmPause = false">Cancel</button>
    </div>
  </div>

  <!-- ============================== COUNTS ============================== -->
  <section class="tiles">
    <button
      v-for="t in tiles"
      :key="t.key"
      type="button"
      class="tile"
      :class="[`tile--${t.tone}`, { active: filters.status === t.key }]"
      :title="filters.status === t.key ? 'Show all jobs' : `Show only: ${t.label}`"
      @click="filters.status = filters.status === t.key ? '' : t.key"
    >
      <span class="tile__label">{{ t.label }}</span>
      <span class="tile__value">{{ t.value }}</span>
      <span class="tile__hint">{{ t.hint }}</span>
    </button>
  </section>

  <!-- ============================== SETTINGS ============================== -->
  <section class="card">
    <div class="head-row">
      <div>
        <h2>Queue settings</h2>
        <p v-if="!editing" class="summary">
          <span v-for="(s, i) in summary" :key="i" class="chip">{{ s }}</span>
        </p>
      </div>
      <button v-if="!editing" class="btn btn--small" type="button" @click="editing = true; settingsMsg = null">Edit settings</button>
    </div>
    <p v-if="settingsMsg" class="alert" :class="`alert--${settingsMsg.tone}`">{{ settingsMsg.text }}</p>
    <p v-if="!editing && saved.maxAttempts === 1" class="alert alert--warn">
      “Tries before Failed” is 1: a real error fails at once, without a second try. Recommended 3.
    </p>

    <form v-if="editing" class="settings-form" @submit.prevent="saveSettings()">
      <!-- Speed -->
      <fieldset class="group">
        <legend>Speed limits</legend>
        <div class="grid grid--3">
          <label class="field">
            <span class="label">WhatsApp messages</span>
            <span class="input-unit">
              <input v-model.number="settings.whatsappPerMinute" type="number" min="1" step="1" required aria-label="WhatsApp batch" /><span>messages every</span>
              <input v-model.number="settings.whatsappEveryMin" type="number" min="1" max="60" step="1" required aria-label="WhatsApp every minutes" /><span>min</span>
            </span>
            <span v-if="Number(settings.whatsappPerMinute) / Number(settings.whatsappEveryMin || 1) > 60" class="help warn">Fast: more than 60 messages a minute can get the number blocked by WhatsApp.</span>
            <span class="help">Per number. <b>Recommended 10 every 1 min</b> — safe from WhatsApp blocks.</span>
          </label>
          <label class="field">
            <span class="label">Tally actions</span>
            <span class="input-unit">
              <input v-model.number="settings.tallyPerMinute" type="number" min="1" step="1" required aria-label="Tally batch" /><span>actions every</span>
              <input v-model.number="settings.tallyEveryMin" type="number" min="1" max="60" step="1" required aria-label="Tally every minutes" /><span>min</span>
            </span>
            <span class="help">Jobs: scan, post, outstanding. <b>Recommended 20 every 1 min</b> — fast; Tally is protected by the request limit.</span>
          </label>
          <label class="field">
            <span class="label">Tally requests</span>
            <span class="input-unit">
              <input v-model.number="settings.tallyRequestsPerMinute" type="number" min="1" max="600" step="1" required aria-label="Tally requests batch" /><span>requests every</span>
              <input v-model.number="settings.tallyRequestsEveryMin" type="number" min="1" max="60" step="1" required aria-label="Tally requests every minutes" /><span>min</span>
            </span>
            <span class="help">Each call to Tally, one at a time. <b>Recommended 30 every 1 min</b> — safe for large companies, still fast.</span>
          </label>
        </div>
      </fieldset>

      <div class="group-row">
      <!-- Errors -->
      <fieldset class="group">
        <legend>When something goes wrong</legend>
        <div class="grid grid--2">
          <label class="field">
            <span class="label">Real errors — tries before Failed</span>
            <span class="input-unit"><input v-model.number="settings.maxAttempts" type="number" min="1" max="50" step="1" required /><span>{{ settings.maxAttempts === 1 ? 'try' : 'tries' }}</span></span>
            <span class="help">E.g. ledger not found. <b>Recommended 3.</b></span>
            <span v-if="settings.maxAttempts === 1" class="warn-note">1 = no second try: the job fails at the first error.</span>
          </label>
          <label class="field">
            <span class="label">Not connected — try again every</span>
            <span class="input-unit"><input v-model.number="settings.waitRetryMinutes" type="number" min="1" max="60" step="1" required /><span>{{ settings.waitRetryMinutes === 1 ? 'minute' : 'minutes' }}</span></span>
            <span class="help">WhatsApp / Tally offline — never Failed, waits. <b>Recommended 1.</b></span>
          </label>
        </div>
      </fieldset>

      <!-- Clean-up -->
      <fieldset class="group">
        <legend>History</legend>
        <div class="grid">
          <label class="field">
            <span class="label">Keep finished jobs</span>
            <span class="input-unit"><input v-model.number="settings.keepDays" type="number" min="1" max="365" step="1" required /><span>days</span></span>
            <span class="help">Waiting jobs are never deleted. <b>Recommended 15.</b></span>
            <span v-if="settings.keepDays < 7" class="warn-note">Short: after a holiday the last jobs' logs may already be gone.</span>
          </label>
        </div>
      </fieldset>
      </div>

      <div class="form-foot">
        <span v-if="dirty" class="unsaved">● Unsaved changes</span>
        <button v-if="!isRecommended" class="link" type="button" @click="useRecommended">Use recommended values</button>
        <span class="spacer"></span>
        <button class="btn" type="button" :disabled="saving" @click="cancelEdit">Cancel</button>
        <button class="btn btn--primary" type="submit" :disabled="saving || !dirty">{{ saving ? 'Saving…' : 'Save settings' }}</button>
      </div>
    </form>
  </section>

  <section class="card jobs-card">
    <div class="head-row">
      <h2>Jobs <span class="count">{{ total }}</span></h2>
      <div class="filters">
        <select v-model="filters.status" aria-label="Status">
          <option value="">All statuses</option>
          <option value="pending">In queue</option>
          <option value="waiting">Waiting</option>
          <option value="running">Running</option>
          <option value="done">Done</option>
          <option value="failed">Failed</option>
          <option value="cancelled">Cancelled</option>
        </select>
        <select v-model="filters.feature" aria-label="Feature">
          <option value="">All features</option>
          <option v-for="(label, key) in FEATURES" :key="key" :value="key">{{ label }}</option>
        </select>
        <select v-model="filters.priority" aria-label="Priority">
          <option value="">All priorities</option>
          <option value="1">Instant (replies, approvals)</option>
          <option value="2">Normal (WhatsApp API)</option>
          <option value="3">Bulk (reminders)</option>
        </select>
        <input v-model="filters.search" class="search" type="search" placeholder="Search action or error" aria-label="Search" />
        <button class="btn btn--small" type="button" @click="reload">Refresh</button>
      </div>
    </div>
    <p v-if="actionMsg" class="alert" :class="`alert--${actionMsg.tone}`">{{ actionMsg.text }}</p>
    <p v-if="listError" class="alert alert--bad">{{ listError }}</p>
    <p v-if="!jobs.length && !listError" class="empty-list">No jobs{{ filters.status || filters.feature || filters.search ? ' match these filters' : ' yet' }}.</p>

    <template v-else>
      <table class="table jobs">
        <colgroup>
          <col class="c-id" />
          <col />
          <col class="c-company" />
          <col class="c-via" />
          <col class="c-status" />
          <col class="c-tries" />
          <col class="c-added" />
          <col class="c-act" />
        </colgroup>
        <thead>
          <tr>
            <th>#</th>
            <th>Action</th>
            <th>Company</th>
            <th>Via</th>
            <th>Status</th>
            <th class="r">Tries</th>
            <th>Added</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          <template v-for="job in jobs" :key="job.id">
            <tr class="row" :class="{ open: openId === job.id }" @click="toggle(job)">
              <td class="id">{{ job.id }}</td>
              <td class="action">
                <div class="title" :title="job.title">{{ job.title }}</div>
                <div v-if="noteOf(job)" class="note" :class="{ bad: job.status === 'failed', warn: job.waitReason }" :title="noteOf(job)">{{ noteOf(job) }}</div>
              </td>
              <td class="ellipsis" :title="companyName(job.companyId)">{{ companyName(job.companyId) }}</td>
              <td>
                <span class="lane" :class="`lane--${job.lane}`">{{ LANES[job.lane] ?? job.lane }}</span>
                <span
                  v-if="job.lane === 'whatsapp' && PRIORITIES[job.priority]"
                  class="prio"
                  :class="`prio--${PRIORITIES[job.priority].tone}`"
                  :title="job.aged ? 'Moved up from Bulk after waiting over 30 minutes' : 'Order in the WhatsApp queue'"
                >{{ PRIORITIES[job.priority].text }}<template v-if="job.aged"> ↑</template></span>
              </td>
              <td><span class="pill" :class="stateOf(job).tone ? `pill--${stateOf(job).tone}` : ''">{{ stateOf(job).text }}</span></td>
              <td class="r">{{ job.attempts }}</td>
              <td class="nowrap muted-cell" :title="when(job.createdAt)">{{ short(job.createdAt) }}</td>
              <td class="end" @click.stop>
                <button v-if="job.status === 'failed' || job.status === 'cancelled' || (job.status === 'pending' && (job.waitReason || job.attempts))" class="link" type="button" @click="act('retry', job)">
                  {{ job.status === 'pending' ? 'Try now' : 'Retry' }}
                </button>
                <button v-if="job.status === 'pending' || job.status === 'running'" class="link link--bad" type="button" @click="act('cancel', job)">Cancel</button>
                <span class="chev" aria-hidden="true">{{ openId === job.id ? '▾' : '▸' }}</span>
              </td>
            </tr>
            <tr v-if="openId === job.id" class="detail">
              <td colspan="8">
                <p v-if="!detail" class="muted small">Loading…</p>
                <template v-else>
                  <div class="meta">
                    <span><b>Feature</b> {{ FEATURES[detail.feature] ?? detail.feature ?? '—' }}</span>
                    <span><b>Type</b> {{ detail.kind }}</span>
                    <span v-if="detail.status === 'pending'"><b>Next try</b> {{ when(detail.nextAttemptAt) }}</span>
                    <span v-if="detail.finishedAt"><b>Finished</b> {{ when(detail.finishedAt) }}</span>
                  </div>
                  <ol class="timeline">
                    <li v-for="(l, i) in detail.log" :key="i" :class="`ev--${l.event}`">
                      <span class="t">{{ when(l.at) }}</span>
                      <span class="pill pill--xs" :class="{ 'pill--bad': l.event === 'failed' || l.event === 'error', 'pill--warn': l.event === 'waiting', 'pill--ok': l.event === 'done', 'pill--info': l.event === 'started' }">{{ EVENT[l.event] ?? l.event }}</span>
                      <span class="d">{{ l.detail }}</span>
                    </li>
                  </ol>
                </template>
              </td>
            </tr>
          </template>
        </tbody>
      </table>

      <nav v-if="total > PAGE_SIZE" class="pager" aria-label="Pages">
        <span class="range">{{ range }}</span>
        <div class="pages">
          <button class="pg" type="button" :disabled="page === 1" @click="goTo(page - 1)">‹ Prev</button>
          <template v-for="(n, i) in pageList" :key="i">
            <span v-if="n === '…'" class="dots">…</span>
            <button v-else class="pg" :class="{ active: n === page }" type="button" @click="goTo(n)">{{ n }}</button>
          </template>
          <button class="pg" type="button" :disabled="page === pages" @click="goTo(page + 1)">Next ›</button>
        </div>
      </nav>
    </template>
  </section>
</template>

<style scoped>
.head-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 10px;
}
.head-row h2 {
  margin: 0;
}
.cols {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 14px;
  align-items: start;
}
.field {
  display: grid;
  gap: 4px;
}
.label {
  font-size: 13px;
  font-weight: 600;
}
.help {
  font-size: 12px;
  color: var(--muted);
}
.actions {
  align-self: end;
}
.tiles {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 12px;
  margin-bottom: 18px;
}
.tile {
  display: grid;
  gap: 2px;
  text-align: left;
  padding: 12px 14px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--surface);
  color: var(--fg);
  font: inherit;
  cursor: pointer;
}
.tile.active {
  outline: 2px solid var(--accent);
}
.tile__value {
  font-size: 22px;
  font-weight: 700;
}
.tile__label {
  font-size: 12px;
  color: var(--muted);
}
.tile--warn .tile__value {
  color: var(--warn);
}
.tile--bad .tile__value {
  color: var(--bad);
}
.tile--ok .tile__value {
  color: var(--ok);
}
.filters {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
.jobs .row {
  cursor: pointer;
}
.jobs .row.open,
.jobs .row:hover {
  background: var(--bg);
}
.title {
  font-weight: 600;
}
.note {
  font-size: 12px;
  color: var(--muted);
}
.note.bad {
  color: var(--bad);
}
.nowrap {
  white-space: nowrap;
}
.small {
  font-size: 12px;
  margin-bottom: 8px;
}
.btn--small {
  padding: 4px 10px;
  font-size: 12px;
  margin-left: 4px;
}
.detail td {
  background: var(--bg);
}
.table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}
.table th,
.table td {
  text-align: left;
  padding: 10px 8px;
  border-bottom: 1px solid var(--line);
  vertical-align: top;
}
.table th {
  font-size: 12px;
  color: var(--muted);
  font-weight: 600;
}
.table.log td {
  padding: 6px 8px;
}
select {
  font: inherit;
  padding: 7px 10px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--surface);
  color: var(--fg);
}
.pill {
  display: inline-block;
  font-size: 12px;
  font-weight: 600;
  padding: 3px 10px;
  border-radius: 999px;
  background: var(--idle-bg);
  color: var(--muted);
}
.pill--ok {
  background: var(--ok-bg);
  color: var(--ok);
}
.pill--info {
  background: var(--info-bg);
  color: var(--info);
}
.pill--warn {
  background: var(--warn-bg);
  color: var(--warn);
}
.pill--bad {
  background: var(--bad-bg);
  color: var(--bad);
}
.unit {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
}
.unit input {
  width: 100px;
}
/* ---- pause confirmation */
.confirm-box {
  border: 1px solid var(--warn);
  background: var(--warn-bg);
  border-radius: 10px;
  padding: 12px 14px;
  margin-bottom: 12px;
  font-size: 13px;
}
.confirm-box strong {
  color: var(--warn);
}
.confirm-points {
  margin: 6px 0 10px;
  padding-left: 18px;
  display: grid;
  gap: 3px;
  font-size: 12.5px;
}
.confirm-actions {
  display: flex;
  gap: 8px;
}
.btn--danger {
  background: var(--bad);
  border-color: var(--bad);
  color: #fff;
}
/* ---- jobs list: compact */
.jobs-card h2 {
  display: flex;
  align-items: center;
  gap: 8px;
}
.count {
  font-size: 12px;
  font-weight: 600;
  color: var(--muted);
  background: var(--idle-bg);
  border-radius: 999px;
  padding: 1px 8px;
}
.filters select,
.filters input {
  font-size: 12.5px;
  padding: 6px 9px;
}
.filters .search {
  width: 190px;
}
.empty-list {
  margin: 18px 0 6px;
  text-align: center;
  color: var(--muted);
  font-size: 13px;
}
.table.jobs {
  table-layout: fixed;
  font-size: 12px;
}
.table.jobs th {
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.03em;
  padding: 7px 8px;
}
.table.jobs td {
  padding: 7px 8px;
  vertical-align: middle;
}
.c-id { width: 44px; }
.c-company { width: 120px; }
.c-via { width: 84px; }
.c-status { width: 92px; }
.c-tries { width: 48px; }
.c-added { width: 120px; }
.c-act { width: 110px; }
.id {
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}
.action {
  min-width: 0;
}
.title {
  font-size: 12.5px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.note {
  font-size: 11.5px;
  color: var(--muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.note.warn,
.help.warn {
  color: var(--warn);
}
.note.bad {
  color: var(--bad);
}
.ellipsis {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.muted-cell {
  color: var(--muted);
}
.r {
  text-align: right;
}
.end {
  text-align: right;
  white-space: nowrap;
}
.pill {
  font-size: 11px;
  padding: 2px 8px;
}
.pill--xs {
  font-size: 10.5px;
  padding: 1px 7px;
}
.prio {
  display: inline-block;
  margin-left: 4px;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
}
.prio--instant { background: #dff3e6; color: #176b3a; }
.prio--normal { background: #e5ecfb; color: #2a4f9e; }
.prio--bad, .prio--bulk { background: #f1ede6; color: #6b5a3a; }
.lane {
  display: inline-block;
  font-size: 11px;
  font-weight: 600;
  padding: 1px 7px;
  border-radius: 6px;
  border: 1px solid var(--line);
  color: var(--muted);
}
.lane--whatsapp {
  color: var(--ok);
  border-color: var(--ok);
}
.lane--tally {
  color: var(--info);
  border-color: var(--info);
}
.link {
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  background: none;
  border: none;
  color: var(--accent);
  cursor: pointer;
  padding: 2px 4px;
}
.link--bad {
  color: var(--bad);
}
.chev {
  display: inline-block;
  width: 14px;
  color: var(--muted);
  margin-left: 2px;
}
.detail td {
  padding: 10px 14px 12px;
}
.meta {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 16px;
  font-size: 11.5px;
  color: var(--muted);
  margin-bottom: 8px;
}
.meta b {
  font-weight: 600;
  color: var(--fg);
  margin-right: 4px;
}
.timeline {
  list-style: none;
  margin: 0;
  padding: 0 0 0 10px;
  border-left: 2px solid var(--line);
  display: grid;
  gap: 6px;
}
.timeline li {
  display: grid;
  grid-template-columns: 150px 80px 1fr;
  align-items: center;
  gap: 8px;
  font-size: 11.5px;
}
.timeline .t {
  color: var(--muted);
  white-space: nowrap;
}
.timeline .d {
  color: var(--fg);
}
.pager {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  margin-top: 12px;
  font-size: 12px;
}
.range {
  color: var(--muted);
}
.pages {
  display: flex;
  align-items: center;
  gap: 4px;
}
.pg {
  font: inherit;
  font-size: 12px;
  min-width: 30px;
  padding: 4px 9px;
  border: 1px solid var(--line);
  border-radius: 7px;
  background: var(--surface);
  color: var(--fg);
  cursor: pointer;
}
.pg:not(:disabled):hover {
  border-color: var(--accent);
}
.pg.active {
  background: var(--accent);
  border-color: var(--accent);
  color: #fff;
  font-weight: 600;
}
.pg:disabled {
  opacity: 0.45;
  cursor: default;
}
.dots {
  color: var(--muted);
  padding: 0 2px;
}

/* ---- status bar */
.statusbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  flex-wrap: wrap;
  padding: 14px 18px;
  border-left: 4px solid var(--ok);
}
.statusbar--paused {
  border-left-color: var(--warn);
  background: var(--warn-bg);
}
.state {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}
.dot {
  width: 12px;
  height: 12px;
  border-radius: 50%;
  background: var(--ok);
  box-shadow: 0 0 0 4px var(--ok-bg);
  flex: none;
}
.statusbar--paused .dot {
  background: var(--warn);
  box-shadow: 0 0 0 4px rgba(0, 0, 0, 0.04);
}
.state__title {
  font-weight: 700;
  font-size: 15px;
}
.state__line {
  font-size: 12.5px;
  color: var(--muted);
}
.state__actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  align-items: center;
}
.btn--warnline {
  border-color: var(--bad);
  color: var(--bad);
}
/* ---- tiles (override) */
.tile {
  gap: 0;
  padding: 10px 14px;
}
.tile__label {
  font-size: 12px;
  font-weight: 600;
  color: var(--fg);
}
.tile__value {
  font-size: 24px;
  line-height: 1.3;
}
.tile__hint {
  font-size: 11px;
  color: var(--muted);
}
.tile.active {
  outline: 2px solid var(--accent);
  background: var(--bg);
}
/* ---- settings */
.summary {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin: 6px 0 0;
}
.chip {
  font-size: 12px;
  padding: 3px 10px;
  border-radius: 999px;
  background: var(--bg);
  border: 1px solid var(--line);
  color: var(--fg);
}
.settings-form {
  display: grid;
  gap: 16px;
}
.group {
  border: 1px solid var(--line);
  border-radius: 10px;
  padding: 12px 18px 16px;
  margin: 0;
  min-width: 0;
}
.group-row {
  display: grid;
  grid-template-columns: 2fr 1fr;
  gap: 16px;
  align-items: stretch;
}
.group legend {
  font-size: 12px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--muted);
  padding: 0 6px;
}
.group__intro {
  margin: 0 0 10px;
  font-size: 12.5px;
  color: var(--muted);
}
.grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
  gap: 16px 28px;
}
.grid--3 {
  grid-template-columns: repeat(3, minmax(0, 1fr));
}
.grid--2 {
  grid-template-columns: repeat(2, minmax(0, 1fr));
}
.settings-form .field {
  gap: 6px;
  align-content: start;
}
.input-unit {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: var(--muted);
  white-space: nowrap;
}
.input-unit input {
  width: 68px;
  text-align: center;
}
.settings-form .field .help {
  font-size: 12px;
  line-height: 1.45;
  margin: 0;
}
@media (max-width: 900px) {
  .grid--3,
  .group-row {
    grid-template-columns: 1fr;
  }
}
@media (max-width: 560px) {
  .grid--2 {
    grid-template-columns: 1fr;
  }
}
.warn-note {
  font-size: 12px;
  color: var(--warn);
  font-weight: 600;
}
.form-foot {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.spacer {
  flex: 1;
}
.unsaved {
  font-size: 12.5px;
  color: var(--warn);
  font-weight: 600;
}
</style>
