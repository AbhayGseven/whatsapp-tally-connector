<script setup>
import { computed, reactive, ref, toRef, watch } from 'vue';
import { useStatusStore } from '../stores/status.js';
import { useSelectionStore } from '../stores/selection.js';

const api = () => window.connector.vai;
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

async function loadConfig() {
  if (!companyId.value) return;
  try {
    applyConfig(await api().getConfig(companyId.value));
    loadMsg.value = null;
  } catch (error) {
    loadMsg.value = { tone: 'bad', text: error.message };
  }
}

// ---------------------------------------------------------------- company ON / OFF

const settingsMsg = ref(null);

function applyConfig(c) {
  config.value = c;
}

async function toggleCompany() {
  const on = !config.value.settings.enabled;
  if (!on && !window.confirm(`Turn Voucher with AI OFF for ${config.value.companyName}? Messages from its senders will not be read until it is on again.`)) return;
  settingsMsg.value = null;
  try {
    applyConfig(await api().saveSettings(companyId.value, { enabled: on }));
    settingsMsg.value = { tone: 'ok', text: on ? 'Voucher with AI is ON for this company.' : 'Voucher with AI is OFF for this company.' };
  } catch (error) {
    settingsMsg.value = { tone: 'bad', text: error.message };
  }
}

// ---------------------------------------------------------------- senders

const voucherTypes = ref([]);
const typesMsg = ref(null);
async function loadVoucherTypes() {
  typesMsg.value = null;
  try {
    voucherTypes.value = await api().voucherTypes(companyId.value);
  } catch (error) {
    voucherTypes.value = [];
    typesMsg.value = error.message;
  }
}

const editing = ref(null); // the sender form (null = closed)
const senderMsg = ref(null);
const savingSender = ref(false);
const groups = ref([]);
const groupsMsg = ref(null);
const loadingGroups = ref(false);

function openSender(row = null) {
  senderMsg.value = null;
  groups.value = [];
  groupsMsg.value = null;
  const own = config.value?.companyAccountId ?? '';
  editing.value = row
    ? { ...row, accountId: own, prompt: row.prompt ?? defaultPromptOf(row.voucherBase) }
    : {
        id: null,
        kind: 'number',
        target: '',
        name: '',
        accountId: own,
        enabled: true,
        voucherType: '',
        voucherBase: '',
        prompt: '',
        history: config.value?.defaultHistory ?? 4,
        confirm: true,
        createAs: 'optional',
      };
  if (!voucherTypes.value.length) loadVoucherTypes();
  if (editing.value.kind === 'group') loadGroups();
}

async function loadGroups() {
  if (!editing.value?.accountId) return;
  loadingGroups.value = true;
  groupsMsg.value = null;
  try {
    groups.value = await api().groups(companyId.value, editing.value.accountId);
  } catch (error) {
    groups.value = [];
    groupsMsg.value = error.message;
  } finally {
    loadingGroups.value = false;
  }
}

// The prompt box starts with the default prompt of the voucher type. Edited = custom;
// left as it is = the default (also when the voucher type changes).
const defaultPromptOf = (base) => config.value?.defaultPrompts?.[base] ?? '';
const promptIsDefault = computed(() => !!editing.value && editing.value.prompt.trim() === defaultPromptOf(editing.value.voucherBase).trim());
function resetPrompt() {
  if (editing.value) editing.value.prompt = defaultPromptOf(editing.value.voucherBase);
}
// "All voucher types" (value "*"): the AI finds out (or asks) which voucher each message is for.
const ALL_TYPES = '*';
const typeLabel = (name) => (name === ALL_TYPES ? 'All voucher types' : name);
function setBase(base) {
  const e = editing.value;
  if (!e || e.voucherBase === base) return;
  if (base === ALL_TYPES) e.voucherType = ALL_TYPES;
  const wasDefault = !e.prompt.trim() || e.prompt.trim() === defaultPromptOf(e.voucherBase).trim();
  e.voucherBase = base;
  if (wasDefault) e.prompt = defaultPromptOf(base);
}
watch(
  () => editing.value?.voucherType,
  (name) => {
    if (name === ALL_TYPES) return setBase(ALL_TYPES);
    const t = voucherTypes.value.find((x) => x.name === name);
    if (t?.base) setBase(t.base);
  },
);
watch(voucherTypes, (list) => {
  const t = list.find((x) => x.name === editing.value?.voucherType);
  if (t?.base) setBase(t.base);
});
const supportedTypes = computed(() => voucherTypes.value.filter((t) => t.supported));
// Memorandum vouchers have no Optional state in Tally (the server says which types can be Optional).
const canBeOptional = (base) => config.value?.bases?.find((b) => b.name === base)?.canBeOptional !== false;

