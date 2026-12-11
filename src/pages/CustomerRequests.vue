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

const PAGE_SIZE = 20;
const requests = ref({ total: 0, rows: [] });
const page = ref(1);
const statusFilter = ref('');
const reqMsg = ref(null);
const pages = computed(() => Math.max(1, Math.ceil(requests.value.total / PAGE_SIZE)));

async function loadRequests() {
  if (!companyId.value) return;
  try {
    requests.value = await api().listRequests(companyId.value, { page: page.value, pageSize: PAGE_SIZE, status: statusFilter.value });
    reqMsg.value = null;
  } catch (error) {
    reqMsg.value = { tone: 'bad', text: error.message };
  }
}

watch(statusFilter, () => {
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
      <!-- ============================== SETTINGS ============================== -->
      <section class="card company" :class="{ off: !config.settings.enabled }">
        <header class="bar">
          <div class="bar__title">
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
        </header>

        <p v-if="settingsMsg" class="alert msg" :class="`alert--${settingsMsg.tone}`">
          {{ settingsMsg.text }}
          <button type="button" class="msg__close" aria-label="Close" @click="settingsMsg = null">×</button>
        </p>
        <p v-if="!config.settings.enabled" class="note">OFF: no customer message is read for this company.</p>

        <div class="setting">
          <div>
            <div class="setting__label">Options sent to customers</div>
            <p class="setting__help">
              A registered customer who writes anything gets this menu. They reply 1 or 2 – or the option's name, for example "ledger
              statement" or "bill" – and get the report for the default period, as text and PDF. Adding months (for example "1 3 months"
              or "ledger 3 months") sends that period instead. Until an option is chosen nothing else is sent; every new message gets the
              menu again.
            </p>
          </div>
          <div class="setting__control">
            <div class="option">
              <label class="check">
                <input type="checkbox" :checked="config.settings.allowLedger" :disabled="saving" @change="toggle('allowLedger')" />
                <span><strong>1 – Ledger statement</strong>
                  <span class="check__help muted small">Opening balance, every entry, debit, credit and closing balance.</span></span>
              </label>
              <label class="months">
                Default period
                <input type="number" :min="config.monthLimits.min" :max="config.monthLimits.max" :value="config.settings.ledgerMonths" :disabled="saving" @change="setMonths('ledgerMonths', $event.target)" />
                months
              </label>
            </div>
            <div class="option">
              <label class="check">
                <input type="checkbox" :checked="config.settings.allowInvoice" :disabled="saving" @change="toggle('allowInvoice')" />
                <span><strong>2 – Sales invoice (bill)</strong>
                  <span class="check__help muted small">Every bill of the period with date, number and amount, and the total.</span></span>
              </label>
              <label class="months">
                Default period
                <input type="number" :min="config.monthLimits.min" :max="config.monthLimits.max" :value="config.settings.invoiceMonths" :disabled="saving" @change="setMonths('invoiceMonths', $event.target)" />
                months
              </label>
            </div>
            <details class="preview">
              <summary class="small">What the customer sees</summary>
              <div class="wa-bubble" v-html="waHtml(config.menuPreview)" />
            </details>
          </div>
        </div>
        <div class="setting">
          <div>
            <div class="setting__label">Read messages with AI</div>
            <p class="setting__help">
              When a customer writes in their own words – for example "mera 6 mahine ka hisaab bhejo" or "march se june ke bill" – AI
              understands it and the report is sent directly, without the menu. Not understood: the menu is sent. Who receives what is still
              decided by the rules. Uses the company's OpenAI key and model from Settings.
            </p>
          </div>
          <div class="setting__control">
            <button type="button" class="switch switch--sm" :class="{ on: config.settings.useAi }" role="switch" :aria-checked="config.settings.useAi" :disabled="saving" @click="toggle('useAi')">
              <span class="switch__knob" />
            </button>
            <span class="muted small">{{ config.settings.useAi ? 'On – only messages from numbers / groups in a ledger are sent to the AI.' : 'Off – customers always get the menu (no AI cost).' }}</span>
          </div>
        </div>
        <div class="setting">
          <div>
            <div class="setting__label">Auto sync from Tally</div>
            <p class="setting__help">
              How often the customers' numbers (and party ledgers) are read again from Tally. After adding or changing a number in Tally,
              press "Sync now" to use it at once. Linking a group on this screen needs no sync.
            </p>
          </div>
          <div class="setting__control">
            <select class="sync-pick" :value="config.settings.syncHours" :disabled="saving" aria-label="Auto sync" @change="setSyncHours($event.target.value)">
              <option v-for="h in config.syncOptions" :key="h" :value="h">
                {{ h ? `Every ${hoursLabel(h)}` : 'Off – only "Sync now"' }}{{ h === config.defaultSyncHours ? ' (default)' : '' }}
              </option>
            </select>
            <span class="muted small">
              Last sync {{ time(config.settings.lastSyncAt) }}<template v-if="config.nextSyncAt"> · next about {{ time(Math.max(config.nextSyncAt, Date.now())) }}</template>.
              It also runs when the feature is turned ON. Tally closed: it waits and runs when Tally is open.
            </span>
          </div>
        </div>
        <div class="setting">
          <div>
            <div class="setting__label">Enable groups</div>
            <p class="setting__help">Answer WhatsApp groups linked to a customer's ledger: link them below (easiest), or write the group ID in the ledger's phone field in Tally.</p>
          </div>
          <div class="setting__control">
            <button type="button" class="switch switch--sm" :class="{ on: config.settings.groupsEnabled }" role="switch" :aria-checked="config.settings.groupsEnabled" :disabled="saving" @click="toggle('groupsEnabled')">
              <span class="switch__knob" />
            </button>
            <span class="muted small">{{ config.settings.groupsEnabled ? 'Groups written in a ledger are answered (in the group).' : 'Only numbers are answered.' }}</span>
          </div>
        </div>

        <p class="intro">
          Who is answered: only a WhatsApp number (or group) written in a party ledger in Tally (Sundry Debtors / Creditors, mobile or phone
          field; several numbers per ledger are fine), and only with that ledger's own data. A number written in more than one ledger gets
          nothing. Anyone else is not answered. A linked group works the same way: any message there gets the menu and 1 / 2 work
          any time (only for the members allowed on this screen). Optional and cancelled vouchers are never sent. At most
          {{ config.hourlyLimit }} requests per chat in one hour. Nothing is changed in Tally. Numbers and groups that are Voucher with AI
          or Master with AI senders stay with those features.
        </p>
      </section>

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
                <td>
                  {{ r.senderName || (r.senderNumber ? phone(r.senderNumber) : '—') }}
                  <span v-if="r.isGroup" class="muted small">(group)</span>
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

        <div v-if="requests.total > PAGE_SIZE" class="pager">
          <button type="button" class="btn btn--sm" :disabled="page <= 1" @click="page -= 1">‹ Prev</button>
          <span class="muted small">Page {{ page }} of {{ pages }} · {{ requests.total }} requests</span>
          <button type="button" class="btn btn--sm" :disabled="page >= pages" @click="page += 1">Next ›</button>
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
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 12px;
  padding: 12px;
}

@media (max-width: 860px) {
  .setting {
    grid-template-columns: 1fr;
    gap: 10px;
  }
}
</style>
