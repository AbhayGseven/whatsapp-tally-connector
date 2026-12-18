<script setup>
import { computed, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { useTallyStore } from '../stores/tally.js';
import { useStatusStore } from '../stores/status.js';
import StatusBadge from '../components/StatusBadge.vue';

const store = useTallyStore();
const status = useStatusStore();
const router = useRouter();
const message = ref(null);
const confirmRemove = ref(null); // company id awaiting confirmation

const configured = computed(() => Boolean(store.config));
const connected = computed(() => status.companies);
// Once added, a company moves to the "Connected companies" list.
const notAdded = computed(() => store.openCompanies.filter((c) => !c.connectedId));
const numbersFor = (companyId) => status.whatsapp.accounts.filter((a) => a.companyId === companyId);
const linkedCount = (companyId) => numbersFor(companyId).filter((a) => a.status === 'connected').length;
// One WhatsApp number per company: its number (or label) for the row.
const numberText = (a) => (a.phoneNumber ? `+${String(a.phoneNumber).replace(/^\+/, '')}` : a.label || 'WhatsApp');
// Companies that still need a WhatsApp number (the "Next" link only then).
const withoutNumber = computed(() => connected.value.filter((c) => numbersFor(c.id).length === 0));

const syncedLabel = computed(() =>
  store.syncedAt
    ? new Date(store.syncedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
    : null,
);

const connectWhatsApp = (company) => router.push({ path: '/whatsapp', query: { company: company.id } });

async function act(action, success) {
  message.value = null;
  try {
    await action();
    if (success) message.value = { tone: 'ok', text: success };
  } catch (error) {
    message.value = { tone: 'bad', text: error.message };
  }
}

const refresh = () => act(() => store.refreshOpen());
const add = (company) => act(() => store.addCompany(company), `${company.name} connected.`);
const remove = (company) =>
  act(async () => {
    await store.removeCompany(company);
    confirmRemove.value = null;
  }, `${company.name} removed.`);

onMounted(async () => {
  try {
    await store.loadConfig();
  } catch (error) {
    message.value = { tone: 'bad', text: error.message };
    return;
  }
  if (!store.config) return;
  // Show the list saved at the last sync first, then ask Tally for the live one.
  try {
    await store.loadSaved();
  } catch {
    /* no saved list yet */
  }
  refresh();
});
</script>

<template>
  <header class="page-header">
    <h1>Connect Company</h1>
    <StatusBadge :status="status.tally.status" />
  </header>

  <section v-if="!configured" class="card empty">
    <p class="lead">Connect to Tally first.</p>
    <router-link to="/license" class="btn btn--primary">Go to License</router-link>
  </section>

  <template v-else>
    <p v-if="message" class="alert" :class="`alert--${message.tone}`">{{ message.text }}</p>

    <!-- One list: companies open in Tally but not added yet (top), then the connected ones. -->
    <section class="card">
      <div class="card__head">
        <h2>Companies <span class="count">{{ notAdded.length + connected.length }}</span></h2>
        <button type="button" class="btn" :disabled="!!store.busy" @click="refresh">
          {{ store.busy === 'list' ? 'Loading…' : 'Refresh' }}
        </button>
      </div>
      <p v-if="syncedLabel && store.fromSaved && store.busy !== 'list'" class="sync sync--stale">
        Tally not reachable — showing the last saved list.
      </p>

      <p v-if="store.busy === 'list' && !store.loadedOpen && connected.length === 0" class="muted">Asking Tally…</p>
      <p v-else-if="store.loadedOpen && store.openCompanies.length === 0 && connected.length === 0" class="muted">
        No company open in Tally.
      </p>

      <ul v-if="notAdded.length || connected.length" class="list">
        <!-- Open in Tally, not added yet -->
        <li v-for="company in notAdded" :key="`open:${store.companyKey(company)}`" class="row row--new">
          <div class="info">
            <div class="name">{{ company.name }}</div>
            <div class="meta">
              <span class="new">○ Not added</span>
              <span class="ok">Open in Tally</span>
              <span v-if="company.companyNumber">No. {{ company.companyNumber }}</span>
            </div>
          </div>
          <div class="actions">
            <button type="button" class="btn btn--primary" :disabled="!!store.busy" @click="add(company)">
              {{ store.busy === `add:${store.companyKey(company)}` ? 'Adding…' : 'Add' }}
            </button>
          </div>
        </li>

        <!-- Added / connected -->
        <li v-for="company in connected" :key="company.id" class="row">
          <div class="info">
            <div class="name">{{ company.name }}</div>
            <div class="meta">
              <span class="ok">● Connected</span>
              <span v-if="company.open === true" class="ok">Open in Tally</span>
              <span v-else-if="company.open === false" class="warn">Not open in Tally</span>
            </div>
            <div class="meta">
              <span v-if="numbersFor(company.id).length === 0" class="warn">No WhatsApp number linked</span>
              <template v-else>
                <span v-for="a in numbersFor(company.id)" :key="a.id" :class="a.status === 'connected' ? 'ok' : 'warn'">
                  WhatsApp {{ numberText(a) }} · {{ a.status === 'connected' ? 'Connected' : 'Not connected' }}
                </span>
              </template>
            </div>
          </div>
          <template v-if="confirmRemove === company.id">
            <div class="confirm-box" role="alertdialog" :aria-label="`Remove ${company.name}?`">
              <strong>Remove {{ company.name }}?</strong>
              <ul class="confirm-points">
                <li v-if="numbersFor(company.id).length">Its WhatsApp number(s) will be logged out (also from Linked devices on the phone).</li>
                <li>All features (Voucher Approval, Outstanding Reminders, AI on WhatsApp ...) stop for this company.</li>
                <li>All its rules and settings (in every feature, and its AI key) are deleted. Connecting it again starts with an empty setup.</li>
                <li>Nothing is changed in Tally.</li>
              </ul>
              <div class="confirm-actions">
                <button type="button" class="btn btn--danger" :disabled="!!store.busy" @click="remove(company)">
                  {{ store.busy === `remove:${company.id}` ? 'Removing…' : 'Yes, remove' }}
                </button>
                <button type="button" class="btn" :disabled="!!store.busy" @click="confirmRemove = null">Cancel</button>
              </div>
            </div>
          </template>
          <div v-else class="actions">
            <!-- One number per company: "Connect" only when it has none; "Reconnect" when its
                 number is not connected; nothing when it is connected. -->
            <button v-if="numbersFor(company.id).length === 0" type="button" class="btn btn--primary" @click="connectWhatsApp(company)">
              Connect WhatsApp
            </button>
            <button v-else-if="linkedCount(company.id) === 0" type="button" class="btn btn--warn-outline" @click="connectWhatsApp(company)">
              Reconnect WhatsApp
            </button>
            <button type="button" class="btn btn--danger-outline" @click="confirmRemove = company.id">Remove</button>
          </div>
        </li>
      </ul>

      <router-link v-if="withoutNumber.length" to="/whatsapp" class="btn btn--primary next">Next: Connect WhatsApp →</router-link>
    </section>
  </template>
</template>

<style scoped>
.empty {
  text-align: center;
  padding: 36px 24px;
}
.empty .btn {
  text-decoration: none;
  display: inline-block;
}
.lead {
  font-size: 16px;
  margin: 0 0 18px;
}
.count {
  display: inline-block;
  margin-left: 6px;
  padding: 1px 8px;
  border-radius: 999px;
  background: var(--bg);
  font-size: 12px;
  font-weight: 600;
  color: var(--muted);
  vertical-align: middle;
}
.row {
  padding: 12px 4px;
}
.row--new .name {
  color: var(--text, inherit);
}
.meta .new {
  color: var(--muted);
  font-weight: 600;
}
.note {
  font-size: 12.5px;
  margin: 10px 0 0;
}
.card__head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
}
.hint {
  font-size: 12.5px;
  margin: 0 0 12px;
}
.mono {
  font-family: var(--font-mono);
}
.sync {
  font-size: 12px;
  color: var(--muted);
  margin: -6px 0 12px;
}
.sync--stale {
  color: var(--warn);
}
.file {
  font-size: 11.5px;
}
.list {
  list-style: none;
  margin: 0;
  padding: 0;
}
.list li {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 11px 0;
  border-bottom: 1px solid var(--line);
  flex-wrap: wrap;
}
.list li:last-child {
  border-bottom: none;
}
.info {
  flex: 1 1 160px;
  min-width: 0;
}
.name {
  font-weight: 600;
  overflow-wrap: anywhere;
}
.meta {
  display: flex;
  gap: 12px;
  flex-wrap: wrap;
  font-size: 12.5px;
  color: var(--muted);
  margin-top: 2px;
}
.meta .ok {
  color: var(--ok);
}
.meta .warn {
  color: var(--warn);
}
.actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.actions .btn,
.next {
  min-width: 112px;
  justify-content: center;
  text-align: center;
}
.btn--warn-outline {
  background: transparent;
  border-color: var(--warn);
  color: var(--warn);
}
.btn--warn-outline:hover {
  background: var(--warn-bg);
}
.btn--danger-outline:hover {
  background: #fff5f5;
}
.confirm-box {
  flex-basis: 100%;
  border: 1px solid var(--bad);
  border-radius: 10px;
  background: #fff5f5;
  padding: 10px 12px;
  color: var(--text, inherit);
}
.confirm-box strong {
  color: var(--bad);
}
.confirm-points {
  margin: 6px 0 10px;
  padding-left: 18px;
  font-size: 12px;
  color: var(--muted);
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
.btn--danger-outline {
  background: transparent;
  border-color: var(--bad);
  color: var(--bad);
}
.next {
  display: inline-block;
  margin-top: 14px;
  text-decoration: none;
}
</style>
