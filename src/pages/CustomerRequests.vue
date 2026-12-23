<script setup>
import { confirmBox } from '../utils/confirmBox.js';
import { computed, onBeforeUnmount, ref, toRef, watch } from 'vue';
import { useStatusStore } from '../stores/status.js';
import { useSelectionStore } from '../stores/selection.js';

const api = () => window.connector.cr;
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
  if (!on && !await confirmBox(`Turn Customer Requests with AI OFF for ${config.value.companyName}? Customers' requests will not be answered until it is on again.`)) return;
  save({ enabled: on }, on ? 'Customer Requests with AI is ON. The customers\' numbers are being read from Tally now.' : 'Customer Requests with AI is OFF for this company.');
}

const toggle = (key) => save({ [key]: !config.value.settings[key] });
// A period in months: saved when it is a whole number in range; else the old value is put back.
// WhatsApp formatting for the preview: *bold*, _italic_ (the text is escaped first).
const waHtml = (text) =>
  String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\*([^*\n]+)\*/g, '<strong>$1</strong>')
    .replace(/(^|[\s(])_([^_\n]+)_/g, '$1<em>$2</em>');
const MONTH_NAMES = { ledgerMonths: 'Ledger statement: default period', invoiceMonths: 'Sales invoice: default period' };
function setMonths(key, input) {
  const n = Number(input.value);
  if (n === config.value.settings[key]) return;
  input.value = config.value.settings[key];
  save({ [key]: n }, `${MONTH_NAMES[key]} ${n} months.`);
}
const hoursLabel = (h) => (h === 1 ? '1 hour' : `${h} hours`);
const setSyncHours = (value) => {
  const h = Number(value);
  save({ syncHours: h }, h ? `Auto sync: every ${hoursLabel(h)}.` : 'Auto sync is off: the numbers are read from Tally only with "Sync now".');
};

async function syncNow() {
  settingsMsg.value = null;
  try {
    config.value = await api().syncNow(companyId.value);
    settingsMsg.value = { tone: 'ok', text: 'Sync queued: the numbers are read from Tally (see Action Queue). This list updates when it is done.' };
  } catch (error) {
    settingsMsg.value = { tone: 'bad', text: error.message };
  }
}

// ---------------------------------------------------------------- groups linked to ledgers

const groups = ref([]);
const groupsMsg = ref(null);
const loadingGroups = ref(false);
const linkForm = ref({ groupId: '', ledger: '', members: 'ledger' });
const MEMBERS = [
  { value: 'ledger', label: "Only numbers in the ledger (recommended)" },
  { value: 'all', label: 'Any member of the group' },
];

async function setMembers(l, select) {
  const members = select.value;
  if (members === 'all' && !await confirmBox(`Let ANY member of "${l.groupName || l.groupId}" get ${l.ledger}'s ledger statement and bills? (Numbers of other customers still get nothing.)`)) {
    select.value = l.members; // puts the choice back
    return;
  }
  try {
    config.value = await api().setGroupMembers(companyId.value, l.groupId, members);
    groupsMsg.value = { tone: 'ok', text: members === 'all' ? `"${l.groupName || 'Group'}": any member may ask.` : `"${l.groupName || 'Group'}": only numbers written in ${l.ledger} may ask.` };
  } catch (error) {
    groupsMsg.value = { tone: 'bad', text: error.message };
  }
}
const linking = ref(false);

async function loadGroups() {
  loadingGroups.value = true;
  groupsMsg.value = null;
  try {
    groups.value = await api().groups(companyId.value);
    if (!groups.value.length) groupsMsg.value = { tone: 'warn', text: 'The company\'s WhatsApp number is not in any group yet. Add it to the customer\'s group first.' };
  } catch (error) {
    groupsMsg.value = { tone: 'bad', text: error.message };
  } finally {
    loadingGroups.value = false;
  }
}

async function linkGroup() {
  const g = groups.value.find((x) => x.id === linkForm.value.groupId);
  linking.value = true;
  groupsMsg.value = null;
  try {
    config.value = await api().linkGroup(companyId.value, { groupId: linkForm.value.groupId, groupName: g?.name ?? '', ledger: linkForm.value.ledger, members: linkForm.value.members });
    groupsMsg.value = { tone: 'ok', text: `"${g?.name ?? 'Group'}" is linked to ${linkForm.value.ledger}.${config.value.settings.groupsEnabled ? '' : ' Turn "Enable groups" ON above so the group is answered.'}` };
    linkForm.value = { groupId: '', ledger: '', members: 'ledger' };
    await loadGroups();
  } catch (error) {
    groupsMsg.value = { tone: 'bad', text: error.message };
  } finally {
    linking.value = false;
  }
}

// Ledger search: the synced party ledgers that contain what is typed (starting with it first).
const pickOpen = ref(false);
const pickIndex = ref(0);
const matches = computed(() => {
  const q = linkForm.value.ledger.trim().toLowerCase();
  const all = config.value?.parties ?? [];
  if (!q) return all.slice(0, 50);
  const starts = all.filter((p) => p.toLowerCase().startsWith(q));
  const contains = all.filter((p) => !p.toLowerCase().startsWith(q) && p.toLowerCase().includes(q));
  return [...starts, ...contains].slice(0, 50);
});
watch(matches, () => {
  pickIndex.value = 0;
});
function choose(p) {
  linkForm.value.ledger = p;
  pickOpen.value = false;
}
function pickMove(step) {
  pickOpen.value = true;
  const n = matches.value.length;
  if (n) pickIndex.value = (pickIndex.value + step + n) % n;
}
function pickEnter(event) {
  // Enter on an open list chooses the highlighted ledger instead of submitting.
  if (pickOpen.value && matches.value.length && matches.value[pickIndex.value] !== linkForm.value.ledger) {
    event.preventDefault();
    choose(matches.value[pickIndex.value]);
  }
}
const closePick = () => setTimeout(() => (pickOpen.value = false), 100);

async function unlink(l) {
  if (!await confirmBox(`Unlink "${l.groupName || l.groupId}" from ${l.ledger}? The group will not be answered any more.`)) return;
  try {
    config.value = await api().unlinkGroup(companyId.value, l.groupId);
    if (groups.value.length) await loadGroups();
  } catch (error) {
    groupsMsg.value = { tone: 'bad', text: error.message };
  }
}

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    groupsMsg.value = { tone: 'ok', text: `Copied: ${text}` };
  } catch {
    groupsMsg.value = { tone: 'warn', text: text };
  }
}

