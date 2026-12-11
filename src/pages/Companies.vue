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
    <p class="lead">Configure Tally first.</p>
    <router-link to="/tally" class="btn btn--primary">Go to Configure Tally</router-link>
  </section>

  <template v-else>
    <p v-if="message" class="alert" :class="`alert--${message.tone}`">{{ message.text }}</p>

    <div class="columns">
      <!-- Open in Tally -->
      <section class="card">
        <div class="card__head">
          <h2>Open in Tally</h2>
          <button type="button" class="btn" :disabled="!!store.busy" @click="refresh">
            {{ store.busy === 'list' ? 'Loading…' : 'Refresh' }}
          </button>
        </div>
        <p class="muted hint">Companies currently open in Tally at <span class="mono">{{ status.tally.url }}</span>.</p>
        <p v-if="syncedLabel" class="sync" :class="{ 'sync--stale': store.fromSaved && store.busy !== 'list' }">
          <template v-if="store.fromSaved && store.busy !== 'list'">
            Tally could not be reached. Showing the list saved at the last sync ({{ syncedLabel }}).
          </template>
          <template v-else>Last synced {{ syncedLabel }}</template>        </p>

        <p v-if="store.busy === 'list' && !store.loadedOpen" class="muted">Asking Tally…</p>
        <p v-else-if="store.loadedOpen && store.openCompanies.length === 0" class="muted">
          No company is open in Tally. Open one in Tally, then click Refresh.
        </p>
        <p v-else-if="store.loadedOpen && notAdded.length === 0" class="muted">
          All open companies are connected. Open another company in Tally, then click Refresh.
        </p>
        <ul v-else class="list">
          <li v-for="company in notAdded" :key="store.companyKey(company)">
            <div class="info">
              <div class="name">{{ company.name }}</div>
              <div class="meta">
                <span v-if="company.companyNumber">No. {{ company.companyNumber }}</span>
              </div>
            </div>
            <button
              type="button"
              class="btn btn--primary"
              :disabled="!!store.busy"
              @click="add(company)"
            >
              {{ store.busy === `add:${store.companyKey(company)}` ? 'Adding…' : 'Add' }}
            </button>
          </li>
        </ul>
      </section>

      <!-- Added / connected -->
      <section class="card">
        <div class="card__head">
          <h2>Connected companies</h2>
          <span class="muted">{{ connected.length }}</span>
        </div>
        <p class="muted hint">Each connected company can link one or more WhatsApp numbers.</p>

        <p v-if="connected.length === 0" class="muted">No company connected yet. Add one from the list on the left.</p>
        <ul v-else class="list">
          <li v-for="company in connected" :key="company.id">
            <div class="info">
              <div class="name">{{ company.name }}</div>
              <div class="meta">
                <span class="ok">● Connected</span>
                <span v-if="company.open === true" class="ok">Open in Tally</span>
                <span v-else-if="company.open === false" class="warn">Not open in Tally</span>
              </div>
              <div class="meta">
                <span v-if="numbersFor(company.id).length === 0" class="warn">No WhatsApp number linked</span>
                <span v-else :class="linkedCount(company.id) === numbersFor(company.id).length ? 'ok' : 'warn'">
                  WhatsApp: {{ linkedCount(company.id) }} of {{ numbersFor(company.id).length }} connected
                </span>
              </div>
            </div>
            <template v-if="confirmRemove === company.id">
              <div class="confirm-box" role="alertdialog" :aria-label="`Remove ${company.name}?`">
                <strong>Remove {{ company.name }}?</strong>
                <ul class="confirm-points">
                  <li v-if="numbersFor(company.id).length">Its WhatsApp number(s) will be logged out (also from Linked devices on the phone).</li>
                  <li>Voucher Approval and Outstanding Reminders will stop for this company.</li>
                  <li>Their configuration (rules, settings, logs) is kept and comes back, turned off, if you connect the same company again.</li>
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
              <button type="button" class="btn btn--primary" @click="connectWhatsApp(company)">
                {{ numbersFor(company.id).length ? '+ Add WhatsApp' : 'Connect WhatsApp' }}
              </button>
              <button type="button" class="btn btn--danger-outline" @click="confirmRemove = company.id">Remove</button>
            </div>
          </li>
        </ul>

        <router-link v-if="connected.length" to="/whatsapp" class="btn next">Next: Connect WhatsApp →</router-link>
      </section>
    </div>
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
.columns {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(320px, 1fr));
  gap: 18px;
  align-items: start;
}
.columns .card {
  margin: 0;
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
  gap: 8px;
  flex-wrap: wrap;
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
