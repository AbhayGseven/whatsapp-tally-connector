<script setup>
import { confirmBox } from '../utils/confirmBox.js';
import { computed, onBeforeUnmount, ref, toRef, watch } from 'vue';
import { useStatusStore } from '../stores/status.js';
import { useSelectionStore } from '../stores/selection.js';

const api = () => window.connector.rai;
const status = useStatusStore();

// ---------------------------------------------------------------- company

const companies = computed(() => status.companies);
const companyId = toRef(useSelectionStore(), 'companyId');
watch(
  companies,
  (list) => {
    if (list.length && !list.some((c) => c.id === companyId.value)) companyId.value = list[0].id;
  },
  { immediate: true },
);

const config = ref(null);
const loadMsg = ref(null);
const settingsMsg = ref(null);
const saving = ref(false);

async function loadConfig() {
  if (!companyId.value) return;
  try {
    config.value = await api().getConfig(companyId.value);
    loadMsg.value = null;
  } catch (error) {
    loadMsg.value = { tone: 'bad', text: error.message };
  }
}

async function save(patch, okText) {
  saving.value = true;
  settingsMsg.value = null;
  try {
    config.value = await api().saveSettings(companyId.value, patch);
    if (okText) settingsMsg.value = { tone: 'ok', text: okText };
  } catch (error) {
    settingsMsg.value = { tone: 'bad', text: error.message };
  } finally {
    saving.value = false;
  }
}

async function toggleCompany() {
  const on = !config.value.settings.enabled;
  if (!on && !await confirmBox(`Turn Reports with AI OFF for ${config.value.companyName}? Report requests will not be answered until it is on again.`)) return;
  save({ enabled: on }, on ? 'Reports with AI is ON: the people in the list get the menu when they write.' : 'Reports with AI is OFF for this company.');
}
const toggleAi = () => save({ useAi: !config.value.settings.useAi });
// A default period in months: saved when valid; else the old value is put back.
const PERIOD_NAMES = { plMonths: 'Profit & Loss', stockMonths: 'Stock level', billMonths: 'Sales bills', ledgerMonths: 'Customer ledger' };
function setMonths(key, input) {
  const n = Number(input.value);
  if (n === config.value.settings[key]) return;
  input.value = config.value.settings[key];
  save({ [key]: n }, `${PERIOD_NAMES[key]}: default period ${n} months.`);
}

