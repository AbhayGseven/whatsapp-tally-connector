<script setup>
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue';
import { useStatusStore } from '../stores/status.js';
import { formatTimestamp } from '../utils/format.js';
import InfoRow from '../components/InfoRow.vue';
import { isLocalTallyUrl, tallyUrlFrom, tallyUrlPayload } from '../utils/tallyAddress.js';

const status = useStatusStore();
const license = computed(() => status.license);
const busy = ref(null);
const message = ref(null);
const reactivating = ref(false);
const changingTally = ref(false); // "Change" the Tally address (activated PC)
const tallyNow = ref(null); // the saved Tally address, as shown
const serial = ref('');
const detecting = ref(false);
const readError = ref(null);
let readId = 0; // only the newest read counts (the address may change while one runs)
let addressReady = false; // the saved address is loaded: changes after this are the user's
let autoTimer = null;
// One URL field; the port only for a local address (localhost / IP / computer name).
const tally = reactive({ url: 'localhost', port: '9000' });
const needsPort = computed(() => isLocalTallyUrl(tally.url));
const address = () => tallyUrlPayload(tally);

// Badge and one short line per state.
const STATES = {
  checking: { label: 'Checking…', tone: 'idle', text: 'Checking the license…' },
  dev: { label: 'Development', tone: 'info', text: 'Licensing is off in this development build.' },
  not_configured: { label: 'Not available', tone: 'bad', text: 'No license server is set up in this copy. Please contact support.' },
  machine_error: { label: 'Error', tone: 'bad', text: 'This computer could not be identified.' },
  not_activated: { label: 'Not activated', tone: 'warn', text: '' },
  invalid: { label: 'Invalid', tone: 'bad', text: 'The license on this PC is not valid. Activate again.' },
  active: { label: 'Active', tone: 'ok', text: '' },
  trial: { label: 'Free trial', tone: 'info', text: '' },
  expired: { label: 'Expired', tone: 'bad', text: 'Your subscription has expired. Contact sales to renew.' },
  suspended: { label: 'Suspended', tone: 'bad', text: 'Your license is suspended. Please contact sales.' },
  offline: { label: 'Check needed', tone: 'bad', text: 'Connect this PC to the internet: the license is checked again by itself.' },
  clock_error: { label: 'Clock wrong', tone: 'bad', text: "Correct this PC's date and time: the license is checked again by itself." },
  tally_mismatch: { label: 'Other Tally', tone: 'bad', text: 'This license is for another Tally. Connect the right Tally, or activate again.' },
};

const info = computed(() => STATES[license.value.state] ?? STATES.checking);
const activated = computed(() => Boolean(license.value.licenseKey) && !['not_activated', 'invalid'].includes(license.value.state));
const needsActivation = computed(
  () => ['not_activated', 'invalid', 'tally_mismatch'].includes(license.value.state) || reactivating.value,
);
const daysLeft = computed(() => {
  const d = license.value.daysLeft;
  if (d === null || d === undefined) return '';
  return d === 0 ? 'last day' : `${d} day${d === 1 ? '' : 's'} left`;
});

// Reads the serial from the Tally at the URL (shown only: Activate reads it again itself).
async function detectSerial() {
  if (!address().host) return null;
  const id = ++readId;
  detecting.value = true;
  readError.value = null;
  try {
    const found = await window.connector.license.detectSerial(address());
    if (id !== readId) return null;
    serial.value = found;
    return found;
  } catch (error) {
    if (id !== readId) return null;
    serial.value = '';
    readError.value = error.message;
    return null;
  } finally {
    if (id === readId) detecting.value = false;
  }
}

// A changed URL / port: read again a moment after the last key press.
watch(
  tally,
  () => {
    if (!addressReady || (!needsActivation.value && !changingTally.value)) return;
    clearTimeout(autoTimer);
    serial.value = '';
    readError.value = null;
    autoTimer = setTimeout(() => detectSerial(), 900);
  },
  { deep: true },
);