// ---------------------------------------------------------------- contacts

const search = ref('');
const contacts = computed(() => {
  const q = search.value.trim().toLowerCase();
  const rows = config.value?.contacts ?? [];
  if (!q) return rows;
  return rows.filter((r) => r.ledger.toLowerCase().includes(q) || [...r.numbers, ...r.groups].some((c) => c.target.includes(q.replace(/\D/g, '') || q)));
});
const CONTACT_LIMIT = 200;

// ---------------------------------------------------------------- requests

const PAGE_SIZES = [10, 20, 50, 100];
const pageSize = ref(10);
const requests = ref({ total: 0, rows: [] });
const page = ref(1);
const statusFilter = ref('');
const reqMsg = ref(null);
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
  () => status.snapshot?.customerRequests?.version,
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
    groups.value = [];
    groupsMsg.value = null;
    linkForm.value = { groupId: '', ledger: '', members: 'ledger' };
    page.value = 1;
    if (!id) return;
    loadConfig();
    loadRequests();
  },
  { immediate: true },
);

// ---------------------------------------------------------------- helpers

// 'order': requests from before the menu (sales orders are no longer sent).
const KIND = { ledger: '1 – Ledger statement', invoice: '2 – Sales invoices', order: 'Sales order' };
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
const phone = (n) => `+${n}`;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const ymdText = (v) => {
  const m = String(v ?? '').match(/^(\d{4})(\d{2})(\d{2})$/);
  return m ? `${Number(m[3])}-${MONTHS[Number(m[2]) - 1]}-${m[1]}` : 'today';
};
const asked = (r) => {
  const d = r.detail ?? {};
  const ai = d.by === 'ai' ? ' (AI)' : '';
  if (d.from) return `${ymdText(d.from)} to ${ymdText(d.to)}${ai}`;
  if (d.by === 'menu' || d.default) return (d.months === 0 ? 'this month' : `last ${d.months} months`) + (d.default ? ' (default)' : '') + ai;
  if (r.kind === 'ledger') return (d.all ? 'full' : d.months === 0 ? 'this month' : d.months ? `last ${d.months} months` : 'this financial year') + ai;
  if (d.number) return `no. ${d.number}${ai}`;
  return (d.all ? 'all' : d.months === 0 ? 'this month' : d.months ? `last ${d.months} months` : 'the last one') + ai;
};
// ---------------------------------------------------------------- activity log
// Everything Customer Requests with AI did, newest first: WhatsApp messages received and answers sent,
// AI requests, Tally requests (with the answer), and each request's result. Live while open.
const logOpen = ref(false);
const logRows = ref([]);
const logFilter = ref('all');
const logDetail = ref(null);
const logError = ref(null);
let logTimer = null;
const LOG_CLEARED_KEY = (id) => `wtc.cr.logClearedAt.${id}`;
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
  { value: 'sync', label: 'Sync' },
];
const SOURCE = { whatsapp: 'WhatsApp', ai: 'AI', tally: 'Tally', request: 'Request', sync: 'Sync' };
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
      <h1>Customer Requests with AI</h1>
      <p class="muted sub">Customers get their ledger and bills from Tally on WhatsApp – as text and PDF.</p>
    </div>
  </header>

  <section v-if="companies.length === 0" class="card empty">
    <p>Connect a Tally company first.</p>
    <router-link to="/companies" class="btn btn--primary">Connect Company</router-link>
  </section>

  <template v-else>
    <div class="company-pick">
      <label for="cr-company">Company</label>
      <select id="cr-company" v-model="companyId">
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
              Answers from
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
            <span class="stat__value">{{ config.counts.ledgers }}</span>
            <span class="stat__label">Customers (ledgers)</span>
            <span class="stat__hint">{{ config.counts.numbers }} WhatsApp numbers</span>
          </div>
          <div class="stat">
            <span class="stat__value">{{ config.links.length }}</span>
            <span class="stat__label">Groups linked</span>
            <span class="stat__hint">{{ config.settings.groupsEnabled ? 'groups answered' : 'Enable groups is off' }}</span>
          </div>
          <div class="stat" :class="{ 'stat--bad': config.settings.lastSyncError || config.counts.conflicts }">
            <span class="stat__value stat__value--sm">{{ time(config.settings.lastSyncAt) }}</span>
            <span class="stat__label">Last sync from Tally</span>
            <span class="stat__hint">
              {{ config.settings.lastSyncError ? 'last sync failed' : config.counts.conflicts ? `${config.counts.conflicts} number(s) in 2 ledgers` : config.settings.syncHours ? `auto every ${hoursLabel(config.settings.syncHours)}` : 'auto sync off' }}
            </span>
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
        <p v-if="!config.settings.enabled" class="note">OFF – no customer message is read.</p>
      </section>

      <!-- ============================== MENU + PREVIEW ============================== -->
      <div class="split">
        <section class="card company" :class="{ off: !config.settings.enabled }">
          <header class="bar">
            <div class="bar__title">
              <h2>Options on the customer's menu</h2>
              <span class="muted small">Default period and ON/OFF for each option.</span>
            </div>
          </header>
          <div class="options-grid">
            <article class="option-card" :class="{ dim: !config.settings.allowLedger }" title="Opening balance, every entry with debit and credit, and the closing balance – text + PDF.">
              <span class="option-card__num">1</span>
              <strong class="option-card__title">Ledger statement</strong>
              <label class="months">
                <input type="number" :min="config.monthLimits.min" :max="config.monthLimits.max" :value="config.settings.ledgerMonths" :disabled="saving" aria-label="Ledger statement default period in months" @change="setMonths('ledgerMonths', $event.target)" />
                <span>months</span>
              </label>
              <button type="button" class="switch switch--sm" :class="{ on: config.settings.allowLedger }" role="switch" :aria-checked="config.settings.allowLedger" aria-label="Ledger statement on the menu" :disabled="saving" @click="toggle('allowLedger')">
                <span class="switch__knob" />
              </button>
            </article>
            <article class="option-card" :class="{ dim: !config.settings.allowInvoice }" title="Every bill of the period with date, number and amount, and the total – text + PDF.">
              <span class="option-card__num">2</span>
              <strong class="option-card__title">Sales invoice (bill)</strong>
              <label class="months">
                <input type="number" :min="config.monthLimits.min" :max="config.monthLimits.max" :value="config.settings.invoiceMonths" :disabled="saving" aria-label="Sales invoice (bill) default period in months" @change="setMonths('invoiceMonths', $event.target)" />
                <span>months</span>
              </label>
              <button type="button" class="switch switch--sm" :class="{ on: config.settings.allowInvoice }" role="switch" :aria-checked="config.settings.allowInvoice" aria-label="Sales invoice on the menu" :disabled="saving" @click="toggle('allowInvoice')">
                <span class="switch__knob" />
              </button>
            </article>
          </div>

          <div class="row-setting">
            <div>
              <div class="setting__label">Read messages with AI</div>
              <p class="setting__help">Understands plain words. Not understood: the menu is sent.</p>
            </div>
            <button type="button" class="switch switch--sm" :class="{ on: config.settings.useAi }" role="switch" :aria-checked="config.settings.useAi" aria-label="Read messages with AI" :disabled="saving" @click="toggle('useAi')">
              <span class="switch__knob" />
            </button>
          </div>
          <div class="row-setting">
            <div>
              <div class="setting__label">Enable groups</div>
              <p class="setting__help">{{ config.settings.groupsEnabled ? 'Linked groups are answered, in the group.' : 'Only personal numbers are answered.' }}</p>
            </div>
            <button type="button" class="switch switch--sm" :class="{ on: config.settings.groupsEnabled }" role="switch" :aria-checked="config.settings.groupsEnabled" aria-label="Enable groups" :disabled="saving" @click="toggle('groupsEnabled')">
              <span class="switch__knob" />
            </button>
          </div>
          <div class="row-setting">
            <div>
              <div class="setting__label">Auto sync from Tally</div>
              <p class="setting__help">How often numbers and ledgers are read again from Tally.</p>
            </div>
            <select class="sync-pick" :value="config.settings.syncHours" :disabled="saving" aria-label="Auto sync" @change="setSyncHours($event.target.value)">
              <option v-for="h in config.syncOptions" :key="h" :value="h">
                {{ h ? `Every ${hoursLabel(h)}` : 'Off – only "Sync now"' }}{{ h === config.defaultSyncHours ? ' (default)' : '' }}
              </option>
            </select>
          </div>

          <details class="rules">
            <summary>Who is answered – the rules</summary>
            <ul>
              <li>Only a WhatsApp number (or group) written in a party ledger in Tally (Sundry Debtors / Creditors, mobile or phone field; several numbers per ledger are fine) – and only with that ledger's own data.</li>
              <li>A number written in more than one ledger gets nothing. Anyone else is not answered.</li>
              <li>A linked group: any message gets the menu, 1 / 2 work any time – only for the members allowed below.</li>
              <li>Optional and cancelled vouchers are never sent. At most {{ config.hourlyLimit }} requests per chat in one hour. Nothing is changed in Tally.</li>
              <li>Numbers and groups that are Voucher with AI / Master with AI senders, or in Reports with AI, stay with those features.</li>
            </ul>
          </details>
        </section>

        <aside class="card phone">
          <header class="phone__bar">
            <span>WhatsApp preview</span>
          </header>
          <div class="phone__chat">
            <div class="bubble bubble--out">hi</div>
            <div class="bubble bubble--in" v-html="waHtml(config.menuPreview)" />
            <div class="bubble bubble--out">1 3 months</div>
            <div class="bubble bubble--in bubble--file">📄 Ledger statement (PDF) + summary – last 3 months, from Tally</div>
          </div>
        </aside>
      </div>

      <!-- ============================== GROUP LINKS ============================== -->
      <section class="card card--pick">
        <header class="bar">
          <div class="bar__title">
            <h2>WhatsApp groups linked to ledgers</h2>
            <span class="muted small">A linked group gets that ledger's data, in the group.</span>
          </div>
          <button type="button" class="btn btn--sm" :disabled="loadingGroups" @click="loadGroups">{{ loadingGroups ? 'Loading…' : groups.length ? 'Reload groups' : 'Load groups' }}</button>
        </header>
        <p v-if="!config.settings.groupsEnabled" class="note">"Enable groups" is OFF – linked groups are not answered.</p>
        <p v-if="groupsMsg" class="alert msg" :class="`alert--${groupsMsg.tone}`">
          {{ groupsMsg.text }}
          <button type="button" class="msg__close" aria-label="Close" @click="groupsMsg = null">×</button>
        </p>

        <form v-if="groups.length" class="link-form" @submit.prevent="linkGroup">
          <label class="mini-field">
            <span>Group</span>
            <select v-model="linkForm.groupId" required>
              <option value="" disabled>Choose a group</option>
              <option v-for="g in groups" :key="g.id" :value="g.id" :disabled="Boolean(g.usedBy)">
                {{ g.name }}{{ g.ledger ? ` – linked: ${g.ledger}` : '' }}{{ g.usedBy ? ` – ${g.usedBy} sender` : '' }}
              </option>
            </select>
          </label>
          <div class="mini-field ledger-pick">
            <label for="cr-ledger">Ledger (customer)</label>
            <input
              id="cr-ledger"
              v-model="linkForm.ledger"
              placeholder="Type to search the synced ledgers"
              autocomplete="off"
              required
              @focus="pickOpen = true"
              @blur="closePick"
              @keydown.down.prevent="pickMove(1)"
              @keydown.up.prevent="pickMove(-1)"
              @keydown.enter="pickEnter"
              @keydown.esc="pickOpen = false"
            />
            <ul v-if="pickOpen && matches.length" class="suggest" role="listbox">
              <li
                v-for="(p, i) in matches"
                :key="p"
                role="option"
                :aria-selected="i === pickIndex"
                :class="{ active: i === pickIndex }"
                @mousedown.prevent="choose(p)"
              >
                {{ p }}
              </li>
            </ul>
            <span v-if="pickOpen && linkForm.ledger && !matches.length" class="muted small hint">No synced ledger matches "{{ linkForm.ledger }}".</span>
          </div>
          <label class="mini-field">
            <span>Who in the group may ask</span>
            <select v-model="linkForm.members">
              <option v-for="m in MEMBERS" :key="m.value" :value="m.value">{{ m.label }}</option>
            </select>
          </label>
          <button type="submit" class="btn btn--primary btn--sm" :disabled="linking || !linkForm.groupId || !linkForm.ledger">Link</button>
        </form>
        <p v-if="groups.length && !config.parties.length" class="empty-row muted">No party ledgers yet: press "Sync now" below first.</p>

        <div v-if="config.links.length" class="table-wrap">
          <table class="table">
            <thead>
              <tr>
                <th>Group</th>
                <th>Group ID</th>
                <th>Ledger</th>
                <th>Who may ask</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="l in config.links" :key="l.groupId">
                <td>{{ l.groupName || '—' }}</td>
                <td class="mono small">
                  {{ l.groupId }}
                  <button type="button" class="link-btn" title="Copy the group ID" @click="copy(l.groupId)">Copy</button>
                </td>
                <td>{{ l.ledger }}</td>
                <td>
                  <select :value="l.members" aria-label="Who in the group may ask" @change="setMembers(l, $event.target)">
                    <option v-for="m in MEMBERS" :key="m.value" :value="m.value">{{ m.label }}</option>
                  </select>
                </td>
                <td class="right"><button type="button" class="btn btn--sm" @click="unlink(l)">Unlink</button></td>
              </tr>
            </tbody>
          </table>
        </div>
        <p v-else-if="!groups.length" class="empty-row muted">No group linked yet.</p>
      </section>

      <!-- ============================== CONTACTS ============================== -->
      <section class="card">
        <header class="bar">
          <div class="bar__title">
            <h2>Customers' numbers from Tally</h2>
            <span class="muted small">
              {{ config.counts.ledgers }} ledgers · {{ config.counts.numbers }} numbers · {{ config.counts.groups }} groups<template v-if="config.settings.syncHours && config.nextSyncAt"> · next sync {{ time(Math.max(config.nextSyncAt, Date.now())) }}</template>
            </span>
          </div>
          <input v-model="search" class="search" type="search" placeholder="Search ledger or number" aria-label="Search" />
          <button type="button" class="btn btn--sm" @click="syncNow">Sync now</button>
        </header>
        <p v-if="config.settings.lastSyncError" class="alert alert--bad msg">Last sync failed: {{ config.settings.lastSyncError }}</p>
        <p v-if="config.counts.conflicts" class="alert alert--warn msg">
          {{ config.counts.conflicts }} number(s) / group(s) are written in more than one ledger (marked red): they get nothing until only one ledger has them in Tally.
        </p>

        <div v-if="contacts.length" class="table-wrap">
          <table class="table">
            <thead>
              <tr>
                <th>Ledger</th>
                <th>WhatsApp numbers</th>
                <th>Groups</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="c in contacts.slice(0, CONTACT_LIMIT)" :key="c.ledger">
                <td>{{ c.ledger }}</td>
                <td>
                  <span v-for="n in c.numbers" :key="n.target" class="pill mono" :class="n.conflict ? 'pill--bad' : ''" :title="n.conflict ? 'Also in another ledger: not answered' : ''">{{ phone(n.target) }}</span>
                  <span v-if="!c.numbers.length" class="muted">—</span>
                </td>
                <td>
                  <span
                    v-for="g in c.groups"
                    :key="g.target"
                    class="pill"
                    :class="[g.conflict ? 'pill--bad' : !config.settings.groupsEnabled ? 'pill--dim' : '', g.linked ? '' : 'mono']"
                    :title="`${g.target}${g.linked ? ' (linked in the app)' : ' (written in Tally)'}${!config.settings.groupsEnabled ? ' – Enable groups is off' : ''}`"
                    >{{ g.linked ? `👥 ${g.name || g.target}` : g.target }}</span
                  >
                  <span v-if="!c.groups.length" class="muted">—</span>
                </td>
              </tr>
            </tbody>
          </table>
          <p v-if="contacts.length > CONTACT_LIMIT" class="empty-row muted">Showing {{ CONTACT_LIMIT }} of {{ contacts.length }}: search to find others.</p>
        </div>
        <p v-else class="empty-row muted">
          {{ search ? 'No ledger matches.' : 'No numbers yet. Press Sync now.' }}
        </p>
      </section>

      <!-- ============================== REQUESTS ============================== -->
      <section class="card">
        <header class="bar">
          <div class="bar__title">
            <h2>Requests</h2>
          </div>
          <div class="chips">
            <button v-for="f in FILTERS" :key="f.value" type="button" class="chip" :class="{ active: statusFilter === f.value }" @click="statusFilter = f.value">{{ f.label }}</button>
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
                <th>Ledger</th>
                <th>Asked for</th>
                <th>Message</th>
                <th>Status</th>
                <th>Result</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="r in requests.rows" :key="r.id">
                <td class="mono">{{ r.code }}</td>
                <td class="nowrap">{{ time(r.createdAt) }}</td>
                <td class="nowrap" :title="r.senderName ? `WhatsApp name: ${r.senderName}` : ''">
                  <span class="mono">{{ r.senderNumber ? phone(r.senderNumber) : r.senderName || '—' }}</span>
                  <span v-if="r.isGroup" class="muted small"> (group)</span>
                </td>
                <td>{{ r.ledger || '—' }}</td>
                <td>{{ KIND[r.kind] ?? r.kind }} <span class="muted small">{{ asked(r) }}</span></td>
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
        <p class="muted small">Customer messages, AI, requests to Tally (with the answer), syncs and replies. Click a row for details.</p>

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
          <p v-if="!logShown.length" class="muted small">Nothing yet. Each step shows here as soon as a customer asks or the numbers are synced.</p>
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
.sub {
  margin: 2px 0 0;
  font-size: 13px;
}
.small {
  font-size: 12px;
}
.mono {
  font-family: var(--font-mono);
}
.nowrap {
  white-space: nowrap;
}
.empty {
  text-align: center;
  padding: 32px;
}
.company-pick {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 16px;
}
.company-pick label {
  font-weight: 600;
  font-size: 13px;
}
select,
.search {
  font: inherit;
  padding: 7px 10px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--bg);
  color: var(--fg);
}
.search {
  min-width: 200px;
  font-size: 13px;
}
.card {
  padding: 0;
  overflow: hidden;
}
/* The groups card: the ledger search list may open below the card's edge. */
.card--pick {
  overflow: visible;
  position: relative;
  z-index: 1;
}
.bar {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 14px 20px;
  border-bottom: 1px solid var(--line);
  flex-wrap: wrap;
}
.bar__title {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
.bar__title h2 {
  margin: 0;
  font-size: 15px;
}
.warn-link {
  color: var(--warn);
  font-weight: 600;
}
.company.off .setting {
  opacity: 0.75;
}
.note {
  margin: 14px 20px;
  font-size: 12.5px;
  line-height: 1.4;
  color: var(--warn);
  background: var(--warn-bg);
  padding: 10px 14px;
  border: 1px solid color-mix(in srgb, var(--warn) 25%, transparent);
  border-radius: 10px;
}
.msg {
  margin: 14px 20px;
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 12.5px;
  line-height: 1.4;
  padding: 10px 14px;
  border-radius: 10px;
}
.msg.alert--warn { border: 1px solid color-mix(in srgb, var(--warn) 25%, transparent); }
.msg.alert--bad { border: 1px solid color-mix(in srgb, var(--bad) 25%, transparent); }
.msg.alert--ok { border: 1px solid color-mix(in srgb, var(--ok) 25%, transparent); }
.msg + .table-wrap, .note + .table-wrap { border-top: 1px solid var(--line); }
.msg__close {
  margin-left: auto;
  border: 0;
  background: none;
  color: inherit;
  font-size: 16px;
  cursor: pointer;
}
.intro {
  margin: 0;
  padding: 12px 20px 16px;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--muted);
  border-top: 1px solid var(--line);
}

