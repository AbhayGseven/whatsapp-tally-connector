<script setup>
import { confirmBox } from '../utils/confirmBox.js';
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import { useRoute } from 'vue-router';
import { useStatusStore } from '../stores/status.js';
import StatusBadge from '../components/StatusBadge.vue';

const status = useStatusStore();
const route = useRoute();
// Company chosen with "Connect WhatsApp" on the Connect Company page.
const focusId = ref(typeof route.query.company === 'string' ? route.query.company : null);
const busy = ref(null); // account id / 'add:<companyId>' while a request runs
const message = ref(null);

// Ticks once a second so "retrying in Ns" stays current.
const now = ref(Date.now());
let ticker = null;
onMounted(() => {
  ticker = setInterval(() => (now.value = Date.now()), 1000);
});
onBeforeUnmount(() => clearInterval(ticker));

const companies = computed(() => status.companies);
const accounts = computed(() => status.whatsapp.accounts);
const numbersFor = (companyId) => accounts.value.filter((a) => a.companyId === companyId);
const sessions = computed(() => ({
  total: accounts.value.length,
  connected: accounts.value.filter((a) => a.status === 'connected').length,
}));
const qrOpen = computed(() => accounts.value.some((a) => stateOf(a) === 'qr'));

// What a number row offers:
//   'qr'      linking a phone: QR code shown, or
//             a fresh QR code being fetched       -> Cancel
//   'linked'  connected, or reconnecting itself   -> Log out
//   'relink'  no session (logged out on the
//             phone, QR expired, rejected)        -> Link again / Remove
function stateOf(a) {
  if (a.status === 'qr') return 'qr';
  if (a.status === 'connected' || a.hasSession) return 'linked';
  if (a.status === 'connecting' && a.qrRefreshUntil) return 'qr';
  if (a.status === 'connecting') return 'connecting';
  return 'relink';
}
const clock = (ms) => new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
const retryIn = (a) => (a.nextRetryAt ? Math.max(0, Math.ceil((a.nextRetryAt - now.value) / 1000)) : null);

async function run(key, action) {
  busy.value = key;
  message.value = null;
  try {
    await action();
  } catch (error) {
    message.value = error.message;
  } finally {
    busy.value = null;
  }
}