const shownAddress = (config) => {
  const f = tallyUrlFrom(config);
  return isLocalTallyUrl(f.url) ? `${f.url}:${f.port}` : f.url;
};

async function loadTallyAddress() {
  try {
    const saved = await window.connector.license.tallyAddress();
    tallyNow.value = saved ? shownAddress(saved) : null;
    if (saved) return Object.assign(tally, tallyUrlFrom(saved));
    await status.init();
    Object.assign(tally, tallyUrlFrom(status.appInfo?.defaultTally));
  } catch {
    // keep localhost:9000
  }
}

onMounted(async () => {
  await loadTallyAddress();
  addressReady = true;
  if (needsActivation.value) detectSerial();
});
onUnmounted(() => clearTimeout(autoTimer));
watch(reactivating, (open) => open && detectSerial());

async function run(kind, action, success) {
  busy.value = kind;
  message.value = null;
  try {
    const view = await action();
    message.value = success ? { tone: 'ok', text: success(view) } : null;
    return view;
  } catch (error) {
    message.value = { tone: 'bad', text: error.message };
    return null;
  } finally {
    busy.value = null;
  }
}

// A new Tally address for an activated PC: tested and saved (a wrong one is never
// stored), then the serial is read from it. Another Tally -> the license asks to activate.
async function saveTally() {
  const view = await run('tally', async () => {
    await window.connector.tally.saveConfig(address());
    const found = await detectSerial();
    return found;
  }, (found) => (found ? `Tally address saved. Tally serial ${found}.` : 'Tally address saved.'));
  if (view !== null) {
    changingTally.value = false;
    await loadTallyAddress();
  }
}

async function activate() {
  const view = await run('activate', () => window.connector.license.activateFromTally(address()), (v) =>
    v.usable ? (v.state === 'trial' ? `Free trial started: ${v.daysLeft} days.` : 'Activated.') : 'Activated, but the license is not active yet.',
  );
  if (view) reactivating.value = false;
}

</script>