/* switch */
.switch {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  border: 1px solid var(--line);
  background: var(--idle-bg);
  border-radius: 999px;
  padding: 3px 12px 3px 3px;
  cursor: pointer;
  font: inherit;
  font-size: 12.5px;
  font-weight: 700;
  color: var(--muted);
  align-self: flex-start;
}
.switch__knob {
  width: 20px;
  height: 20px;
  border-radius: 50%;
  background: var(--surface);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.2);
  transition: transform 0.15s;
}
.switch.on {
  background: var(--accent);
  border-color: var(--accent);
  color: #fff;
}
.switch--sm {
  padding: 2px;
  width: 38px;
}
.switch--sm.on .switch__knob {
  transform: translateX(16px);
}

/* settings */
.setting {
  display: grid;
  grid-template-columns: minmax(200px, 32%) 1fr;
  gap: 24px;
  padding: 16px 20px;
}
.setting + .setting {
  border-top: 1px solid var(--line);
}
.setting__label {
  font-size: 13.5px;
  font-weight: 600;
}
.setting__help {
  margin: 4px 0 0;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--muted);
}
.setting__control {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}
.check {
  display: flex;
  align-items: baseline;
  gap: 8px;
  font-size: 13px;
}
.check + .check {
  margin-top: 10px;
}
.option {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 6px 16px;
  padding-bottom: 10px;
  margin-bottom: 10px;
  border-bottom: 1px solid var(--line);
}
.months {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  white-space: nowrap;
}
.months input {
  width: 64px;
  padding: 4px 6px;
  border-radius: 6px;
  border: 1px solid var(--line);
  background: var(--bg);
  color: var(--fg);
}
.preview {
  margin-top: 10px;
}
.wa-bubble {
  max-width: 420px;
  margin-top: 6px;
  padding: 8px 12px;
  border-radius: 8px;
  background: #dcf8c6;
  color: #111;
  font-size: 13px;
  line-height: 1.45;
  white-space: pre-wrap;
}
.preview pre {
  margin: 6px 0 0;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--bg);
  font-size: 12px;
  white-space: pre-wrap;
}
.check__help {
  display: block;
  margin-top: 2px;
}

