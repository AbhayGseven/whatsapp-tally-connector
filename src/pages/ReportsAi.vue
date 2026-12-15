<script setup>
import { computed, ref, toRef, watch } from 'vue';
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

function toggleCompany() {
  const on = !config.value.settings.enabled;
  if (!on && !window.confirm(`Turn Reports with AI OFF for ${config.value.companyName}? Report requests will not be answered until it is on again.`)) return;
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
  if (!window.confirm(`Remove ${u.name} (+${u.number})? This number will not get reports any more.`)) return;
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
</script>

<template>
  <header class="page-header">
    <div>
      <h1>Reports with AI</h1>
      <p class="muted sub">Owners and salespeople ask on WhatsApp – the report comes back from TallyPrime as text and PDF in the same chat.</p>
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
            <span class="stat__hint">see Action Queue</span>
          </div>
          <div class="stat">
            <span class="stat__value">{{ config.settings.useAi ? 'On' : 'Off' }}</span>
            <span class="stat__label">AI reading</span>
            <span class="stat__hint">{{ config.settings.useAi ? 'own words understood' : 'menu only' }}</span>
          </div>
        </div>
        <p v-if="settingsMsg" class="alert msg" :class="`alert--${settingsMsg.tone}`">
          {{ settingsMsg.text }}
          <button type="button" class="msg__close" aria-label="Close" @click="settingsMsg = null">×</button>
        </p>
        <p v-if="!config.settings.enabled" class="note">OFF: no message is read for this company. Add the people below, then turn it ON.</p>
        <p v-else-if="!people.active" class="note">ON, but nobody is in the list yet: add the owner or a salesperson below.</p>
      </section>

      <!-- ============================== REPORTS + PREVIEW ============================== -->
      <div class="split">
        <section class="card">
          <header class="bar">
            <div class="bar__title">
              <h2>Reports on the menu</h2>
              <span class="muted small">Reply with the number, or the name: "p&amp;l", "balance sheet", "stock cement", "bills 3 months", "bill 245", "ledger sharma". Each person gets only the reports ticked for them below.</span>
            </div>
          </header>
          <div class="reports-grid">
            <article v-for="r in REPORT_INFO" :key="r.key" class="report">
              <div class="report__head">
                <span class="report__num">{{ r.n }}</span>
                <span class="report__icon" aria-hidden="true">{{ r.icon }}</span>
                <strong>{{ r.title }}</strong>
              </div>
              <p class="report__text">{{ r.text }}</p>
              <label v-if="r.months" class="months">
                Default period
                <input type="number" :min="config.monthLimits.min" :max="config.monthLimits.max" :value="config.settings[r.months]" :disabled="saving" @change="setMonths(r.months, $event.target)" />
                months
              </label>
              <div v-else class="months" title="A position report: Tally shows it as on a date, not for a period.">
                Default period <span class="months__fixed">As on today</span>
              </div>
            </article>
          </div>
          <div class="ai-row">
            <div>
              <div class="setting__label">Read messages with AI</div>
              <p class="setting__help">
                "is saal ka profit kitna hua", "cement ka stock godown wise" – AI only picks which report is wanted (and the period, item or bill
                no.); the figures always come from Tally. Uses the company's OpenAI key from Settings.
              </p>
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
            <span class="muted small">Only these numbers get the menu (personal chat). Owner: all 4 reports + stock value. Salesperson: Stock level + Sales bills, no stock value. Change it per person.</span>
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
                {{ r.icon }} {{ r.n }} – {{ r.title }}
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
                <span v-for="r in REPORT_INFO.filter((x) => u.reports.includes(x.key))" :key="r.key" class="pill">{{ r.icon }} {{ r.title }}</span>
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
          <p><strong>Nobody yet.</strong> Add the owner's or a salesperson's WhatsApp number – only they get the menu.</p>
          <button type="button" class="btn btn--primary btn--sm" @click="startAdd">+ Add person</button>
        </div>
      </section>

      <!-- ============================== REQUESTS ============================== -->
      <section class="card">
        <header class="bar">
          <div class="bar__title">
            <h2>Requests</h2>
            <span class="muted small">Who asked for which report, and what was sent.</span>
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
        <p v-else class="empty-row muted">Nothing yet. Requests appear here as soon as someone in the list asks.</p>

        <div v-if="requests.total" class="pager">
          <span class="muted small">Showing {{ shownFrom }}–{{ shownTo }} of {{ requests.total }}</span>
          <div class="pager__pages">
            <button type="button" class="btn btn--sm" :disabled="page <= 1" title="First page" @click="page = 1">«</button>
            <button type="button" class="btn btn--sm" :disabled="page <= 1" @click="page -= 1">‹ Prev</button>
            <template v-for="(p, i) in pageButtons" :key="`${p}-${i}`">
              <span v-if="p === '…'" class="muted small">…</span>
              <button v-else type="button" class="btn btn--sm" :class="{ 'btn--primary': p === page }" :aria-current="p === page ? 'page' : null" @click="page = p">{{ p }}</button>
            </template>
            <button type="button" class="btn btn--sm" :disabled="page >= pages" @click="page += 1">Next ›</button>
            <button type="button" class="btn btn--sm" :disabled="page >= pages" title="Last page" @click="page = pages">»</button>
          </div>
          <label class="muted small pager__size">
            Rows per page
            <select v-model.number="pageSize">
              <option v-for="n in PAGE_SIZES" :key="n" :value="n">{{ n }}</option>
            </select>
          </label>
        </div>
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
.split { display: grid; grid-template-columns: minmax(0, 1fr) 340px; gap: 16px; align-items: start; margin-bottom: 18px; }
.split > .card { margin-bottom: 0; }
.reports-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; padding: 16px 20px; }
.report {
  border: 1px solid var(--line); border-radius: 10px; padding: 12px 14px;
  display: flex; flex-direction: column; gap: 6px; background: var(--surface);
}
.report__head { display: flex; align-items: center; gap: 8px; font-size: 14px; }
.report__num {
  width: 22px; height: 22px; border-radius: 50%; background: var(--accent); color: #fff;
  font-size: 12px; font-weight: 700; display: inline-flex; align-items: center; justify-content: center;
}
.report__icon { font-size: 16px; }
.report__text { margin: 0; font-size: 12.5px; line-height: 1.45; color: var(--muted); flex: 1; }
.months__fixed { font-weight: 600; padding: 3px 8px; border-radius: 6px; background: var(--surface-2, rgba(0,0,0,0.05)); }
.months { display: inline-flex; align-items: center; gap: 6px; font-size: 12.5px; margin-top: 2px; }
.months input {
  width: 60px; padding: 4px 6px; border-radius: 6px;
  border: 1px solid var(--line); background: var(--bg); color: var(--fg);
}
.ai-row {
  display: flex; align-items: center; gap: 16px; padding: 14px 20px 16px; border-top: 1px solid var(--line);
}
.ai-row > div { flex: 1; }
.setting__label { font-size: 13.5px; font-weight: 600; }
.setting__help { margin: 4px 0 0; font-size: 12.5px; line-height: 1.5; color: var(--muted); }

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
.pager__pages { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
.pager__pages .btn { min-width: 32px; }
.pager__size { display: inline-flex; align-items: center; gap: 6px; }
.pager__size select { padding: 3px 6px; border-radius: 6px; border: 1px solid var(--line); background: var(--bg); color: var(--fg); }
.req-tools { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }

@media (max-width: 1100px) {
  .split { grid-template-columns: 1fr; }
  .phone { position: static; }
}
@media (max-width: 760px) {
  .reports-grid { grid-template-columns: 1fr; }
  .stats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .stat:nth-child(3) { border-left: 0; }
}
</style>