<template>
  <header class="page-header">
    <h1>License</h1>
    <span class="pill" :class="`pill--${info.tone}`">{{ info.label }}</span>
  </header>

  <section class="card">
    <p v-if="info.text" class="intro" :class="{ bad: info.tone === 'bad' }">{{ info.text }}</p>
    <p v-if="license.lastError && !license.checking" class="alert alert--bad">{{ license.lastError }}</p>
    <p v-if="message" class="alert" :class="`alert--${message.tone}`">{{ message.text }}</p>
    <p v-if="license.accountsOverLimit" class="alert alert--warn">
      More WhatsApp numbers are connected than your plan allows ({{ license.maxWhatsappAccounts }}).
    </p>

    <dl v-if="activated">
      <InfoRow v-if="license.customerName" label="Customer">{{ license.customerName }}</InfoRow>
      <InfoRow label="Plan">{{ license.plan || '—' }}</InfoRow>
      <InfoRow label="Valid until">
        {{ license.expiryDate || '—' }}
        <span v-if="license.usable && daysLeft" :class="{ warn: license.warning }"> · {{ daysLeft }}</span>
      </InfoRow>
      <InfoRow label="Tally serial" mono>
        {{ license.tallySerial }}
        <span v-if="license.tallySerialSeen && license.tallySerialSeen !== license.tallySerial" class="bad">
          (connected: {{ license.tallySerialSeen }})
        </span>
      </InfoRow>
      <InfoRow label="Last checked">{{ formatTimestamp(license.lastCheckAt) }}</InfoRow>
      <InfoRow label="Tally" mono>
        {{ tallyNow || '—' }}
        <button v-if="!changingTally && !needsActivation" type="button" class="link" @click="changingTally = true">Change</button>
      </InfoRow>
    </dl>

    <form v-if="activated && changingTally && !needsActivation" class="form change" autocomplete="off" @submit.prevent="saveTally">
      <div class="row">
        <label class="field grow">
          <span>Tally URL</span>
          <input v-model="tally.url" type="text" placeholder="localhost" spellcheck="false" />
        </label>
        <label v-if="needsPort" class="field port">
          <span>Port</span>
          <input v-model="tally.port" type="text" inputmode="numeric" placeholder="9000" />
        </label>
      </div>
      <p v-if="detecting || serial || readError" class="small read" :class="readError ? 'bad' : serial ? 'ok' : 'muted'">
        <template v-if="detecting">Reading Tally…</template>
        <template v-else-if="serial">✓ Tally serial {{ serial }}</template>
        <template v-else>{{ readError }}</template>
      </p>
      <div class="actions">
        <button type="submit" class="btn btn--primary" :disabled="!!busy || !address().host">{{ busy === 'tally' ? 'Saving…' : 'Save' }}</button>
        <button type="button" class="btn" :disabled="!!busy" @click="(changingTally = false), loadTallyAddress()">Cancel</button>
      </div>
    </form>

  </section>

  <section v-if="needsActivation && !license.devMode && license.state !== 'not_configured'" class="card">
    <h2>Activate</h2>
    <form class="form" autocomplete="off" @submit.prevent="activate">
      <div class="row">
        <label class="field grow">
          <span>Tally URL</span>
          <input v-model="tally.url" type="text" placeholder="localhost" spellcheck="false" />
        </label>
        <label v-if="needsPort" class="field port">
          <span>Port</span>
          <input v-model="tally.port" type="text" inputmode="numeric" placeholder="9000" />
        </label>
      </div>
      <p class="small read" :class="readError ? 'bad' : serial ? 'ok' : 'muted'">
        <template v-if="detecting">Reading Tally…</template>
        <template v-else-if="serial">✓ Tally serial {{ serial }}</template>
        <template v-else-if="readError">{{ readError }}</template>
        <template v-else>Open Tally to read its serial.</template>
      </p>
      <div class="actions">
        <button type="submit" class="btn btn--primary" :disabled="!!busy || license.checking || detecting || !serial">
          {{ busy === 'activate' ? 'Activating…' : 'Activate' }}
        </button>
        <button v-if="!serial && !detecting" type="button" class="btn" :disabled="!!busy || !address().host" @click="detectSerial()">Retry</button>
        <button v-if="reactivating" type="button" class="btn" :disabled="!!busy" @click="reactivating = false">Cancel</button>
      </div>
    </form>
  </section>

</template>

<style scoped>
.intro { margin: 0 0 12px; font-size: 14px; }
.intro.bad { color: var(--bad, #b42318); font-weight: 600; }
.form { display: flex; flex-direction: column; gap: 10px; max-width: 520px; }
.row { display: flex; gap: 10px; align-items: flex-end; flex-wrap: wrap; }
.field { display: flex; flex-direction: column; gap: 6px; font-size: 13px; color: var(--muted); }
.field input { font: inherit; padding: 7px 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); color: var(--fg); }
.grow { flex: 1 1 300px; }
.port { width: 100px; }
.read { margin: 0; }
.change { margin-top: 14px; }
.link { background: none; border: 0; padding: 0 0 0 10px; color: var(--accent); cursor: pointer; font: inherit; font-size: 13px; text-decoration: underline; }
.actions { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 14px; }
.small { font-size: 13px; }
.muted { color: var(--muted); }
.ok { color: var(--ok, #2fb37a); }
.bad { color: var(--bad, #b42318); }
.warn { color: #8a5a00; font-weight: 600; }
.pill { display: inline-block; padding: 3px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; background: #eef1f0; color: #44514c; }
.pill--ok { background: #dff3e6; color: #176b3a; }
.pill--info { background: #e3edfb; color: #1d4f91; }
.pill--warn { background: #fdf1d7; color: #8a5a00; }
.pill--bad { background: #fbe2e0; color: #a1251b; }
</style>