async function saveSender() {
  const e = editing.value;
  savingSender.value = true;
  senderMsg.value = null;
  try {
    applyConfig(
      await api().saveSender(companyId.value, {
        ...e,
        name: e.kind === 'group' && !e.name ? groups.value.find((g) => g.id === e.target)?.name ?? '' : e.name,
      }),
    );
    editing.value = null;
    settingsMsg.value = { tone: 'ok', text: 'Sender saved.' };
  } catch (error) {
    senderMsg.value = { tone: 'bad', text: error.message };
  } finally {
    savingSender.value = false;
  }
}

async function toggleSender(row) {
  try {
    applyConfig(await api().saveSender(companyId.value, { ...row, prompt: row.prompt ?? '', enabled: !row.enabled }));
  } catch (error) {
    settingsMsg.value = { tone: 'bad', text: error.message };
  }
}

async function deleteSender(row) {
  if (!window.confirm(`Remove ${row.name || row.target} from Voucher with AI? Its messages will no longer be read.`)) return;
  try {
    applyConfig(await api().deleteSender(companyId.value, row.id));
    if (editing.value?.id === row.id) editing.value = null;
  } catch (error) {
    settingsMsg.value = { tone: 'bad', text: error.message };
  }
}

const accountName = (id) => config.value?.accounts.find((a) => a.id === id)?.label ?? 'Not set';
const accountMissing = (id) => !config.value?.accounts.some((a) => a.id === id);
const targetText = (row) => (row.kind === 'group' ? 'WhatsApp group' : `+${row.target}`);

// ---------------------------------------------------------------- entries

const entries = ref({ total: 0, rows: [] });
const page = ref(1);
const PAGE_SIZE = 10;
const statusFilter = ref('');
const openEntry = ref(null);
const entryMsg = ref(null);
const pages = computed(() => Math.max(1, Math.ceil(entries.value.total / PAGE_SIZE)));

async function loadEntries() {
  if (!companyId.value) return;
  try {
    entries.value = await api().listEntries(companyId.value, { page: page.value, pageSize: PAGE_SIZE, status: statusFilter.value });
    if (openEntry.value) openEntry.value = await api().getEntry(companyId.value, openEntry.value.id);
  } catch (error) {
    entryMsg.value = { tone: 'bad', text: error.message };
  }
}

async function toggleEntry(row) {
  entryMsg.value = null;
  if (openEntry.value?.id === row.id) {
    openEntry.value = null;
    return;
  }
  try {
    openEntry.value = await api().getEntry(companyId.value, row.id);
  } catch (error) {
    entryMsg.value = { tone: 'bad', text: error.message };
  }
}

async function cancelEntry(e) {
  if (!window.confirm(`Cancel ${e.code}? The sender is told that nothing was created.`)) return;
  try {
    openEntry.value = await api().cancelEntry(companyId.value, e.id);
    await loadEntries();
  } catch (error) {
    entryMsg.value = { tone: 'bad', text: error.message };
  }
}

watch([statusFilter], () => {
  page.value = 1;
  loadEntries();
});
watch(page, loadEntries);
watch(
  () => status.snapshot?.voucherAi?.version,
  () => {
    loadEntries();
    if (!editing.value) loadConfig();
  },
);
watch(
  companyId,
  (id) => {
    config.value = null;
    editing.value = null;
    voucherTypes.value = [];
    openEntry.value = null;
    settingsMsg.value = null;
    page.value = 1;
    if (!id) return;
    loadConfig();
    loadEntries();
  },
  { immediate: true },
);

// ---------------------------------------------------------------- helpers