const addNumber = (company) => run(`add:${company.id}`, () => window.connector.whatsapp.addAccount(company.id, ''));
const linkAgain = (a) => run(a.id, () => window.connector.whatsapp.connect(a.id));
// Cancel / Remove: nothing linked, so the attempt is dropped.
const drop = (a) => run(a.id, () => window.connector.whatsapp.removeAccount(a.id));
// Arriving from "Connect WhatsApp": bring that company into view and, when it
// has no number yet, start the QR code straight away.
onMounted(async () => {
  const company = focusId.value && companies.value.find((c) => c.id === focusId.value);
  if (!company) return;
  await nextTick();
  document.getElementById(`company-${company.id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  if (numbersFor(company.id).length === 0 && !qrOpen.value) addNumber(company);
});

const logout = async (a, company) => {
  const ok = await confirmBox(
    `Log out ${a.phoneNumber || a.label} from ${company.name}?\n\nIt is also removed from Linked devices on that phone.`,
  );
  if (ok) run(a.id, () => window.connector.whatsapp.removeAccount(a.id));
};
</script>

<template>
  <header class="page-header">
    <h1>Connect WhatsApp</h1>
    <span class="muted">{{ sessions.connected }} of {{ sessions.total }} session(s) connected</span>
    <router-link v-if="sessions.connected" to="/settings" class="btn btn--primary next">Next: Settings →</router-link>
  </header>

  <section v-if="companies.length === 0" class="card empty">
    <p class="lead">Connect a Tally company first.</p>
    <router-link to="/companies" class="btn btn--primary">Go to Connect Company</router-link>
  </section>

  <template v-else>
    <p v-if="message" class="alert alert--bad">{{ message }}</p>

    <section
      v-for="company in companies"
      :id="`company-${company.id}`"
      :key="company.id"
      class="card"
      :class="{ 'card--focus': company.id === focusId }"
    >
      <div class="card__head">
        <div>
          <h2>{{ company.name }}</h2>
          <span class="muted small">{{ numbersFor(company.id).length }} WhatsApp number(s) · one number per company</span>
        </div>
        <!-- One WhatsApp number per company: the button is only there while none is linked. -->
        <button
          v-if="numbersFor(company.id).length === 0"
          type="button"
          class="btn btn--primary"
          :disabled="!!busy || qrOpen"
          :title="qrOpen ? 'Finish or cancel the open QR code first' : ''"
          @click="addNumber(company)"
        >
          {{ busy === `add:${company.id}` ? 'Starting…' : '+ Add WhatsApp number' }}
        </button>
      </div>

      <p v-if="numbersFor(company.id).length > 1" class="alert alert--warn">
        Only one WhatsApp number per company. Keep the number this company sends from and log out the others.
      </p>
      <p v-if="numbersFor(company.id).length === 0" class="muted none">
        No WhatsApp number linked. Click <strong>Add WhatsApp number</strong> and scan the QR code with the phone.
      </p>

      <ul v-else class="numbers">
        <li v-for="a in numbersFor(company.id)" :key="a.id">
          <div class="row">
            <div class="info">
              <div class="name">{{ a.phoneNumber || a.label }}</div>
              <div class="meta">
                <span v-if="a.phoneNumber">{{ a.label }}</span>
                <span v-if="stateOf(a) === 'linked' && a.status !== 'connected'">
                  Reconnecting…<template v-if="retryIn(a)"> retrying in {{ retryIn(a) }} s</template>
                </span>
              </div>
            </div>
            <StatusBadge :status="a.status" />

            <template v-if="stateOf(a) === 'qr'">
              <button type="button" class="btn" :disabled="busy === a.id" @click="drop(a)">Cancel</button>
            </template>
            <template v-else-if="stateOf(a) === 'linked'">
              <button type="button" class="btn btn--danger-outline" :disabled="busy === a.id" @click="logout(a, company)">
                {{ busy === a.id ? 'Logging out…' : 'Log out' }}
              </button>
            </template>
            <template v-else-if="stateOf(a) === 'relink'">
              <button type="button" class="btn" :disabled="!!busy || qrOpen" @click="linkAgain(a)">Link again</button>
              <button type="button" class="btn btn--ghost" :disabled="busy === a.id" @click="drop(a)">Remove</button>
            </template>
          </div>

          <div v-if="stateOf(a) === 'qr'" class="qr">
            <img v-if="a.status === 'qr' && a.qrDataUrl" :src="a.qrDataUrl" alt="WhatsApp QR code" width="240" height="240" />
            <div v-else class="qr-wait" role="status">Getting a new QR code…</div>
            <div>
              <ol>
                <li>Open <strong>WhatsApp</strong> on the phone for <strong>{{ company.name }}</strong>.</li>
                <li>Tap <strong>Menu ⋮</strong> or <strong>Settings</strong>, then <strong>Linked devices</strong>.</li>
                <li>Tap <strong>Link a device</strong> and point the phone at this code.</li>
              </ol>
              <p v-if="a.qrRefreshUntil" class="qr-note">
                The QR code changes by itself every few seconds — just scan the one on screen. It keeps renewing until
                {{ clock(a.qrRefreshUntil) }}.
              </p>
            </div>
          </div>

          <p v-if="a.lastError && a.status !== 'connected' && a.status !== 'qr'" class="problem">{{ a.lastError }}</p>
        </li>
      </ul>
    </section>
  </template>
</template>

<style scoped>
.qr-wait {
  width: 240px;
  height: 240px;
  display: grid;
  place-items: center;
  border: 1px dashed var(--line);
  border-radius: 8px;
  color: var(--muted);
  font-size: 13px;
}
.qr-note {
  font-size: 12.5px;
  color: var(--muted);
  margin: 6px 0 0;
}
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
.next {
  margin-left: auto;
  text-decoration: none;
}
.card--focus {
  outline: 2px solid var(--accent, var(--ok));
  outline-offset: -2px;
}
.card__head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 8px;
}
.card__head h2 {
  margin: 0;
}
.small {
  font-size: 12.5px;
}
.none {
  margin: 8px 0 0;
  font-size: 13.5px;
}
.numbers {
  list-style: none;
  margin: 0;
  padding: 0;
}
.numbers > li {
  padding: 12px 0;
  border-bottom: 1px solid var(--line);
}
.numbers > li:last-child {
  border-bottom: none;
}
.row {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.info {
  flex: 1 1 180px;
  min-width: 0;
}
.name {
  font-weight: 600;
  font-family: var(--font-mono);
}
.meta {
  display: flex;
  gap: 12px;
  flex-wrap: wrap;
  font-size: 12.5px;
  color: var(--muted);
  margin-top: 2px;
}
.qr {
  display: flex;
  gap: 24px;
  align-items: center;
  padding: 14px 0 4px;
  flex-wrap: wrap;
}
.qr img {
  border-radius: 8px;
  background: #fff;
  padding: 8px;
  border: 1px solid var(--line);
}
.qr ol {
  margin: 0;
  padding-left: 20px;
  line-height: 2;
  font-size: 13.5px;
}
.problem {
  color: var(--bad);
  font-size: 12.5px;
  margin: 6px 0 0;
}
.btn--danger-outline {
  background: transparent;
  border-color: var(--bad);
  color: var(--bad);
}
.btn--ghost {
  background: transparent;
  color: var(--muted);
}
</style>
