<script setup>
import { computed, ref, toRef, watch } from 'vue';
import { useStatusStore } from '../stores/status.js';
import { useSelectionStore } from '../stores/selection.js';

const api = () => window.connector.mai;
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

async function loadConfig() {
  if (!companyId.value) return;
  try {
    config.value = await api().getConfig(companyId.value);
    loadMsg.value = null;
  } catch (error) {
    loadMsg.value = { tone: 'bad', text: error.message };
  }
}

async function toggleCompany() {
  const on = !config.value.settings.enabled;
  if (!on && !window.confirm(`Turn Master with AI OFF for ${config.value.companyName}? Messages from its senders will not be read until it is on again.`)) return;
  settingsMsg.value = null;
  try {
    config.value = await api().saveSettings(companyId.value, { enabled: on });
    settingsMsg.value = { tone: 'ok', text: on ? 'Master with AI is ON for this company.' : 'Master with AI is OFF for this company.' };
  } catch (error) {
    settingsMsg.value = { tone: 'bad', text: error.message };
  }
}

// ---------------------------------------------------------------- senders

const editing = ref(null);
const senderMsg = ref(null);
const savingSender = ref(false);
const groups = ref([]);
const groupsMsg = ref(null);
const loadingGroups = ref(false);

const defaultPrompt = computed(() => config.value?.defaultPrompt ?? '');
const promptIsDefault = computed(() => !!editing.value && editing.value.prompt.trim() === defaultPrompt.value.trim());

function openSender(row = null) {
  senderMsg.value = null;
  savedKind = null;
  groups.value = [];
  groupsMsg.value = null;
  const own = config.value?.companyAccountId ?? '';
  editing.value = row
    ? { ...row, types: [...row.types], accountId: own, prompt: row.prompt ?? defaultPrompt.value }
    : {
        id: null,
        kind: 'number',
        target: '',
        name: '',
        accountId: own,
        enabled: true,
        types: ['party'],
        canEdit: false,
        prompt: defaultPrompt.value,
        history: config.value?.defaultHistory ?? 4,
        confirm: true,
      };
  if (editing.value.kind === 'group') loadGroups();
}