const STATUS = {
  collecting: { label: 'Asking sender', tone: 'warn' },
  confirming: { label: 'Waiting for OK', tone: 'info' },
  queued: { label: 'Creating in Tally', tone: 'info' },
  created: { label: 'Created', tone: 'ok' },
  failed: { label: 'Failed', tone: 'bad' },
  cancelled: { label: 'Cancelled', tone: 'idle' },
};
const FILTERS = [
  { value: '', label: 'All' },
  { value: 'collecting', label: 'Asking' },
  { value: 'confirming', label: 'Waiting OK' },
  { value: 'created', label: 'Created' },
  { value: 'failed', label: 'Failed' },
  { value: 'cancelled', label: 'Cancelled' },
];
const money = (n) => `₹${Number(n ?? 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const time = (ms) => (ms ? new Date(ms).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—');
</script>

<template>
  <header class="page-header">
    <div>
      <h1>Voucher with AI</h1>
      <p class="muted sub">WhatsApp messages from your senders → AI reads them → voucher in Tally.</p>
    </div>
  </header>

  <section v-if="companies.length === 0" class="card empty">
    <p>Connect a Tally company first.</p>
    <router-link to="/companies" class="btn btn--primary">Connect Company</router-link>
  </section>

  <template v-else>
    <div class="company-pick">
      <label for="vai-company">Company</label>
      <select id="vai-company" v-model="companyId">
        <option v-for="c in companies" :key="c.id" :value="c.id">{{ c.name }}</option>
      </select>
    </div>

    <p v-if="loadMsg" class="alert" :class="`alert--${loadMsg.tone}`">{{ loadMsg.text }}</p>

    <template v-if="config">
      <!-- ============================== COMPANY ============================== -->
      <section class="card company" :class="{ off: !config.settings.enabled }">
        <header class="bar">
          <div class="bar__title">
            <h2>{{ config.companyName }}</h2>
            <span class="muted small">
              AI model <span class="mono">{{ config.ai.model ?? '—' }}</span> ·
              <template v-if="config.ai.keySaved">API key saved</template>
              <router-link v-else to="/settings" class="warn-link">No API key – add it in Settings</router-link>
            </span>
          </div>
          <button type="button" class="switch" :class="{ on: config.settings.enabled }" role="switch" :aria-checked="config.settings.enabled" @click="toggleCompany">
            <span class="switch__knob" />
            <span class="switch__text">{{ config.settings.enabled ? 'Company ON' : 'Company OFF' }}</span>
          </button>
        </header>

        <p v-if="settingsMsg" class="alert msg" :class="`alert--${settingsMsg.tone}`">
          {{ settingsMsg.text }}
          <button type="button" class="msg__close" aria-label="Close" @click="settingsMsg = null">×</button>
        </p>
        <p v-if="!config.settings.enabled" class="note">
          OFF: no message is read for this company. Each sender below also has its own ON/OFF.
        </p>
        <p class="intro">
          Everything else is set per sender: who sends, on which number, the voucher type, Optional / Regular, the prompt
          (with the checks for that voucher type) and the chat history. Before a voucher is created the party, ledgers, items,
          quantities and rates are checked against Tally.
        </p>
      </section>

      <!-- ============================== SENDERS ============================== -->
      <section class="card senders">
        <header class="bar">
          <div class="bar__title">
            <h2>Senders</h2>
            <span class="muted small">Who may send voucher details, on which number, and how the AI reads them.</span>
          </div>
          <button type="button" class="btn btn--sm btn--primary" :disabled="!config.accounts.length" @click="openSender()">+ Add sender</button>
        </header>
        <p v-if="!config.accounts.length" class="note">Connect a WhatsApp number for this company first (3. Connect WhatsApp).</p>

        <!-- form -->
        <div v-if="editing" class="sender-form">
          <h3>{{ editing.id ? 'Edit sender' : 'Add sender' }}</h3>
          <p v-if="senderMsg" class="alert" :class="`alert--${senderMsg.tone}`">{{ senderMsg.text }}</p>
          <div class="grid">
            <label class="field">
              <span class="field__label">Who will send</span>
              <div class="seg">
                <label :class="{ active: editing.kind === 'number' }"><input v-model="editing.kind" type="radio" value="number" />Number</label>
                <label :class="{ active: editing.kind === 'group' }"><input v-model="editing.kind" type="radio" value="group" @change="loadGroups" />Group</label>
              </div>
            </label>
            <label class="field">
              <span class="field__label">Received on (connected WhatsApp)</span>
              <input :value="editing.accountId ? accountName(editing.accountId) : 'No WhatsApp number'" readonly disabled />
              <span class="help">Automatic: this company's WhatsApp number.</span>
            </label>
            <label v-if="editing.kind === 'number'" class="field">
              <span class="field__label">Mobile number</span>
              <input v-model="editing.target" type="tel" placeholder="+91 98765 43210" />
            </label>
            <label v-else class="field">
              <span class="field__label">Group</span>
              <select v-model="editing.target" :disabled="loadingGroups">
                <option value="" disabled>{{ loadingGroups ? 'Loading groups…' : 'Choose a group' }}</option>
                <option v-for="g in groups" :key="g.id" :value="g.id">{{ g.name }}</option>
              </select>
              <span v-if="groupsMsg" class="help bad">{{ groupsMsg }}</span>
            </label>
            <label class="field">
              <span class="field__label">Name</span>
              <input v-model="editing.name" :placeholder="editing.kind === 'group' ? 'Group name (optional)' : 'e.g. Ramesh (sales)'" />
            </label>
            <label class="field">
              <span class="field__label">Voucher type</span>
              <select v-if="supportedTypes.length" v-model="editing.voucherType">
                <option value="" disabled>Choose a voucher type</option>
                <option :value="ALL_TYPES">All voucher types</option>
                <option v-for="t in supportedTypes" :key="t.name" :value="t.name">{{ t.name }}{{ t.name !== t.base ? ` (${t.base})` : '' }}</option>
              </select>
              <template v-else>
                <div class="two">
                  <input v-model="editing.voucherType" placeholder="Voucher type name" />
                  <select :value="editing.voucherBase" @change="setBase($event.target.value)">
                    <option value="" disabled>Kind</option>
                    <option :value="ALL_TYPES">All voucher types</option>
                    <option v-for="b in config.bases" :key="b.name" :value="b.name">{{ b.name }}</option>
                  </select>
                </div>
                <span class="help">{{ typesMsg ? `Tally list not available: ${typesMsg}` : 'Loading types from Tally…' }}</span>
              </template>
              <span v-if="editing.voucherBase === ALL_TYPES" class="help">Any voucher type: if the message does not say which voucher to make, the AI asks the sender, then makes it like for that one type.</span>
            </label>
            <label class="field">
              <span class="field__label">Create as</span>
              <template v-if="canBeOptional(editing.voucherBase)">
                <div class="seg">
                  <label :class="{ active: editing.createAs === 'optional' }"><input v-model="editing.createAs" type="radio" value="optional" />Optional</label>
                  <label :class="{ active: editing.createAs === 'regular' }"><input v-model="editing.createAs" type="radio" value="regular" />Regular</label>
                </div>
                <span class="help">Optional: not in the books until approved (Voucher Approval picks it up if a rule matches).{{ editing.voucherBase === ALL_TYPES ? ' Orders and notes are always Regular.' : '' }}</span>
              </template>
              <template v-else>
                <span class="always">Always Regular</span>
                <span class="help">Tally has no Optional for {{ editing.voucherBase }} vouchers, so Voucher Approval does not apply to them.</span>
              </template>
            </label>
            <label class="field">
              <span class="field__label">No. of chat history</span>
              <input v-model.number="editing.history" type="number" min="0" max="20" class="num" />
              <span class="help">Earlier messages sent to the AI with the new ones (default {{ config.defaultHistory }}).</span>
            </label>
          </div>

          <div class="field">
            <span class="field__label prompt-head">
              Prompt
              <span class="tag" :class="{ 'tag--edited': !promptIsDefault }">{{ promptIsDefault ? 'Default' : 'Edited' }}</span>
              <span class="spacer" />
              <button v-if="!promptIsDefault && editing.voucherBase" type="button" class="btn btn--sm btn--link" @click="resetPrompt">Reset to default</button>
            </span>
            <textarea
              v-model="editing.prompt"
              rows="10"
              class="mono prompt"
              spellcheck="false"
              :placeholder="editing.voucherBase ? '' : 'Choose the voucher type first: its default prompt (with the checks for that type) appears here.'"
            />
            <span class="help">Starts with the default prompt for the voucher type (party / ledger / item / quantity / rate checks). Edit it for this sender, or leave it as it is.</span>
          </div>

          <div class="checks">
            <label class="check"><input v-model="editing.enabled" type="checkbox" /> Enabled</label>
            <label class="check"><input v-model="editing.confirm" type="checkbox" /> Ask the sender to reply OK before creating</label>
          </div>

          <div class="foot">
            <span class="spacer" />
            <button type="button" class="btn btn--sm btn--link" @click="editing = null">Cancel</button>
            <button type="button" class="btn btn--sm btn--primary" :disabled="savingSender" @click="saveSender">
              {{ savingSender ? 'Saving…' : 'Save sender' }}
            </button>
          </div>
        </div>

        <!-- table -->
        <div v-if="config.senders.length" class="table-wrap">
          <table class="table">
            <thead>
              <tr>
                <th>Who will send</th>
                <th>Received on</th>
                <th>On</th>
                <th>Voucher type</th>
                <th>Create as</th>
                <th>Prompt</th>
                <th class="right">History</th>
                <th>Confirm</th>
                <th />
              </tr>
            </thead>
            <tbody>
              <tr v-for="s in config.senders" :key="s.id" :class="{ dim: !s.enabled }">
                <td>
                  <strong>{{ s.name || (s.kind === 'group' ? 'Group' : `+${s.target}`) }}</strong>
                  <div class="muted small">{{ targetText(s) }}</div>
                </td>
                <td :class="{ bad: accountMissing(s.accountId) }">{{ accountName(s.accountId) }}</td>
                <td>
                  <button type="button" class="switch switch--sm" :class="{ on: s.enabled }" role="switch" :aria-checked="s.enabled" @click="toggleSender(s)">
                    <span class="switch__knob" />
                  </button>
                </td>
                <td>
                  {{ typeLabel(s.voucherType) }}<span v-if="s.voucherType !== s.voucherBase" class="muted small"> ({{ s.voucherBase }})</span>
                </td>
                <td>{{ s.createAs === 'regular' || !canBeOptional(s.voucherBase) ? 'Regular' : 'Optional' }}</td>
                <td><span class="pill" :class="s.prompt ? 'pill--info' : ''">{{ s.prompt ? 'Edited' : 'Default' }}</span></td>
                <td class="right">{{ s.history }}</td>
                <td>{{ s.confirm ? 'Ask OK' : 'Direct' }}</td>
                <td class="right nowrap">
                  <button type="button" class="btn btn--sm btn--link" @click="openSender(s)">Edit</button>
                  <button type="button" class="btn btn--sm btn--link btn--danger" @click="deleteSender(s)">Remove</button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <p v-else-if="!editing" class="empty-row muted">No senders yet. Add the numbers or groups that will send voucher details.</p>
      </section>

      <!-- ============================== ENTRIES ============================== -->
      <section class="card">
        <header class="bar">
          <div class="bar__title">
            <h2>Vouchers from WhatsApp</h2>
            <span class="muted small">Every voucher the AI is working on or has created.</span>
          </div>
          <div class="chips">
            <button v-for="f in FILTERS" :key="f.value" type="button" class="chip" :class="{ active: statusFilter === f.value }" @click="statusFilter = f.value">
              {{ f.label }}
            </button>
          </div>
        </header>
        <p v-if="entryMsg" class="alert" :class="`alert--${entryMsg.tone}`">{{ entryMsg.text }}</p>

        <div v-if="entries.rows.length" class="table-wrap">
          <table class="table">
            <thead>
              <tr>
                <th>Code</th>
                <th>Time</th>
                <th>Sender</th>
                <th>Type</th>
                <th>Party</th>
                <th class="right">Total</th>
                <th>Status</th>
                <th>Tally no.</th>
              </tr>
            </thead>
            <tbody>
              <template v-for="e in entries.rows" :key="e.id">
                <tr class="clickable" :class="{ open: openEntry?.id === e.id }" @click="toggleEntry(e)">
                  <td class="mono">{{ e.code }}</td>
                  <td class="nowrap">{{ time(e.createdAt) }}</td>
                  <td>{{ e.senderName }}</td>
                  <td>{{ e.voucherType === ALL_TYPES ? 'Asking type' : e.voucherType }}</td>
                  <td>{{ e.data?.party || '—' }}</td>
                  <td class="right">{{ e.total != null ? money(e.total) : '—' }}</td>
                  <td><span class="pill" :class="`pill--${STATUS[e.status]?.tone}`">{{ STATUS[e.status]?.label ?? e.status }}</span></td>
                  <td>{{ e.voucherNumber || '—' }}</td>
                </tr>
                <tr v-if="openEntry?.id === e.id" class="detail">
                  <td colspan="8">
                    <div class="detail__grid">
                      <div>
                        <h4>Chat</h4>
                        <div class="chat">
                          <div v-for="m in openEntry.messages" :key="m.id" class="bubble" :class="m.direction">
                            <div class="bubble__text">{{ m.text }}</div>
                            <div class="bubble__time">{{ m.direction === 'out' ? 'Reply' : m.senderName || m.senderNumber || 'Sender' }} · {{ time(m.createdAt) }}</div>
                          </div>
                        </div>
                      </div>
                      <div>
                        <h4>Voucher</h4>
                        <p v-if="openEntry.error" class="alert alert--bad">{{ openEntry.error }}</p>
                        <p v-if="openEntry.question" class="alert alert--warn">Asked: {{ openEntry.question }}</p>
                        <table v-if="openEntry.data?.items?.length" class="table table--inner">
                          <tbody>
                            <tr v-for="(l, n) in openEntry.data.items" :key="n">
                              <td>{{ l.name }}<span v-if="!l.known" class="bad small"> (not in Tally)</span></td>
                              <td class="right">{{ l.qty ?? '?' }} {{ l.unit }}</td>
                              <td class="right">
                                {{ l.rate != null ? money(l.rate) : '?' }}
                                <span v-if="l.rateFrom" class="muted small">({{ l.rateFrom === 'tally' ? 'Tally rate' : 'from message' }})</span>
                              </td>
                            </tr>
                          </tbody>
                        </table>
                        <table v-if="openEntry.data?.entries?.length" class="table table--inner">
                          <tbody>
                            <tr v-for="(l, n) in openEntry.data.entries" :key="n">
                              <td>{{ l.type || '?' }}</td>
                              <td>{{ l.ledger }}<span v-if="!l.known" class="bad small"> (not in Tally)</span></td>
                              <td class="right">{{ l.amount != null ? money(l.amount) : '?' }}</td>
                            </tr>
                          </tbody>
                        </table>
                        <p class="muted small">
                          Party: {{ openEntry.data?.party || '—' }}<template v-if="openEntry.data?.items"> · Ledger: {{ openEntry.data?.ledger || '—' }}</template>
                          · {{ openEntry.data?.createAs === 'regular' ? 'Regular' : 'Optional' }}
                        </p>
                        <h4>Log</h4>
                        <ul class="log">
                          <li v-for="l in openEntry.log" :key="l.id">
                            <span class="muted">{{ time(l.at) }}</span> <strong>{{ l.action }}</strong> {{ l.detail }}
                          </li>
                        </ul>
                        <button
                          v-if="['collecting', 'confirming', 'queued'].includes(openEntry.status)"
                          type="button"
                          class="btn btn--sm btn--danger-outline"
                          @click.stop="cancelEntry(openEntry)"
                        >
                          Cancel this voucher
                        </button>
                      </div>
                    </div>
                  </td>
                </tr>
              </template>
            </tbody>
          </table>
        </div>
        <p v-else class="empty-row muted">Nothing yet. Vouchers appear here as soon as a sender writes.</p>

        <div v-if="entries.total > PAGE_SIZE" class="pager">
          <button type="button" class="btn btn--sm" :disabled="page <= 1" @click="page -= 1">‹ Prev</button>
          <span class="muted small">Page {{ page }} of {{ pages }} · {{ entries.total }} vouchers</span>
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
.bad {
  color: var(--bad);
}
.nowrap {
  white-space: nowrap;
}
.right {
  text-align: right;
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
.company-pick select,
select {
  font: inherit;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--bg);
  color: var(--fg);
}

/* cards */
.card {
  padding: 0;
  overflow: hidden;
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
.company.off .setting,
.company.off .foot {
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
}
.always {
  font-size: 13px;
  font-weight: 600;
  padding: 6px 0;
}
.prompt-head {
  display: flex;
  align-items: center;
  gap: 8px;
}
.tag--edited {
  background: var(--info-bg);
  color: var(--info);
  border-color: transparent;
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

/* setting rows */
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
  display: flex;
  align-items: center;
  gap: 8px;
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
.two {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
}
.mini-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
  color: var(--muted);
}
.tag {
  font-size: 11px;
  font-weight: 600;
  padding: 1px 8px;
  border-radius: 999px;
  border: 1px solid var(--line);
  color: var(--muted);
}
.prompt {
  width: 100%;
  font-size: 12.5px;
  line-height: 1.5;
  padding: 10px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--bg);
  color: var(--fg);
  resize: vertical;
  box-sizing: border-box;
}
.prompt-preview {
  margin: 0;
  font-size: 12.5px;
  color: var(--muted);
  white-space: pre-wrap;
  max-height: 4.6em;
  overflow: hidden;
  border-left: 3px solid var(--line);
  padding-left: 10px;
}
.seg {
  display: inline-flex;
  border: 1px solid var(--line);
  border-radius: 8px;
  overflow: hidden;
  width: fit-content;
}
.seg label {
  padding: 6px 14px;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  color: var(--muted);
}
.seg label + label {
  border-left: 1px solid var(--line);
}
.seg label.active {
  background: var(--ok-bg);
  color: var(--accent);
}
.seg input {
  display: none;
}
.foot {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 12px 20px;
  border-top: 1px solid var(--line);
}
.spacer {
  flex: 1;
}
.unsaved {
  font-size: 12px;
  font-weight: 600;
  color: var(--warn);
}
.actions {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
}

/* buttons */
.btn--sm {
  padding: 6px 14px;
  font-size: 13px;
}
.btn:disabled,
.btn--primary:disabled {
  opacity: 1;
  background: var(--idle-bg);
  border-color: var(--line);
  color: var(--muted);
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
.btn--danger {
  color: var(--bad);
}
.btn--danger-outline {
  background: transparent;
  border-color: var(--bad);
  color: var(--bad);
}

/* sender form */
.sender-form {
  margin: 14px 20px;
  padding: 14px 16px;
  border: 1px solid var(--accent);
  border-radius: 10px;
  background: var(--bg);
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.sender-form h3 {
  margin: 0;
  font-size: 14px;
}
.sender-form .foot {
  padding: 0;
  border: 0;
}
.grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: 12px 18px;
}
.field {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.field__label {
  font-size: 12.5px;
  font-weight: 600;
}
.field .help {
  font-size: 11.5px;
  color: var(--muted);
}
.num {
  width: 90px;
}
.checks {
  display: flex;
  gap: 20px;
  flex-wrap: wrap;
}
.check {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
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
.table th.right {
  text-align: right;
}
.table td {
  padding: 9px 12px;
  border-bottom: 1px solid var(--line);
  vertical-align: middle;
}
.table tr.dim td {
  opacity: 0.55;
}
.table tr.clickable {
  cursor: pointer;
}
.table tr.clickable:hover td,
.table tr.open td {
  background: var(--bg);
}
.table--inner td {
  padding: 5px 8px;
}
.pill {
  display: inline-block;
  font-size: 11.5px;
  font-weight: 600;
  padding: 2px 9px;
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
.pager {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 12px;
  padding: 12px;
}

/* entry detail */
.detail td {
  background: var(--bg);
}
.detail__grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 20px;
  padding: 6px 0;
}
.detail h4 {
  margin: 0 0 8px;
  font-size: 12px;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--muted);
}
.chat {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 340px;
  overflow-y: auto;
}
.bubble {
  max-width: 85%;
  padding: 7px 10px;
  border-radius: 10px;
  background: var(--surface);
  border: 1px solid var(--line);
}
.bubble.out {
  align-self: flex-end;
  background: var(--ok-bg);
  border-color: transparent;
}
.bubble__text {
  white-space: pre-wrap;
  font-size: 13px;
}
.bubble__time {
  font-size: 11px;
  color: var(--muted);
  margin-top: 3px;
}
.log {
  list-style: none;
  padding: 0;
  margin: 0 0 10px;
  font-size: 12px;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

@media (max-width: 860px) {
  .setting,
  .detail__grid {
    grid-template-columns: 1fr;
    gap: 10px;
  }
}
</style>
