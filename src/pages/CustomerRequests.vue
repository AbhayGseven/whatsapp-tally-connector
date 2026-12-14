<script setup>
import { computed, ref, toRef, watch } from 'vue';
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

function toggleCompany() {
  const on = !config.value.settings.enabled;
  if (!on && !window.confirm(`Turn Customer Requests with AI OFF for ${config.value.companyName}? Customers' requests will not be answered until it is on again.`)) return;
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
  if (members === 'all' && !window.confirm(`Let ANY member of "${l.groupName || l.groupId}" get ${l.ledger}'s ledger statement and bills? (Numbers of other customers still get nothing.)`)) {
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
  if (!window.confirm(`Unlink "${l.groupName || l.groupId}" from ${l.ledger}? The group will not be answered any more.`)) return;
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
</script>

<template>
  <header class="page-header">
    <div>
      <h1>Customer Requests with AI</h1>
      <p class="muted sub">A customer writes on WhatsApp → gets a menu (1 Ledger statement, 2 Sales invoice) → the report from Tally comes back as text and PDF in the same chat.</p>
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
            <span class="stat__hint">{{ config.settings.useAi ? 'own words understood' : 'menu only' }}</span>
          </div>
        </div>
        <p v-if="settingsMsg" class="alert msg" :class="`alert--${settingsMsg.tone}`">
          {{ settingsMsg.text }}
          <button type="button" class="msg__close" aria-label="Close" @click="settingsMsg = null">×</button>
        </p>
        <p v-if="!config.settings.enabled" class="note">OFF: no customer message is read for this company.</p>
      </section>

      <!-- ============================== MENU + PREVIEW ============================== -->
      <div class="split">
        <section class="card company" :class="{ off: !config.settings.enabled }">
          <header class="bar">
            <div class="bar__title">
              <h2>Options on the customer's menu</h2>
              <span class="muted small">
                A registered customer who writes anything gets the menu. They reply 1 or 2 (or "ledger statement", "bill"); adding months – "1 3
                months" – sends that period instead of the default.
              </span>
            </div>
          </header>
          <div class="options-grid">
            <article class="option-card" :class="{ dim: !config.settings.allowLedger }">
              <div class="option-card__head">
                <span class="option-card__num">1</span>
                <span aria-hidden="true">📒</span>
                <strong>Ledger statement</strong>
                <button type="button" class="switch switch--sm" :class="{ on: config.settings.allowLedger }" role="switch" :aria-checked="config.settings.allowLedger" aria-label="Ledger statement on the menu" :disabled="saving" @click="toggle('allowLedger')">
                  <span class="switch__knob" />
                </button>
              </div>
              <p class="option-card__text">Opening balance, every entry with debit and credit, and the closing balance – text + PDF.</p>
              <label class="months">
                Default period
                <input type="number" :min="config.monthLimits.min" :max="config.monthLimits.max" :value="config.settings.ledgerMonths" :disabled="saving" @change="setMonths('ledgerMonths', $event.target)" />
                months
              </label>
            </article>
            <article class="option-card" :class="{ dim: !config.settings.allowInvoice }">
              <div class="option-card__head">
                <span class="option-card__num">2</span>
                <span aria-hidden="true">🧾</span>
                <strong>Sales invoice (bill)</strong>
                <button type="button" class="switch switch--sm" :class="{ on: config.settings.allowInvoice }" role="switch" :aria-checked="config.settings.allowInvoice" aria-label="Sales invoice on the menu" :disabled="saving" @click="toggle('allowInvoice')">
                  <span class="switch__knob" />
                </button>
              </div>
              <p class="option-card__text">Every bill of the period with date, number and amount, and the total – text + PDF.</p>
              <label class="months">
                Default period
                <input type="number" :min="config.monthLimits.min" :max="config.monthLimits.max" :value="config.settings.invoiceMonths" :disabled="saving" @change="setMonths('invoiceMonths', $event.target)" />
                months
              </label>
            </article>
          </div>

          <div class="row-setting">
            <div>
              <div class="setting__label">Read messages with AI</div>
              <p class="setting__help">
                "mera 6 mahine ka hisaab bhejo", "march se june ke bill" – AI understands it and the report goes directly. Not understood: the
                menu. Who gets what is still decided by the rules. Uses the OpenAI key from Settings.
              </p>
            </div>
            <button type="button" class="switch switch--sm" :class="{ on: config.settings.useAi }" role="switch" :aria-checked="config.settings.useAi" aria-label="Read messages with AI" :disabled="saving" @click="toggle('useAi')">
              <span class="switch__knob" />
            </button>
          </div>
          <div class="row-setting">
            <div>
              <div class="setting__label">Enable groups</div>
              <p class="setting__help">
                {{ config.settings.groupsEnabled ? 'Groups linked below (or written in a ledger) are answered, in the group.' : 'Only personal numbers are answered.' }}
              </p>
            </div>
            <button type="button" class="switch switch--sm" :class="{ on: config.settings.groupsEnabled }" role="switch" :aria-checked="config.settings.groupsEnabled" aria-label="Enable groups" :disabled="saving" @click="toggle('groupsEnabled')">
              <span class="switch__knob" />
            </button>
          </div>
          <div class="row-setting">
            <div>
              <div class="setting__label">Auto sync from Tally</div>
              <p class="setting__help">
                How often customers' numbers and party ledgers are read again. Changed a number in Tally? Press "Sync now" below. Tally closed: it
                waits.
              </p>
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
            <span class="phone__sub">what the customer sees</span>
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
            <span class="muted small">
              A request in a linked group gets that ledger's data, in the group (every member sees it). Only members whose number is written in
              the ledger may ask (unless set to "any member"); a number of another customer never gets it.
            </span>
          </div>
          <button type="button" class="btn btn--sm" :disabled="loadingGroups" @click="loadGroups">{{ loadingGroups ? 'Loading…' : groups.length ? 'Reload groups' : 'Load groups' }}</button>
        </header>
        <p v-if="!config.settings.groupsEnabled" class="note">"Enable groups" is OFF: linked groups are not answered until it is ON.</p>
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
        <p v-else-if="!groups.length" class="empty-row muted">No group linked yet. Press "Load groups", choose the customer's group and its ledger, then Link.</p>
      </section>

      <!-- ============================== CONTACTS ============================== -->
      <section class="card">
        <header class="bar">
          <div class="bar__title">
            <h2>Customers' numbers from Tally</h2>
            <span class="muted small">
              {{ config.counts.ledgers }} ledgers · {{ config.counts.numbers }} numbers · {{ config.counts.groups }} groups · last sync
              {{ time(config.settings.lastSyncAt) }} ·
              <template v-if="config.settings.syncHours">auto sync every {{ hoursLabel(config.settings.syncHours) }}<template v-if="config.nextSyncAt">, next {{ time(Math.max(config.nextSyncAt, Date.now())) }}</template></template>
              <template v-else>auto sync off (only "Sync now")</template>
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
          {{ search ? 'No ledger matches.' : 'No numbers yet. Turn the feature ON (or press Sync now): party ledgers with a mobile / phone number in Tally appear here.' }}
        </p>
      </section>

      <!-- ============================== REQUESTS ============================== -->
      <section class="card">
        <header class="bar">
          <div class="bar__title">
            <h2>Requests</h2>
            <span class="muted small">What customers asked for, and what was sent.</span>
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
        <p v-else class="empty-row muted">Nothing yet. Requests appear here as soon as a customer asks.</p>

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
  margin: 12px 20px 0;
  font-size: 12.5px;
  color: var(--warn);
  background: var(--warn-bg);
  padding: 8px 12px;
  border-radius: 8px;
}
.msg {
  margin: 12px 20px 0;
  display: flex;
  gap: 10px;
}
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
.pager__pages { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
.pager__pages .btn { min-width: 32px; }
.pager__size { display: inline-flex; align-items: center; gap: 6px; }
.pager__size select { padding: 3px 6px; border-radius: 6px; border: 1px solid var(--line); background: var(--bg); color: var(--fg); }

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
.split { display: grid; grid-template-columns: minmax(0, 1fr) 340px; gap: 16px; align-items: start; margin-bottom: 18px; }
.split > .card { margin-bottom: 0; }
.options-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; padding: 16px 20px; }
.option-card {
  border: 1px solid var(--line); border-radius: 10px; padding: 12px 14px;
  display: flex; flex-direction: column; gap: 8px; background: var(--surface); transition: opacity 0.15s;
}
.option-card.dim { opacity: 0.55; }
.option-card__head { display: flex; align-items: center; gap: 8px; font-size: 14px; }
.option-card__head strong { flex: 1; }
.option-card__num {
  width: 22px; height: 22px; border-radius: 50%; background: var(--accent); color: #fff;
  font-size: 12px; font-weight: 700; display: inline-flex; align-items: center; justify-content: center;
}
.option-card__text { margin: 0; font-size: 12.5px; line-height: 1.45; color: var(--muted); flex: 1; }
.row-setting { display: flex; align-items: center; gap: 16px; padding: 12px 20px; border-top: 1px solid var(--line); }
.row-setting > div { flex: 1; min-width: 0; }
.row-setting .sync-pick { min-width: 200px; }
.company.off .option-card, .company.off .row-setting { opacity: 0.75; }
.rules { border-top: 1px solid var(--line); padding: 10px 20px 12px; font-size: 12.5px; color: var(--muted); }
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
  .options-grid { grid-template-columns: 1fr; }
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
</style>