// Number <-> Group: the number / group and the name belong to the old choice, so they are
// cleared (back to the saved ones when switching back to the sender's own kind).
let savedKind = null;
function switchKind(kind) {
  const e = editing.value;
  if (!e || e.kind === kind) return;
  savedKind ??= e.id ? { kind: e.kind, target: e.target, name: e.name } : null;
  e.kind = kind;
  const back = savedKind && savedKind.kind === kind;
  e.target = back ? savedKind.target : '';
  e.name = back ? savedKind.name : '';
  if (kind === 'group') loadGroups();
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

function resetPrompt() {
  if (editing.value) editing.value.prompt = defaultPrompt.value;
}

async function saveSender() {
  const e = editing.value;
  savingSender.value = true;
  senderMsg.value = null;
  try {
    config.value = await api().saveSender(
      companyId.value,
      plain({ ...e, name: e.kind === 'group' && !e.name ? groups.value.find((g) => g.id === e.target)?.name ?? '' : e.name }),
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
    config.value = await api().saveSender(companyId.value, plain({ ...row, prompt: row.prompt ?? '', enabled: !row.enabled }));
  } catch (error) {
    settingsMsg.value = { tone: 'bad', text: error.message };
  }
}

async function deleteSender(row) {
  if (!window.confirm(`Remove ${row.name || row.target} from Master with AI? Its messages will no longer be read.`)) return;
  try {
    config.value = await api().deleteSender(companyId.value, row.id);
    if (editing.value?.id === row.id) editing.value = null;
  } catch (error) {
    settingsMsg.value = { tone: 'bad', text: error.message };
  }
}

// A plain copy for the main process (a Vue reactive array cannot be sent: "An object could not be cloned").
const plain = (o) => JSON.parse(JSON.stringify(o));

const accountName = (id) => config.value?.accounts.find((a) => a.id === id)?.label ?? 'Not set';
const accountMissing = (id) => !config.value?.accounts.some((a) => a.id === id);
const targetText = (row) => (row.kind === 'group' ? 'WhatsApp group' : `+${row.target}`);
const typeLabel = (key) => config.value?.types.find((t) => t.key === key)?.label ?? key;

// ---------------------------------------------------------------- entries

const entries = ref({ total: 0, rows: [] });
const page = ref(1);
const PAGE_SIZES = [10, 20, 50, 100];
const pageSize = ref(10);
const statusFilter = ref('');
const openEntry = ref(null);
const entryMsg = ref(null);
const pages = computed(() => Math.max(1, Math.ceil(entries.value.total / pageSize.value)));
const shownFrom = computed(() => (entries.value.total ? (page.value - 1) * pageSize.value + 1 : 0));
const shownTo = computed(() => Math.min(page.value * pageSize.value, entries.value.total));
// Page buttons: the first, the last and two either side of this page ("…" for the gaps).
const pageButtons = computed(() => {
  const out = [];
  for (let p = 1; p <= pages.value; p += 1) {
    if (p === 1 || p === pages.value || Math.abs(p - page.value) <= 2) out.push(p);
    else if (out.at(-1) !== '…') out.push('…');
  }
  return out;
});

async function loadEntries() {
  if (!companyId.value) return;
  try {
    entries.value = await api().listEntries(companyId.value, { page: page.value, pageSize: pageSize.value, status: statusFilter.value });
    if (page.value > pages.value) page.value = pages.value;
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
watch(pageSize, () => {
  page.value = 1;
  loadEntries();
});
watch(page, loadEntries);
watch(
  () => status.snapshot?.masterAi?.version,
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
  exists: { label: 'Already exists', tone: 'idle' },
  failed: { label: 'Failed', tone: 'bad' },
  cancelled: { label: 'Cancelled', tone: 'idle' },
};
// A finished edit is kept as "created": shown as Updated.
const statusLabel = (e) => (e.status === 'created' && e.data?.op === 'alter' ? 'Updated' : STATUS[e.status]?.label ?? e.status);
const FILTERS = [
  { value: '', label: 'All' },
  { value: 'collecting', label: 'Asking' },
  { value: 'confirming', label: 'Waiting OK' },
  { value: 'created', label: 'Created / updated' },
  { value: 'exists', label: 'Already exists' },
  { value: 'failed', label: 'Failed' },
  { value: 'cancelled', label: 'Cancelled' },
];
const DETAIL_FIELDS = [
  ['group', 'Group'],
  ['gstin', 'GSTIN'],
  ['registrationType', 'GST type'],
  ['state', 'State'],
  ['pincode', 'PIN'],
  ['mobile', 'Mobile'],
  ['email', 'Email'],
  ['pan', 'PAN'],
  ['creditDays', 'Credit days'],
  ['unit', 'Unit'],
  ['hsn', 'HSN'],
  ['gstRate', 'GST %'],
  ['rate', 'Rate'],
];
const shown = (v) => v !== null && v !== undefined && v !== '' && !(Array.isArray(v) && !v.length);
const time = (ms) => (ms ? new Date(ms).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—');
</script>

<template>
  <header class="page-header">
    <div>
      <h1>Master with AI</h1>
      <p class="muted sub">WhatsApp messages from your senders → AI reads them → NEW ledger / stock item in Tally (never a duplicate).</p>
    </div>
  </header>

  <section v-if="companies.length === 0" class="card empty">
    <p>Connect a Tally company first.</p>
    <router-link to="/companies" class="btn btn--primary">Connect Company</router-link>
  </section>

  <template v-else>
    <div class="company-pick">
      <label for="mai-company">Company</label>
      <select id="mai-company" v-model="companyId">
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
        <p v-if="!config.settings.enabled" class="note">OFF: no message is read for this company. Each sender below also has its own ON/OFF.</p>
        <p class="intro">
          NEW masters are created from typed messages (ledgers, groups, stock items, stock groups / categories, units, godowns,
          cost categories / centres), several in one message too; photos are not read. Before creating, the name is checked against
          Tally (name, alias, masters that share names, almost-same names) and the GSTIN (valid, not in another ledger); the parent
          group / unit / category must exist in Tally, and the company's features (GST, bill-wise, inventory, cost centres) are
          followed. "Ask OK" senders get a summary to confirm first. Senders with "May edit" can also change existing masters of the
          types they may create (always after OK); nothing is ever deleted. Details not sent within 2 hours: cancelled by AI. A number or group that is
          already a Voucher with AI sender cannot be added here.
        </p>
      </section>

      <!-- ============================== SENDERS ============================== -->
      <section class="card senders">
        <header class="bar">
          <div class="bar__title">
            <h2>Senders</h2>
            <span class="muted small">Who may send master details, and what they may create.</span>
          </div>
          <button type="button" class="btn btn--sm btn--primary" :disabled="!config.accounts.length" @click="openSender()">+ Add sender</button>
        </header>
        <p v-if="!config.accounts.length" class="note">Connect a WhatsApp number for this company first (3. Connect WhatsApp).</p>

        <div v-if="editing" class="sender-form">
          <h3>{{ editing.id ? 'Edit sender' : 'Add sender' }}</h3>
          <p v-if="senderMsg" class="alert" :class="`alert--${senderMsg.tone}`">{{ senderMsg.text }}</p>
          <div class="grid">
            <label class="field">
              <span class="field__label">Who will send</span>
              <div class="seg">
                <label :class="{ active: editing.kind === 'number' }"><input :checked="editing.kind === 'number'" type="radio" value="number" @change="switchKind('number')" />Number</label>
                <label :class="{ active: editing.kind === 'group' }"><input :checked="editing.kind === 'group'" type="radio" value="group" @change="switchKind('group')" />Group</label>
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
              <input v-model="editing.name" :placeholder="editing.kind === 'group' ? 'Group name (optional)' : 'e.g. Ramesh (accounts)'" />
            </label>
            <div class="field">
              <span class="field__label">May create</span>
              <div class="checks">
                <label v-for="t in config.types" :key="t.key" class="check"><input v-model="editing.types" type="checkbox" :value="t.key" /> {{ t.label }}</label>
              </div>
              <span class="help">Party ledger = customer / supplier (Sundry Debtors / Creditors).</span>
            </div>
            <div class="field">
              <span class="field__label">May edit</span>
              <div class="checks">
                <label class="check"><input v-model="editing.canEdit" type="checkbox" /> Edit existing masters of the types above</label>
              </div>
              <span class="help">Party: name, group, GSTIN / state, address, PIN, mobile, email, PAN, credit days. Stock item: name, stock group, selling rate, HSN, GST %. Others: name, group. Always asked to reply OK. Nothing is ever deleted.</span>
            </div>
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
              <button v-if="!promptIsDefault" type="button" class="btn btn--sm btn--link" @click="resetPrompt">Reset to default</button>
            </span>
            <textarea v-model="editing.prompt" rows="10" class="mono prompt" spellcheck="false" />
            <span class="help">How the AI reads the messages. The checks against Tally (duplicates, GSTIN, group, unit) are always done by the app.</span>
          </div>

          <div class="checks">
            <label class="check"><input v-model="editing.enabled" type="checkbox" /> Enabled</label>
            <label class="check"><input v-model="editing.confirm" type="checkbox" /> Ask the sender to reply OK before creating</label>
          </div>

          <div class="foot">
            <span class="spacer" />
            <button type="button" class="btn btn--sm btn--link" @click="editing = null">Cancel</button>
            <button type="button" class="btn btn--sm btn--primary" :disabled="savingSender" @click="saveSender">{{ savingSender ? 'Saving…' : 'Save sender' }}</button>
          </div>
        </div>

        <div v-if="config.senders.length" class="table-wrap">
          <table class="table">
            <thead>
              <tr>
                <th>Who will send</th>
                <th>Received on</th>
                <th>On</th>
                <th>May create</th>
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
                <td>{{ s.types.map(typeLabel).join(', ') }}<span v-if="s.canEdit" class="muted"> · may edit</span></td>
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
        <p v-else-if="!editing" class="empty-row muted">No senders yet. Add the numbers or groups that will send master details.</p>
      </section>

      <!-- ============================== ENTRIES ============================== -->
      <section class="card">
        <header class="bar">
          <div class="bar__title">
            <h2>Masters from WhatsApp</h2>
            <span class="muted small">Every master the AI is working on, has created, or found already in Tally.</span>
          </div>
          <div class="chips">
            <button v-for="f in FILTERS" :key="f.value" type="button" class="chip" :class="{ active: statusFilter === f.value }" @click="statusFilter = f.value">{{ f.label }}</button>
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
                <th>Name</th>
                <th>Group / unit</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              <template v-for="e in entries.rows" :key="e.id">
                <tr class="clickable" :class="{ open: openEntry?.id === e.id }" @click="toggleEntry(e)">
                  <td class="mono">{{ e.code }}</td>
                  <td class="nowrap">{{ time(e.createdAt) }}</td>
                  <td>{{ e.senderName }}</td>
                  <td>{{ e.typeLabel || '—' }}</td>
                  <td>{{ e.name || '—' }}</td>
                  <td>{{ e.data?.type === 'item' ? e.data?.unit || '—' : e.data?.group || '—' }}</td>
                  <td><span class="pill" :class="`pill--${STATUS[e.status]?.tone}`">{{ statusLabel(e) }}</span></td>
                </tr>
                <tr v-if="openEntry?.id === e.id" class="detail">
                  <td colspan="7">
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
                        <h4>Master</h4>
                        <p v-if="openEntry.error" class="alert" :class="openEntry.status === 'exists' ? 'alert--warn' : 'alert--bad'">{{ openEntry.error }}</p>
                        <p v-if="openEntry.question" class="alert alert--warn">Asked: {{ openEntry.question }}</p>
                        <table class="table table--inner">
                          <tbody>
                            <tr>
                              <td class="muted">Type</td>
                              <td>{{ openEntry.typeLabel || '—' }}</td>
                            </tr>
                            <tr>
                              <td class="muted">Name</td>
                              <td>{{ openEntry.name || openEntry.data?.name || '—' }}</td>
                            </tr>
                            <template v-for="[key, title] in DETAIL_FIELDS" :key="key">
                              <tr v-if="shown(openEntry.data?.[key])">
                                <td class="muted">{{ title }}</td>
                                <td>{{ openEntry.data[key] }}</td>
                              </tr>
                            </template>
                            <tr v-if="shown(openEntry.data?.address)">
                              <td class="muted">Address</td>
                              <td>{{ openEntry.data.address.join(', ') }}</td>
                            </tr>
                            <tr v-for="(value, key) in openEntry.data?.op === 'alter' ? openEntry.data.changes : {}" :key="`change-${key}`">
                              <td class="muted">Change: {{ key }}</td>
                              <td>{{ Array.isArray(value) ? value.join(', ') : value === '' ? '(none)' : value }}</td>
                            </tr>
                          </tbody>
                        </table>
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
                          Cancel this master
                        </button>
                      </div>
                    </div>
                  </td>
                </tr>
              </template>
            </tbody>
          </table>
        </div>
        <p v-else class="empty-row muted">Nothing yet. Masters appear here as soon as a sender writes.</p>

        <div v-if="entries.total > PAGE_SIZES[0]" class="pager">
          <span class="muted small">Showing {{ shownFrom }}–{{ shownTo }} of {{ entries.total }} masters</span>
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
  display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px 16px;
  padding: 12px 20px; border-top: 1px solid var(--line);
}
.pager__pages { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
.pager__pages .btn { min-width: 32px; }
.pager__size { display: inline-flex; align-items: center; gap: 6px; }
.pager__size select { padding: 3px 6px; border-radius: 6px; border: 1px solid var(--line); background: var(--bg); color: var(--fg); }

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