// WhatsApp formatting for the preview: *bold*, _italic_ (the text is escaped first).
const waHtml = (text) =>
  String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\*([^*\n]+)\*/g, '<strong>$1</strong>')
    .replace(/(^|[\s(])_([^_\n]+)_/g, '$1<em>$2</em>');

// The 5 reports as cards: what each one sends and its default period.
// P&L and Sales bills cover a period (editable); Balance Sheet and Stock are as on today, as in Tally.
const REPORT_INFO = [
  {
    key: 'pl', n: 1, icon: '📊', title: 'Profit & Loss',
    text: "Tally's Profit & Loss A/c – sales, purchases, expenses, gross and net profit.",
    months: 'plMonths',
  },
  {
    key: 'bs', n: 2, icon: '📘', title: 'Balance Sheet',
    text: "Tally's Balance Sheet as on today – liabilities and assets with totals.",
  },
  {
    key: 'stock', n: 3, icon: '📦', title: 'Stock level',
    text: 'Opening, inward, outward and closing of the period, godown-wise – all items or one item. The ₹ value only to people allowed to see it.',
    months: 'stockMonths',
  },
  {
    key: 'bill', n: 4, icon: '🧾', title: 'Sales bills',
    text: "One permission gives both views: the bill-wise list of a period, or one bill as Tally's own invoice print.",
    months: 'billMonths',
  },
  {
    key: 'ledger', n: 5, icon: '📒', title: 'Customer ledger',
    text: "A customer's or supplier's ledger statement by name (\"5 sharma\") – opening, debit, credit and closing, every entry in the PDF.",
    months: 'ledgerMonths',
  },
];
const previewRole = ref('owner');
const people = computed(() => {
  const users = config.value?.users ?? [];
  return { total: users.length, active: users.filter((u) => u.enabled).length, owners: users.filter((u) => u.role === 'owner').length, sales: users.filter((u) => u.role === 'sales').length };
});

// ---------------------------------------------------------------- people

const REPORT_KEYS = ['pl', 'bs', 'stock', 'bill', 'ledger'];
const NUMBER = { pl: 1, bs: 2, stock: 3, bill: 4, ledger: 5 };
const ROLES = { owner: 'Owner', sales: 'Salesperson' };
const blank = (role = 'sales') => ({
  id: null,
  name: '',
  number: '',
  role,
  reports: [...(config.value?.roleDefaults?.[role]?.reports ?? ['stock', 'bill'])],
  showValue: config.value?.roleDefaults?.[role]?.showValue ?? false,
  enabled: true,
});
const form = ref(null);
const userMsg = ref(null);
const savingUser = ref(false);

const startAdd = () => {
  form.value = blank('sales');
  userMsg.value = null;
};
const startEdit = (u) => {
  form.value = { id: u.id, name: u.name, number: u.number, role: u.role, reports: [...u.reports], showValue: u.showValue, enabled: u.enabled };
  userMsg.value = null;
};
// A role chosen: its default reports (they can still be changed).
function setRole(role) {
  const d = config.value.roleDefaults[role];
  form.value = { ...form.value, role, reports: [...d.reports], showValue: d.showValue };
}
function toggleReport(key) {
  const r = form.value.reports;
  form.value.reports = r.includes(key) ? r.filter((k) => k !== key) : REPORT_KEYS.filter((k) => k === key || r.includes(k));
}

// Vue keeps the form in a reactive Proxy, which Electron cannot pass to the app: send a plain copy.
const plain = (o) => JSON.parse(JSON.stringify(o));

async function saveUser() {
  savingUser.value = true;
  userMsg.value = null;
  try {
    const wasNew = !form.value.id;
    const name = form.value.name;
    config.value = await api().saveUser(companyId.value, plain(form.value));
    userMsg.value = { tone: 'ok', text: wasNew ? `${name} added.` : `${name} saved.` };
    form.value = null;
  } catch (error) {
    userMsg.value = { tone: 'bad', text: error.message };
  } finally {
    savingUser.value = false;
  }
}

async function toggleUser(u) {
  try {
    config.value = await api().saveUser(companyId.value, plain({ ...u, enabled: !u.enabled }));
  } catch (error) {
    userMsg.value = { tone: 'bad', text: error.message };
  }
}

async function removeUser(u) {
  if (!await confirmBox(`Remove ${u.name} (+${u.number})? This number will not get reports any more.`)) return;
  try {
    config.value = await api().deleteUser(companyId.value, u.id);
    userMsg.value = { tone: 'ok', text: `${u.name} removed.` };
  } catch (error) {
    userMsg.value = { tone: 'bad', text: error.message };
  }
}

// ---------------------------------------------------------------- requests

const PAGE_SIZES = [10, 20, 50, 100];
const pageSize = ref(10);
const requests = ref({ total: 0, rows: [] });
const page = ref(1);
const statusFilter = ref('');
const reqMsg = ref(null);
const exporting = ref(false);
const pages = computed(() => Math.max(1, Math.ceil(requests.value.total / pageSize.value)));
const shownFrom = computed(() => (requests.value.total ? (page.value - 1) * pageSize.value + 1 : 0));
const shownTo = computed(() => Math.min(page.value * pageSize.value, requests.value.total));
// Page buttons: the first, the last and two either side of this page ("…" for the gaps).
const pageButtons = computed(() => {
  const out = [];
  for (let p = 1; p <= pages.value; p += 1) {
    if (p === 1 || p === pages.value || Math.abs(p - page.value) <= 2) out.push(p);
    else if (out.at(-1) !== '…') out.push('…');
  }
  return out;
});

async function loadRequests() {
  if (!companyId.value) return;
  try {
    requests.value = await api().listRequests(companyId.value, { page: page.value, pageSize: pageSize.value, status: statusFilter.value });
    if (page.value > pages.value) page.value = pages.value;
    reqMsg.value = null;
  } catch (error) {
    reqMsg.value = { tone: 'bad', text: error.message };
  }
}

// Every request of the chosen filter (not only this page) as an Excel file: XML Spreadsheet
// (.xls), opens in Excel / LibreOffice.
async function exportExcel() {
  exporting.value = true;
  reqMsg.value = null;
  try {
    const rows = [];
    for (let p = 1; ; p += 1) {
      const part = await api().listRequests(companyId.value, { page: p, pageSize: 100, status: statusFilter.value });
      rows.push(...part.rows);
      if (!part.rows.length || rows.length >= part.total) break;
    }
    if (!rows.length) {
      reqMsg.value = { tone: 'warn', text: 'Nothing to export for this filter.' };
      return;
    }
    const xml = (v) =>
      String(v ?? '')
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/\n/g, '&#10;');
    const cell = (v, style = '') => `<Cell${style ? ` ss:StyleID="${style}"` : ''}><Data ss:Type="String">${xml(v)}</Data></Cell>`;
    const stamp = (ms) => {
      if (!ms) return '';
      const d = new Date(ms);
      const p2 = (n) => String(n).padStart(2, '0');
      return `${p2(d.getDate())}-${MONTHS[d.getMonth()]}-${d.getFullYear()} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
    };
    const head = ['Code', 'Time', 'Name', 'Number', 'Report', 'Asked for', 'Message', 'Status', 'Result'];
    const lines = rows.map(
      (r) =>
        `<Row>${[
          r.code,
          stamp(r.createdAt),
          r.userName,
          r.senderNumber ? `+${r.senderNumber}` : '',
          label(r.kind),
          asked(r),
          r.text,
          STATUS[r.status]?.label ?? r.status,
          r.result,
        ]
          .map((v) => cell(v))
          .join('')}</Row>`,
    );
    const filter = FILTERS.find((f) => f.value === statusFilter.value)?.label ?? 'All';
    const doc = `<?xml version="1.0" encoding="UTF-8"?>
<?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
<Styles><Style ss:ID="h"><Font ss:Bold="1"/><Interior ss:Color="#E8F5EE" ss:Pattern="Solid"/></Style><Style ss:ID="t"><Font ss:Bold="1" ss:Size="13"/></Style></Styles>
<Worksheet ss:Name="Reports with AI">
<Table>
${[90, 110, 110, 110, 130, 170, 240, 70, 280].map((w) => `<Column ss:Width="${w}"/>`).join('')}
<Row>${cell(`Reports with AI – requests – ${config.value?.companyName ?? ''}`, 't')}</Row>
<Row>${cell(`Filter: ${filter} · ${rows.length} request(s) · exported ${stamp(Date.now())}`)}</Row>
<Row></Row>
<Row>${head.map((h) => cell(h, 'h')).join('')}</Row>
${lines.join('\n')}
</Table>
</Worksheet>
</Workbook>`;
    const blob = new Blob([doc], { type: 'application/vnd.ms-excel' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `reports-with-ai-${String(config.value?.companyName ?? 'company').replace(/[^\w-]+/g, '_')}-${new Date().toISOString().slice(0, 10)}.xls`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    reqMsg.value = { tone: 'ok', text: `${rows.length} request(s) exported to Excel.` };
  } catch (error) {
    reqMsg.value = { tone: 'bad', text: error.message };
  } finally {
    exporting.value = false;
  }
}

watch(statusFilter, () => {
  page.value = 1;
  loadRequests();
});
watch(pageSize, () => {
  page.value = 1;
  loadRequests();
});
watch(page, loadRequests);
watch(
  () => status.snapshot?.reportsAi?.version,
  () => {
    loadConfig();
    loadRequests();
  },
);
watch(
  companyId,
  (id) => {
    config.value = null;
    settingsMsg.value = null;
    form.value = null;
    userMsg.value = null;
    page.value = 1;
    if (!id) return;
    loadConfig();
    loadRequests();
  },
  { immediate: true },
);

// ---------------------------------------------------------------- helpers

const STATUS = {
  queued: { label: 'Working', tone: 'info' },
  sent: { label: 'Sent', tone: 'ok' },
  denied: { label: 'Not sent', tone: 'warn' },
  failed: { label: 'Failed', tone: 'bad' },
};
const FILTERS = [
  { value: '', label: 'All' },
  { value: 'sent', label: 'Sent' },
  { value: 'denied', label: 'Not sent' },
  { value: 'failed', label: 'Failed' },
  { value: 'queued', label: 'Working' },
];
const time = (ms) => (ms ? new Date(ms).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—');
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const ymdText = (v) => {
  const m = String(v ?? '').match(/^(\d{4})(\d{2})(\d{2})$/);
  return m ? `${Number(m[3])}-${MONTHS[Number(m[2]) - 1]}-${m[1]}` : 'today';
};
const label = (k) => `${NUMBER[k]} – ${config.value?.labels?.[k] ?? k}`;
const asked = (r) => {
  const d = r.detail ?? {};
  const ai = d.by === 'ai' ? ' (AI)' : '';
  if (r.kind === 'pl') {
    if (d.from) return `${ymdText(d.from)} to ${ymdText(d.to)}${ai}`;
    if (d.fy) return `this financial year${ai}`;
    return `${d.months === 0 ? 'this month' : `last ${d.months} months`}${d.default ? ' (default)' : ''}${ai}`;
  }
  if (r.kind === 'bs') return `as at ${ymdText(d.asOn)}${ai}`;
  if (r.kind === 'stock') {
    const when = d.from ? `${ymdText(d.from)} to ${ymdText(d.to)}` : d.fy ? 'this financial year' : d.months === 0 ? 'this month' : Number.isInteger(d.months) ? `last ${d.months} months${d.default ? ' (default)' : ''}` : 'as on today';
    return `${d.item ? `"${d.item}"` : 'all items'}, ${when}${ai}`;
  }
  if (r.kind === 'bill') {
    if (d.billNo) return `no. ${d.billNo}${ai}`;
    if (d.from) return `list ${ymdText(d.from)} to ${ymdText(d.to)}${ai}`;
    return `list, ${d.fy ? 'this financial year' : d.months === 0 ? 'this month' : `last ${d.months} months`}${d.default ? ' (default)' : ''}${ai}`;
  }
  if (r.kind === 'ledger') {
    const when = d.from ? `${ymdText(d.from)} to ${ymdText(d.to)}` : d.fy ? 'this financial year' : d.months === 0 ? 'this month' : `last ${d.months} months${d.default ? ' (default)' : ''}`;
    return `${d.party ? `"${d.party}"` : 'no name given'}, ${when}${ai}`;
  }
  return ai;
};
// ---------------------------------------------------------------- activity log
// Everything Reports with AI did, newest first: WhatsApp messages received and answers sent,
// AI requests, Tally requests (with the answer), and each request's result. Live while open.
const logOpen = ref(false);
const logRows = ref([]);
const logFilter = ref('all');
const logDetail = ref(null);
const logError = ref(null);
let logTimer = null;
const LOG_CLEARED_KEY = (id) => `wtc.rai.logClearedAt.${id}`;
const logClearedAt = ref(0);
function readLogClearedAt() {
  try {
    logClearedAt.value = Number(localStorage.getItem(LOG_CLEARED_KEY(companyId.value))) || 0;
  } catch {
    logClearedAt.value = 0;
  }
}
async function loadLog() {
  if (!companyId.value) return;
  try {
    logRows.value = await api().activityLog(companyId.value);
    logError.value = null;
  } catch (error) {
    logError.value = error.message;
  }
}
function stopLogTimer() {
  clearInterval(logTimer);
  logTimer = null;
}
function toggleLog() {
  logOpen.value = !logOpen.value;
  stopLogTimer();
  if (logOpen.value) {
    readLogClearedAt();
    loadLog();
    logTimer = setInterval(loadLog, 2000);
  }
}
async function clearLog() {
  if (!await confirmBox('Clear the activity log? It starts empty from now. Requests are not changed.')) return;
  try {
    await api().clearActivity(companyId.value);
    logClearedAt.value = Date.now();
    try {
      localStorage.setItem(LOG_CLEARED_KEY(companyId.value), String(logClearedAt.value));
    } catch {
      // storage not available: cleared for this session only
    }
    logDetail.value = null;
    loadLog();
  } catch (error) {
    logError.value = error.message;
  }
}
const LOG_FILTERS = [
  { value: 'all', label: 'All' },
  { value: 'whatsapp', label: 'WhatsApp' },
  { value: 'ai', label: 'AI' },
  { value: 'tally', label: 'Tally requests' },
  { value: 'request', label: 'Requests' },
];
const SOURCE = { whatsapp: 'WhatsApp', ai: 'AI', tally: 'Tally', request: 'Request' };
const RESULT = { ok: 'OK', running: 'Waiting…', wait: 'Waiting', idle: 'Info', error: 'Failed', timeout: 'Timed out', 'tally-error': 'Tally error' };
const logVisible = computed(() => logRows.value.filter((r) => r.at >= logClearedAt.value));
const logShown = computed(() => (logFilter.value === 'all' ? logVisible.value : logVisible.value.filter((r) => r.source === logFilter.value)));
async function openLogRow(row) {
  if (logDetail.value?.key === row.key) {
    logDetail.value = null;
    return;
  }
  if (!row.ref || !row.hasBody) {
    logDetail.value = { key: row.key, row };
    return;
  }
  try {
    // Plain values: a Vue (reactive) object cannot cross the Electron bridge.
    const full = await api().activityEntry({ kind: row.ref.kind, id: row.ref.id });
    logDetail.value = { key: row.key, row, ...(full ?? { request: '', response: '(no longer kept)' }) };
  } catch (error) {
    logError.value = error.message;
  }
}
const size = (bytes) => (bytes === null || bytes === undefined ? '' : bytes < 1024 ? `${bytes} B` : bytes < 1048576 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1048576).toFixed(1)} MB`);
const copyText = (text) => navigator.clipboard?.writeText(text ?? '');
const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const took = (ms) => (ms === null || ms === undefined ? '—' : ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);
watch(companyId, () => {
  logDetail.value = null;
  readLogClearedAt();
  if (logOpen.value) loadLog();
});
onBeforeUnmount(stopLogTimer);
</script>

<template>
  <header class="page-header">
    <div>
      <h1>Reports with AI</h1>
      <p class="muted sub">Tally reports on WhatsApp – as text and PDF.</p>
    </div>
  </header>

  <section v-if="companies.length === 0" class="card empty">
    <p>Connect a Tally company first.</p>
    <router-link to="/companies" class="btn btn--primary">Connect Company</router-link>
  </section>

  <template v-else>
    <div class="company-pick">
      <label for="rai-company">Company</label>
      <select id="rai-company" v-model="companyId">
        <option v-for="c in companies" :key="c.id" :value="c.id">{{ c.name }}</option>
      </select>
    </div>

    <p v-if="loadMsg" class="alert" :class="`alert--${loadMsg.tone}`">{{ loadMsg.text }}</p>

    <template v-if="config">
      <!-- ============================== STATUS STRIP ============================== -->
      <section class="card hero" :class="{ off: !config.settings.enabled }">
        <div class="hero__main">
          <div class="hero__title">
            <h2>{{ config.companyName }}</h2>
            <span class="muted small">
              Replies from
              <template v-if="config.account">{{ config.account.label }}</template>
              <router-link v-else to="/whatsapp" class="warn-link">no WhatsApp number – connect one</router-link>
            </span>
          </div>
          <button type="button" class="switch" :class="{ on: config.settings.enabled }" role="switch" :aria-checked="config.settings.enabled" :disabled="saving" @click="toggleCompany">
            <span class="switch__knob" />
            <span class="switch__text">{{ config.settings.enabled ? 'ON' : 'OFF' }}</span>
          </button>
        </div>
        <div class="stats">
          <div class="stat">
            <span class="stat__value">{{ people.active }}<span class="stat__of">/{{ people.total }}</span></span>
            <span class="stat__label">People active</span>
            <span class="stat__hint">{{ people.owners }} owner · {{ people.sales }} sales</span>
          </div>
          <div class="stat">
            <span class="stat__value">{{ config.stats.today }}</span>
            <span class="stat__label">Requests today</span>
            <span class="stat__hint">{{ config.stats.sent }} sent · {{ config.stats.denied }} not sent</span>
          </div>
          <div class="stat" :class="{ 'stat--bad': config.stats.failed }">
            <span class="stat__value">{{ config.stats.failed }}</span>
            <span class="stat__label">Failed today</span>
          </div>
          <div class="stat">
            <span class="stat__value">{{ config.settings.useAi ? 'On' : 'Off' }}</span>
            <span class="stat__label">AI reading</span>
          </div>
        </div>
        <p v-if="settingsMsg" class="alert msg" :class="`alert--${settingsMsg.tone}`">
          {{ settingsMsg.text }}
          <button type="button" class="msg__close" aria-label="Close" @click="settingsMsg = null">×</button>
        </p>
        <p v-if="!config.settings.enabled" class="note">OFF – add people below, then turn it ON.</p>
        <p v-else-if="!people.active" class="note">No active person yet – add one below.</p>
      </section>

      <!-- ============================== REPORTS + PREVIEW ============================== -->
      <div class="split">
        <section class="card">
          <header class="bar">
            <div class="bar__title">
              <h2>Reports on the menu</h2>
              <span class="muted small">Default period for each report.</span>
            </div>
          </header>
          <div class="reports-grid">
            <article v-for="r in REPORT_INFO" :key="r.key" class="report" :title="r.text">
              <span class="report__num">{{ r.n }}</span>
              <strong class="report__title">{{ r.title }}</strong>
              <label v-if="r.months" class="months">
                <input type="number" :min="config.monthLimits.min" :max="config.monthLimits.max" :value="config.settings[r.months]" :disabled="saving" :aria-label="`${r.title} default period in months`" @change="setMonths(r.months, $event.target)" />
                <span>months</span>
              </label>
              <span v-else class="months__fixed" title="Tally shows it as on a date, not for a period.">As on today</span>
            </article>
          </div>
          <div class="ai-row">
            <div>
              <div class="setting__label">Read messages with AI</div>
              <p class="setting__help">Understands plain words. Figures always come from Tally.</p>
            </div>
            <button type="button" class="switch switch--sm" :class="{ on: config.settings.useAi }" role="switch" :aria-checked="config.settings.useAi" aria-label="Read messages with AI" :disabled="saving" @click="toggleAi">
              <span class="switch__knob" />
            </button>
          </div>
        </section>

        <aside class="card phone">
          <header class="phone__bar">
            <span>WhatsApp preview</span>
            <div class="seg">
              <button type="button" :class="{ active: previewRole === 'owner' }" @click="previewRole = 'owner'">Owner</button>
              <button type="button" :class="{ active: previewRole === 'sales' }" @click="previewRole = 'sales'">Salesperson</button>
            </div>
          </header>
          <div class="phone__chat">
            <div class="bubble bubble--out">hi</div>
            <div class="bubble bubble--in" v-html="waHtml(previewRole === 'owner' ? config.menuPreview : config.salesPreview)" />
          </div>
        </aside>
      </div>

      <!-- ============================== PEOPLE ============================== -->
      <section class="card">
        <header class="bar">
          <div class="bar__title">
            <h2>Authorised numbers</h2>
            <span class="muted small">Only these numbers get the reports menu.</span>
          </div>
          <button v-if="!form" type="button" class="btn btn--primary btn--sm" @click="startAdd">+ Add person</button>
        </header>
        <p v-if="userMsg" class="alert msg" :class="`alert--${userMsg.tone}`">
          {{ userMsg.text }}
          <button type="button" class="msg__close" aria-label="Close" @click="userMsg = null">×</button>
        </p>

        <form v-if="form" class="user-form" @submit.prevent="saveUser">
          <h3 class="user-form__title">{{ form.id ? `Edit ${form.name || 'person'}` : 'Add a person' }}</h3>
          <div class="user-form__row">
            <label class="mini-field">
              <span>Name</span>
              <input v-model="form.name" maxlength="60" placeholder="e.g. Ramesh" required />
            </label>
            <label class="mini-field">
              <span>WhatsApp number</span>
              <input v-model="form.number" placeholder="e.g. 98765 43210" inputmode="tel" required />
            </label>
            <div class="mini-field">
              <span>Role</span>
              <div class="seg seg--lg">
                <button v-for="(text, key) in ROLES" :key="key" type="button" :class="{ active: form.role === key }" @click="setRole(key)">{{ text }}</button>
              </div>
            </div>
          </div>
          <div class="mini-field">
            <span>Reports this person may get</span>
            <div class="chips-pick">
              <button v-for="r in REPORT_INFO" :key="r.key" type="button" class="pick" :class="{ active: form.reports.includes(r.key) }" :aria-pressed="form.reports.includes(r.key)" @click="toggleReport(r.key)">
                {{ r.n }} – {{ r.title }}
              </button>
            </div>
          </div>
          <label class="tick">
            <input v-model="form.showValue" type="checkbox" />
            Show stock value (₹) in Stock level
          </label>
          <div class="form-actions">
            <button type="button" class="btn btn--sm" @click="form = null">Cancel</button>
            <button type="submit" class="btn btn--primary btn--sm" :disabled="savingUser || !form.reports.length">{{ form.id ? 'Save' : 'Add person' }}</button>
          </div>
        </form>

        <ul v-if="config.users.length" class="people">
          <li v-for="u in config.users" :key="u.id" class="person" :class="{ dim: !u.enabled }">
            <span class="avatar" :class="`avatar--${u.role}`">{{ u.name.slice(0, 1).toUpperCase() }}</span>
            <div class="person__main">
              <div class="person__name">
                {{ u.name }}
                <span class="role" :class="`role--${u.role}`">{{ ROLES[u.role] }}</span>
                <span v-if="u.usedBy" class="pill pill--warn" :title="`Its messages go to ${u.usedBy} first.`">{{ u.usedBy }} sender</span>
              </div>
              <div class="muted small mono">+{{ u.number }}</div>
              <div class="person__reports">
                <span v-for="r in REPORT_INFO.filter((x) => u.reports.includes(x.key))" :key="r.key" class="pill">{{ r.title }}</span>
                <span v-if="u.reports.includes('stock')" class="pill" :class="u.showValue ? 'pill--ok' : ''">{{ u.showValue ? '₹ value shown' : 'no ₹ value' }}</span>
              </div>
            </div>
            <div class="person__actions">
              <button type="button" class="switch switch--sm" :class="{ on: u.enabled }" role="switch" :aria-checked="u.enabled" :aria-label="`${u.name} active`" :title="u.enabled ? 'Active' : 'Paused'" @click="toggleUser(u)">
                <span class="switch__knob" />
              </button>
              <button type="button" class="btn btn--sm" @click="startEdit(u)">Edit</button>
              <button type="button" class="btn btn--sm btn--ghost" @click="removeUser(u)">Remove</button>
            </div>
          </li>
        </ul>
        <div v-else-if="!form" class="empty-people">
          <p>No one added yet.</p>
          <button type="button" class="btn btn--primary btn--sm" @click="startAdd">+ Add person</button>
        </div>
      </section>

      <!-- ============================== REQUESTS ============================== -->
      <section class="card">
        <header class="bar">
          <div class="bar__title">
            <h2>Requests</h2>
          </div>
          <div class="req-tools">
          <div class="chips">
            <button v-for="f in FILTERS" :key="f.value" type="button" class="chip" :class="{ active: statusFilter === f.value }" @click="statusFilter = f.value">{{ f.label }}</button>
          </div>
          <button type="button" class="btn btn--sm" :disabled="exporting || !requests.total" :title="'All requests of this filter, as an Excel (XML) file'" @click="exportExcel">
            {{ exporting ? 'Exporting…' : '⬇ Export Excel' }}
          </button>
          </div>
        </header>
        <p v-if="reqMsg" class="alert" :class="`alert--${reqMsg.tone}`">{{ reqMsg.text }}</p>

        <div v-if="requests.rows.length" class="table-wrap">
          <table class="table">
            <thead>
              <tr>
                <th>Code</th>
                <th>Time</th>
                <th>From</th>
                <th>Report</th>
                <th>Message</th>
                <th>Status</th>
                <th>Result</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="r in requests.rows" :key="r.id">
                <td class="mono">{{ r.code }}</td>
                <td class="nowrap">{{ time(r.createdAt) }}</td>
                <td>{{ r.userName || (r.senderNumber ? `+${r.senderNumber}` : '—') }}</td>
                <td>{{ label(r.kind) }} <span class="muted small">{{ asked(r) }}</span></td>
                <td class="text">{{ r.text }}</td>
                <td><span class="pill" :class="`pill--${STATUS[r.status]?.tone}`">{{ STATUS[r.status]?.label ?? r.status }}</span></td>
                <td class="small">{{ r.result || '—' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p v-else class="empty-row muted">No requests yet.</p>

        <nav v-if="requests.total" class="pager" aria-label="Request pages">
          <span class="muted small">Showing {{ shownFrom }}–{{ shownTo }} of {{ requests.total }} request(s)</span>
          <div v-if="pages > 1" class="pages">
            <button type="button" class="page-btn" :disabled="page <= 1" aria-label="Previous page" @click="page -= 1">‹ Prev</button>
            <template v-for="(p, i) in pageButtons" :key="`${p}-${i}`">
              <span v-if="p === '…'" class="gap">…</span>
              <button v-else type="button" class="page-btn" :class="{ on: p === page }" :aria-current="p === page ? 'page' : undefined" @click="page = p">{{ p }}</button>
            </template>
            <button type="button" class="page-btn" :disabled="page >= pages" aria-label="Next page" @click="page += 1">Next ›</button>
          </div>
        </nav>
      </section>
      <!-- ============================== ACTIVITY LOG ============================== -->
      <section class="card log-card">
        <div class="head">
          <button type="button" class="log-toggle" :aria-expanded="logOpen" @click="toggleLog">
            <svg class="log-toggle__chevron" :class="{ open: logOpen }" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg>
            <h2>Activity log · {{ config.companyName }}</h2>
          </button>
          <span v-if="logOpen" class="log-actions">
            <span class="muted small">Live · {{ logShown.length }} entr{{ logShown.length === 1 ? 'y' : 'ies' }}</span>
            <button type="button" class="btn btn--sm btn--danger-line" :disabled="!logVisible.length" @click="clearLog">Clear logs</button>
          </span>
        </div>
        <p class="muted small">WhatsApp messages, AI, requests to Tally (with the answer) and replies. Click a row for details.</p>

        <template v-if="logOpen">
          <div class="log-filters">
            <button
              v-for="f in LOG_FILTERS"
              :key="f.value"
              type="button"
              class="log-chip"
              :class="{ on: logFilter === f.value }"
              @click="logFilter = f.value"
            >
              {{ f.label }}
            </button>
          </div>
          <p v-if="logError" class="alert alert--bad">{{ logError }}</p>
          <p v-if="!logShown.length" class="muted small">Nothing yet. Each step shows here as soon as someone asks for a report.</p>
          <div v-else class="table-wrap">
            <table class="table log-table">
              <thead>
                <tr>
                  <th>Time</th>
                  <th>What happened</th>
                  <th>Took</th>
                  <th>Result</th>
                </tr>
              </thead>
              <tbody>
                <template v-for="row in logShown" :key="row.key">
                  <tr class="log-row" :class="{ open: logDetail?.key === row.key }" @click="openLogRow(row)">
                    <td class="mono">{{ clock(row.at) }}<div class="muted small">{{ new Date(row.at).toLocaleDateString() }}</div></td>
                    <td>
                      <span class="log-src" :class="`log-src--${row.source}`">{{ SOURCE[row.source] ?? row.source }}</span>
                      <strong>{{ row.title }}</strong>
                      <div class="muted small" :class="{ mono: row.source === 'tally' }">{{ row.detail }}</div>
                    </td>
                    <td class="mono" :class="{ slow: row.ms >= 10000 }">{{ took(row.ms) }}</td>
                    <td>
                      <span class="log-badge" :class="`log-badge--${row.status}`">{{ RESULT[row.status] ?? row.status }}</span>
                      <div v-if="row.result || row.bytes" class="muted small">{{ row.result }}<template v-if="row.bytes !== null && row.bytes !== undefined"> · {{ size(row.bytes) }}</template></div>
                    </td>
                  </tr>

                  <!-- details -->
                  <tr v-if="logDetail?.key === row.key" class="log-detail">
                    <td colspan="4">
                      <div class="log-meta">
                        <span><span class="muted">When:</span> {{ new Date(row.at).toLocaleString() }}</span>
                        <template v-if="row.source === 'tally'">
                          <span v-if="logDetail.url"><span class="muted">Address:</span> <span class="mono">{{ logDetail.url }}</span></span>
                          <span v-if="logDetail.company"><span class="muted">Company:</span> {{ logDetail.company }}</span>
                          <span v-if="logDetail.filter"><span class="muted">Filter:</span> <span class="mono">{{ logDetail.filter }}</span></span>
                        </template>
                      </div>
                      <div v-if="row.hasBody" class="log-xml">
                        <div>
                          <div class="log-xml__head">
                            <strong>{{ row.source === 'tally' ? 'Request sent to Tally' : row.source === 'ai' ? 'Sent to the AI' : row.source === 'request' ? 'Request' : 'Text' }}</strong>
                            <button type="button" class="btn btn--sm btn--link" @click.stop="copyText(logDetail.request)">Copy</button>
                          </div>
                          <pre>{{ logDetail.request || (row.source === 'tally' ? '(no body: a plain check that Tally is running)' : '(nothing)') }}</pre>
                        </div>
                        <div>
                          <div class="log-xml__head">
                            <strong>{{ row.source === 'tally' ? "Tally's answer" : row.source === 'ai' ? "AI's answer" : row.source === 'request' ? 'Result' : 'Message' }}</strong>
                            <button type="button" class="btn btn--sm btn--link" @click.stop="copyText(logDetail.response)">Copy</button>
                          </div>
                          <pre>{{ logDetail.response || logDetail.error || (row.status === 'running' ? 'Waiting…' : '(nothing)') }}</pre>
                        </div>
                      </div>
                      <pre v-else-if="row.detail" class="log-text">{{ row.detail }}</pre>
                      <p v-else class="muted small">No text.</p>
                    </td>
                  </tr>
                </template>
              </tbody>
            </table>
          </div>
        </template>
      </section>
    </template>
  </template>
</template>

<style scoped>
.sub { margin: 2px 0 0; font-size: 13px; }
.small { font-size: 12px; }
.mono { font-family: var(--font-mono); }
.nowrap { white-space: nowrap; }
.empty { text-align: center; padding: 32px; }
.company-pick { display: flex; align-items: center; gap: 10px; margin-bottom: 16px; }
.company-pick label { font-weight: 600; font-size: 13px; }
select {
  font: inherit; padding: 7px 10px; border-radius: 8px;
  border: 1px solid var(--line); background: var(--bg); color: var(--fg);
}
.card { padding: 0; overflow: hidden; }
.bar {
  display: flex; align-items: center; gap: 12px; padding: 14px 20px;
  border-bottom: 1px solid var(--line); flex-wrap: wrap;
}
.bar__title { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.bar__title h2 { margin: 0; font-size: 15px; }
.warn-link { color: var(--warn); font-weight: 600; }

/* status strip */
.hero__main { display: flex; align-items: center; gap: 12px; padding: 16px 20px 12px; }
.hero__title { flex: 1; display: flex; flex-direction: column; }
.hero__title h2 { margin: 0; font-size: 16px; }
.stats {
  display: grid; grid-template-columns: repeat(4, minmax(0, 1fr));
  border-top: 1px solid var(--line);
}
.stat { display: flex; flex-direction: column; padding: 12px 20px; gap: 1px; }
.stat + .stat { border-left: 1px solid var(--line); }
.stat__value { font-size: 22px; font-weight: 700; line-height: 1.1; }
.stat__of { font-size: 14px; color: var(--muted); font-weight: 600; }
.stat__label { font-size: 12px; font-weight: 600; }
.stat__hint { font-size: 11.5px; color: var(--muted); }
.stat--bad .stat__value { color: var(--bad); }
.hero.off .stats { opacity: 0.6; }
.note {
  margin: 0 20px 14px; font-size: 12.5px; color: var(--warn);
  background: var(--warn-bg); padding: 8px 12px; border-radius: 8px;
}
.msg { margin: 0 20px 14px; display: flex; gap: 10px; }
.msg__close { margin-left: auto; border: 0; background: none; color: inherit; font-size: 16px; cursor: pointer; }

/* reports + preview */
.split { display: grid; grid-template-columns: minmax(0, 1fr) 340px; gap: 16px; align-items: stretch; margin-bottom: 18px; }
.split > .card { margin-bottom: 0; }
.split > section.card { display: flex; flex-direction: column; }
.phone { align-self: start; }
.reports-grid { display: flex; flex-direction: column; padding: 6px 20px; }
.report {
  display: flex; align-items: center; gap: 12px; padding: 12px 4px;
  border-bottom: 1px solid var(--line);
}
.report:last-child { border-bottom: 0; }
.report:hover { background: var(--bg); }
.report__title { flex: 1; min-width: 0; font-size: 13.5px; }
.report__num {
  width: 22px; height: 22px; border-radius: 50%; background: var(--accent); color: #fff;
  font-size: 12px; font-weight: 700; display: inline-flex; align-items: center; justify-content: center;
}
.report__num { flex-shrink: 0; }
.months__fixed { min-width: 112px; text-align: center; font-size: 12px; font-weight: 600; color: var(--muted); padding: 5px 10px; border-radius: 6px; background: var(--idle-bg); }
.months { min-width: 112px; display: inline-flex; align-items: center; justify-content: flex-end; gap: 6px; font-size: 12px; color: var(--muted); }
.months input {
  width: 52px; padding: 4px 6px; border-radius: 6px; text-align: center;
  border: 1px solid var(--line); background: var(--bg); color: var(--fg);
}
.ai-row {
  display: flex; align-items: center; gap: 16px; padding: 14px 20px 16px; border-top: 1px solid var(--line);
  margin-top: auto; background: var(--bg);
}
.ai-row > div { flex: 1; }
.setting__label { font-size: 13.5px; font-weight: 600; }
.setting__help { margin: 2px 0 0; font-size: 12.5px; color: var(--muted); }

.phone { position: sticky; top: 16px; }
.phone__bar {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 10px 14px; background: #075e54; color: #fff; font-size: 13px; font-weight: 600;
}
.phone__chat {
  background: #efeae2; padding: 14px; display: flex; flex-direction: column; gap: 8px;
  max-height: 560px; overflow-y: auto;
}
.bubble {
  max-width: 92%; padding: 7px 10px; border-radius: 8px; font-size: 12.5px; line-height: 1.45;
  white-space: pre-wrap; color: #111; box-shadow: 0 1px 1px rgba(0, 0, 0, 0.08);
}
.bubble--out { align-self: flex-end; background: #d9fdd3; }
.bubble--in { align-self: flex-start; background: #fff; }
.seg { display: inline-flex; border-radius: 999px; padding: 2px; background: rgba(255, 255, 255, 0.18); }
.seg button {
  border: 0; background: none; color: inherit; font: inherit; font-size: 11.5px; font-weight: 600;
  padding: 3px 10px; border-radius: 999px; cursor: pointer; opacity: 0.85;
}
.seg button.active { background: #fff; color: #075e54; opacity: 1; }
.seg--lg { background: var(--bg); border: 1px solid var(--line); align-self: flex-start; }
.seg--lg button { color: var(--muted); font-size: 12.5px; padding: 5px 14px; }
.seg--lg button.active { background: var(--accent); color: #fff; }

/* switch */
.switch {
  display: inline-flex; align-items: center; gap: 8px; border: 1px solid var(--line);
  background: var(--idle-bg); border-radius: 999px; padding: 3px 12px 3px 3px; cursor: pointer;
  font: inherit; font-size: 12.5px; font-weight: 700; color: var(--muted); flex-shrink: 0;
}
.switch__knob {
  width: 20px; height: 20px; border-radius: 50%; background: var(--surface);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.2); transition: transform 0.15s;
}
.switch.on { background: var(--accent); border-color: var(--accent); color: #fff; }
.switch--sm { padding: 2px; width: 38px; }
.switch--sm.on .switch__knob { transform: translateX(16px); }

/* people */
.user-form {
  display: flex; flex-direction: column; gap: 12px; padding: 16px 20px;
  border-bottom: 1px solid var(--line); background: var(--bg);
}
.user-form__title { margin: 0; font-size: 14px; }
.user-form__row { display: flex; gap: 12px; flex-wrap: wrap; }
.mini-field { display: flex; flex-direction: column; gap: 5px; font-size: 12.5px; font-weight: 600; min-width: 200px; }
.mini-field input {
  font: inherit; font-weight: 400; padding: 7px 10px; border-radius: 8px;
  border: 1px solid var(--line); background: var(--surface); color: var(--fg);
}
.chips-pick { display: flex; flex-wrap: wrap; gap: 8px; }
.pick {
  font: inherit; font-size: 12.5px; font-weight: 500; padding: 6px 12px; border-radius: 8px;
  border: 1px solid var(--line); background: var(--surface); color: var(--muted); cursor: pointer;
}
.pick.active { border-color: var(--accent); background: var(--ok-bg); color: var(--fg); font-weight: 600; }
.tick { display: flex; align-items: center; gap: 6px; font-size: 13px; }
.form-actions { display: flex; gap: 8px; justify-content: flex-end; }
.people { list-style: none; margin: 0; padding: 0; }
.person { display: flex; align-items: center; gap: 14px; padding: 12px 20px; border-bottom: 1px solid var(--line); }
.person:last-child { border-bottom: 0; }
.person.dim .person__main, .person.dim .avatar { opacity: 0.5; }
.avatar {
  width: 36px; height: 36px; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center;
  font-weight: 700; color: #fff; flex-shrink: 0;
}
.avatar--owner { background: #7c5cff; }
.avatar--sales { background: #0f9d8a; }
.person__main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.person__name { font-weight: 600; font-size: 13.5px; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.role { font-size: 11px; font-weight: 700; padding: 1px 8px; border-radius: 999px; }
.role--owner { background: #efeaff; color: #5b3fd6; }
.role--sales { background: #e2f6f2; color: #0b7d6e; }
.person__reports { display: flex; flex-wrap: wrap; }
.person__actions { display: flex; align-items: center; gap: 8px; }
.btn--ghost { background: none; }
.empty-people { padding: 24px 20px; text-align: center; font-size: 13px; }
.empty-people p { margin: 0 0 10px; }

/* tables + pills */
.table-wrap { overflow-x: auto; }
.table { width: 100%; border-collapse: collapse; font-size: 13px; }
.table th {
  text-align: left; font-size: 11.5px; text-transform: uppercase; letter-spacing: 0.03em; color: var(--muted);
  font-weight: 600; padding: 9px 12px; border-bottom: 1px solid var(--line); background: var(--bg);
}
.table td { padding: 9px 12px; border-bottom: 1px solid var(--line); vertical-align: middle; }
.table td.text { max-width: 260px; white-space: pre-wrap; word-break: break-word; }
.pill {
  display: inline-block; font-size: 11.5px; font-weight: 600; padding: 2px 9px; margin: 1px 4px 1px 0;
  border-radius: 999px; background: var(--idle-bg); color: var(--muted); white-space: nowrap;
}
.pill--ok { background: var(--ok-bg); color: var(--ok); }
.pill--warn { background: var(--warn-bg); color: var(--warn); }
.pill--bad { background: var(--bad-bg); color: var(--bad); }
.pill--info { background: var(--info-bg); color: var(--info); }
.chips { display: flex; gap: 6px; flex-wrap: wrap; }
.chip {
  font: inherit; font-size: 12px; padding: 4px 11px; border-radius: 999px; border: 1px solid var(--line);
  background: var(--surface); color: var(--muted); cursor: pointer;
}
.chip.active { background: var(--accent); border-color: var(--accent); color: #fff; }
.empty-row { padding: 18px 20px; margin: 0; font-size: 13px; }
.pager {
  display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px 16px;
  padding: 12px 20px; border-top: 1px solid var(--line);
}
.pages { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
.page-btn {
  font: inherit; font-size: 12.5px; min-width: 32px; height: 30px; padding: 0 10px; border-radius: 8px;
  border: 1px solid var(--line); background: var(--surface); color: var(--fg); cursor: pointer;
}
.page-btn:hover:not(:disabled) { border-color: var(--accent); }
.page-btn.on { background: var(--accent); border-color: var(--accent); color: #fff; font-weight: 600; }
.page-btn:disabled { opacity: 0.45; cursor: default; }
.gap { padding: 0 4px; color: var(--muted); }
.req-tools { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }

@media (max-width: 1100px) {
  .split { grid-template-columns: 1fr; }
  .phone { position: static; }
}
@media (max-width: 760px) {
  .stats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .stat:nth-child(3) { border-left: 0; }
}

/* ---- activity log (as in Voucher with AI) */
.card.log-card {
  padding: 18px 22px;
}
.head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  margin-bottom: 6px;
}
.log-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border: 0;
  background: none;
  padding: 0;
  cursor: pointer;
  color: inherit;
  font: inherit;
}
.log-toggle h2 {
  margin: 0;
}
.log-toggle__chevron {
  width: 16px;
  height: 16px;
  fill: none;
  stroke: currentColor;
  stroke-width: 2.2;
  transition: transform 0.15s;
}
.log-toggle__chevron.open {
  transform: rotate(90deg);
}
.log-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}
.btn--danger-line {
  border-color: var(--bad);
  color: var(--bad);
  background: transparent;
}
.btn--danger-line:not(:disabled):hover {
  background: var(--bad-bg, #fdecec);
}
.log-filters {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin: 6px 0 10px;
}
.log-chip {
  border: 1px solid var(--line);
  background: var(--surface);
  border-radius: 999px;
  padding: 4px 12px;
  font: inherit;
  font-size: 12.5px;
  color: var(--muted);
  cursor: pointer;
}
.log-chip.on {
  background: var(--accent);
  border-color: var(--accent);
  color: #fff;
  font-weight: 600;
}
.log-src {
  display: inline-block;
  margin-right: 6px;
  padding: 0 6px;
  border-radius: 4px;
  font-size: 10.5px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.03em;
  background: var(--idle-bg);
  color: var(--muted);
  vertical-align: 1px;
}
.log-src--tally {
  background: #e8effa;
  color: #2a67b1;
}
.log-src--whatsapp {
  background: var(--ok-bg);
  color: var(--ok);
}
.log-src--ai {
  background: #f3e8ff;
  color: #7b3fbf;
}
.log-src--request {
  background: #fff4e0;
  color: #9a5b00;
}
.log-text {
  margin: 0;
  padding: 10px;
  max-height: 240px;
  overflow: auto;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--surface);
  font-size: 12px;
  white-space: pre-wrap;
}
.log-table td {
  vertical-align: top;
}
.log-row {
  cursor: pointer;
}
.log-row:hover td,
.log-row.open td {
  background: var(--idle-bg);
}
.log-table .slow {
  color: var(--bad);
  font-weight: 700;
}
.log-badge {
  display: inline-block;
  padding: 1px 8px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 700;
  background: var(--idle-bg);
  color: var(--muted);
}
.log-badge--ok {
  background: var(--ok-bg);
  color: var(--ok);
}
.log-badge--wait,
.log-badge--running {
  background: #fff4e0;
  color: #9a5b00;
}
.log-badge--error,
.log-badge--timeout,
.log-badge--tally-error {
  background: var(--bad-bg, #fdecec);
  color: var(--bad);
}
.log-detail td {
  background: var(--bg);
}
.log-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 18px;
  font-size: 12.5px;
  margin-bottom: 8px;
}
.log-xml {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}
.log-xml__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12.5px;
  margin-bottom: 4px;
}
.log-xml pre {
  margin: 0;
  max-height: 320px;
  overflow: auto;
  padding: 10px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--surface);
  font-size: 11.5px;
  line-height: 1.45;
  white-space: pre-wrap;
  word-break: break-all;
}
@media (max-width: 800px) {
  .log-xml {
    grid-template-columns: 1fr;
  }
}
.btn--link {
  border-color: transparent;
  background: transparent;
  color: var(--muted);
  padding-left: 6px;
  padding-right: 6px;
}
.btn--link:not(:disabled):hover {
  color: var(--fg);
  text-decoration: underline;
}
.btn--link:disabled {
  background: transparent;
  border-color: transparent;
}
</style>