/* tables */
.table-wrap {
  overflow-x: auto;
}
.table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}
.table th {
  text-align: left;
  font-size: 11.5px;
  text-transform: uppercase;
  letter-spacing: 0.03em;
  color: var(--muted);
  font-weight: 600;
  padding: 9px 12px;
  border-bottom: 1px solid var(--line);
  background: var(--bg);
}
.table td {
  padding: 9px 12px;
  border-bottom: 1px solid var(--line);
  vertical-align: middle;
}
.table td.text {
  max-width: 260px;
  white-space: pre-wrap;
  word-break: break-word;
}
.pill {
  display: inline-block;
  font-size: 11.5px;
  font-weight: 600;
  padding: 2px 9px;
  margin: 1px 4px 1px 0;
  border-radius: 999px;
  background: var(--idle-bg);
  color: var(--muted);
  white-space: nowrap;
}
.pill--ok {
  background: var(--ok-bg);
  color: var(--ok);
}
.pill--warn {
  background: var(--warn-bg);
  color: var(--warn);
}
.pill--bad {
  background: var(--bad-bg);
  color: var(--bad);
}
.pill--info {
  background: var(--info-bg);
  color: var(--info);
}
.pill--dim {
  opacity: 0.5;
}
.chips {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}
.chip {
  font: inherit;
  font-size: 12px;
  padding: 4px 11px;
  border-radius: 999px;
  border: 1px solid var(--line);
  background: var(--surface);
  color: var(--muted);
  cursor: pointer;
}
.chip.active {
  background: var(--accent);
  border-color: var(--accent);
  color: #fff;
}
.empty-row {
  padding: 18px 20px;
  margin: 0;
  font-size: 13px;
}
.right {
  text-align: right;
}
.link-form {
  display: flex;
  align-items: flex-end;
  gap: 12px;
  flex-wrap: wrap;
  padding: 14px 20px;
}
.mini-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12.5px;
  font-weight: 600;
  min-width: 240px;
}
.mini-field input {
  font: inherit;
  font-weight: 400;
  padding: 7px 10px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--bg);
  color: var(--fg);
}
.sync-pick {
  align-self: flex-start;
  min-width: 220px;
}
.ledger-pick {
  position: relative;
  min-width: 280px;
}
.suggest {
  position: absolute;
  top: 100%;
  left: 0;
  right: 0;
  z-index: 20;
  margin: 2px 0 0;
  padding: 4px 0;
  list-style: none;
  max-height: 240px;
  overflow-y: auto;
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: 8px;
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.12);
  font-weight: 400;
}
.suggest li {
  padding: 6px 10px;
  font-size: 13px;
  cursor: pointer;
}
.suggest li.active,
.suggest li:hover {
  background: var(--bg);
}
.hint {
  font-weight: 400;
}
.link-btn {
  border: 0;
  background: none;
  color: var(--accent);
  cursor: pointer;
  font: inherit;
  font-size: 11.5px;
  margin-left: 6px;
}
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

/* status strip */
.hero__main { display: flex; align-items: center; gap: 12px; padding: 16px 20px 12px; }
.hero__title { flex: 1; display: flex; flex-direction: column; }
.hero__title h2 { margin: 0; font-size: 16px; }
.hero .switch { align-self: center; }
.stats { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); border-top: 1px solid var(--line); }
.stat { display: flex; flex-direction: column; padding: 12px 20px; gap: 1px; min-width: 0; }
.stat + .stat { border-left: 1px solid var(--line); }
.stat__value { font-size: 22px; font-weight: 700; line-height: 1.1; }
.stat__value--sm { font-size: 15px; line-height: 1.6; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.stat__label { font-size: 12px; font-weight: 600; }
.stat__hint { font-size: 11.5px; color: var(--muted); }
.stat--bad .stat__hint { color: var(--bad); font-weight: 600; }
.hero.off .stats { opacity: 0.6; }
.hero .note, .hero .msg { margin-bottom: 14px; }

/* menu + preview */
.split { display: grid; grid-template-columns: minmax(0, 1fr) 340px; gap: 16px; align-items: stretch; margin-bottom: 18px; }
.split > .card { margin-bottom: 0; }
.split > section.card { display: flex; flex-direction: column; }
.split > .phone { align-self: start; }
.options-grid { display: flex; flex-direction: column; padding: 6px 20px; }
.option-card {
  display: flex; align-items: center; gap: 12px; padding: 12px 4px;
  border-bottom: 1px solid var(--line); transition: opacity 0.15s;
}
.option-card:last-child { border-bottom: 0; }
.option-card.dim .option-card__title, .option-card.dim .months { opacity: 0.55; }
.option-card__title { flex: 1; min-width: 0; font-size: 13.5px; }
.option-card .months { font-size: 12px; color: var(--muted); }
.option-card .months input { width: 52px; text-align: center; margin-left: 0; }
.option-card__num {
  width: 22px; height: 22px; border-radius: 50%; background: var(--accent); color: #fff;
  font-size: 12px; font-weight: 700; display: inline-flex; align-items: center; justify-content: center;
}
.row-setting { display: flex; align-items: center; gap: 16px; padding: 12px 20px; border-top: 1px solid var(--line); }
.row-setting > div { flex: 1; min-width: 0; }
.row-setting .sync-pick { min-width: 200px; }
.company.off .option-card, .company.off .row-setting { opacity: 0.75; }
.rules { margin-top: auto; border-top: 1px solid var(--line); padding: 10px 20px 12px; font-size: 12.5px; color: var(--muted); }
.rules summary { cursor: pointer; font-weight: 600; color: var(--fg); }
.rules ul { margin: 8px 0 0; padding-left: 18px; line-height: 1.55; }
.phone { position: sticky; top: 16px; }
.phone__bar {
  display: flex; align-items: baseline; justify-content: space-between; gap: 8px;
  padding: 10px 14px; background: #075e54; color: #fff; font-size: 13px; font-weight: 600;
}
.phone__sub { font-size: 11.5px; font-weight: 400; opacity: 0.85; }
.phone__chat { background: #efeae2; padding: 14px; display: flex; flex-direction: column; gap: 8px; max-height: 560px; overflow-y: auto; }
.bubble {
  max-width: 92%; padding: 7px 10px; border-radius: 8px; font-size: 12.5px; line-height: 1.45;
  white-space: pre-wrap; color: #111; box-shadow: 0 1px 1px rgba(0, 0, 0, 0.08);
}
.bubble--out { align-self: flex-end; background: #d9fdd3; }
.bubble--in { align-self: flex-start; background: #fff; }
.bubble--file { font-weight: 600; }

@media (max-width: 1100px) {
  .split { grid-template-columns: 1fr; }
  .phone { position: static; }
}
@media (max-width: 760px) {
  .stats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .stat:nth-child(3) { border-left: 0; }
  .row-setting { flex-wrap: wrap; }
}

@media (max-width: 860px) {
  .setting {
    grid-template-columns: 1fr;
    gap: 10px;
  }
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
.log-src--sync {
  background: #e6f4f1;
  color: #0b7d6e;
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
