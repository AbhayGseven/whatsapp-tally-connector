<script setup>
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue';
import { useStatusStore } from '../stores/status.js';
import { formatTimestamp } from '../utils/format.js';
import InfoRow from '../components/InfoRow.vue';
import { emptyTallyAddress, tallyAddressFrom, tallyAddressPayload, tallyAddressReady } from '../utils/tallyAddress.js';

const status = useStatusStore();
const license = computed(() => status.license);
const busy = ref(null);
const message = ref(null);
const showKeyForm = ref(false);
const serial = ref('');
const detecting = ref(false);
// What reading the serial from Tally gave: { tone: 'idle' | 'ok' | 'bad', text }
const readState = ref(null);
let readId = 0; // only the newest read counts (the address may change while one runs)
let addressReady = false; // the saved address is loaded: changes after this are the user's
let autoTimer = null;
const tally = reactive(emptyTallyAddress()); // where "Read from Tally" looks: this PC / network or ngrok

// What each state means for the customer, and its badge.
const STATES = {
  checking: { label: 'Checking…', tone: 'idle', text: 'Checking the license…' },
  dev: { label: 'Development', tone: 'info', text: 'Licensing is off in this development build.' },
  not_configured: {
    label: 'Not available',
    tone: 'bad',
    text: 'This copy of the connector has no license server configured. Please contact support.',
  },
  machine_error: { label: 'Error', tone: 'bad', text: 'This computer could not be identified.' },
  not_activated: { label: 'Not activated', tone: 'warn', text: 'Connect to your Tally below to activate this PC.' },
  invalid: {
    label: 'Invalid',
    tone: 'bad',
    text: 'The license on this PC is not valid (for example it was copied from another PC). Activate it again.',
  },
  active: { label: 'Active', tone: 'ok', text: 'Your subscription is active.' },
  trial: { label: 'Trial', tone: 'info', text: 'You are using a trial license.' },
  expired: {
    label: 'Expired',
    tone: 'bad',
    text: 'Your subscription has expired, so WhatsApp and Tally are stopped. Contact sales to renew. The connector starts again by itself once renewed.',
  },
  suspended: {
    label: 'Suspended',
    tone: 'bad',
    text: 'Your license is suspended, so WhatsApp and Tally are stopped. Please contact sales.',
  },
  offline: {
    label: 'Check needed',
    tone: 'bad',
    text: 'The license could not be checked for too long. Connect this PC to the internet and press Check now.',
  },
  clock_error: {
    label: 'Clock wrong',
    tone: 'bad',
    text: "This PC's date or time looks wrong. Correct it in Windows settings, then press Check now.",
  },
  tally_mismatch: {
    label: 'Other Tally',
    tone: 'bad',
    text: 'This license belongs to another Tally serial number than the Tally connected here, so WhatsApp and Tally are stopped. Connect the right Tally, or activate again for this Tally.',
  },
};

const info = computed(() => STATES[license.value.state] ?? STATES.checking);
const activated = computed(() => Boolean(license.value.licenseKey) && !['not_activated', 'invalid'].includes(license.value.state));
const needsKey = computed(
  () => ['not_activated', 'invalid', 'tally_mismatch'].includes(license.value.state) || showKeyForm.value,
);

// Reads the serial from the Tally at the address above and shows it (it cannot be typed:
// Activate reads it from Tally again in the main process).
async function detectSerial() {
  if (!tallyAddressReady(tally)) return null;
  const id = ++readId;
  detecting.value = true;
  readState.value = { tone: 'idle', text: 'Reading the serial number from Tally…' };
  try {
    const found = await window.connector.license.detectSerial(tallyAddressPayload(tally));
    if (id !== readId) return null;
    serial.value = found;
    readState.value = { tone: 'ok', text: `✓ Serial number ${found} read from Tally.` };
    return found;
  } catch (error) {
    if (id !== readId) return null;
    serial.value = '';
    readState.value = {
      tone: 'bad',
      text: `${error.message} Fix the address above: it reads again by itself.`,
    };
    return null;
  } finally {
    if (id === readId) detecting.value = false;
  }
}

// A new address (typed, pasted, or This PC <-> ngrok): read again a moment after the last change.
watch(
  tally,
  () => {
    if (!addressReady || !needsKey.value) return;
    clearTimeout(autoTimer);
    readState.value = null;
    autoTimer = setTimeout(() => detectSerial(), 900);
  },
  { deep: true },
);

// The saved Tally address (or this build's default) - this PC / network or ngrok.
async function loadTallyAddress() {
  try {
    const saved = await window.connector.license.tallyAddress();
    if (saved) return Object.assign(tally, tallyAddressFrom(saved));
    await status.init();
    Object.assign(tally, tallyAddressFrom(status.appInfo?.defaultTally));
  } catch {
    // keep localhost:9000
  }
}

onMounted(async () => {
  await loadTallyAddress();
  // the serial seen last, until Tally answers now
  addressReady = true;
  if (needsKey.value) detectSerial();
});
onUnmounted(() => clearTimeout(autoTimer));

// "Activate again" opens the form: read the serial from Tally then too.
watch(showKeyForm, (open) => {
  if (open) detectSerial();
});
const canCheck = computed(() => activated.value && !license.value.devMode && license.value.state !== 'not_configured');
const contact = computed(() => license.value.salesContact ?? {});
const supportEmail = computed(() => status.appInfo?.publisher?.supportEmail ?? null);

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

// The serial is read from Tally once more by the app itself (not taken from this page), and
// our server activates this PC when that serial has an active plan.
async function activateSerial() {
  const view = await run('serial', () => window.connector.license.activateFromTally(tallyAddressPayload(tally)), (v) =>
    v.usable
      ? 'Activated. The connector is starting (it may restart itself once).'
      : 'Activated, but the license is not active yet.',
  );
  if (view) {
    serial.value = view.tallySerialSeen || serial.value;
    showKeyForm.value = false;
  }
}

const checkNow = () =>
  run('check', () => window.connector.license.checkNow(), (v) =>
    v.lastError ? null : v.usable ? 'License checked: active.' : 'License checked.',
  );
</script>

<template>
  <header class="page-header">
    <h1>License</h1>
    <span class="pill" :class="`pill--${info.tone}`">{{ info.label }}</span>
  </header>

  <section class="card">
    <h2>Subscription</h2>
    <p class="intro" :class="{ bad: info.tone === 'bad' }">{{ info.text }}</p>

    <p v-if="license.usable && license.warning" class="alert alert--warn">
      Your subscription ends on {{ license.expiryDate }}
      ({{ license.daysLeft === 0 ? 'today' : `${license.daysLeft} day${license.daysLeft === 1 ? '' : 's'} left` }}).
      Contact sales to renew in time.
    </p>
    <p v-if="license.accountsOverLimit" class="alert alert--warn">
      More WhatsApp numbers are connected than your plan allows ({{ license.maxWhatsappAccounts }}). Remove one, or
      contact sales to upgrade.
    </p>
    <p v-if="license.lastError && !license.checking" class="alert alert--bad">{{ license.lastError }}</p>
    <p v-if="message" class="alert" :class="`alert--${message.tone}`">{{ message.text }}</p>

    <dl v-if="activated">
      <InfoRow label="Customer">{{ license.customerName || '—' }}</InfoRow>
      <InfoRow label="Plan">{{ license.plan || '—' }}</InfoRow>
      <InfoRow label="License key" mono>{{ license.licenseKey }}</InfoRow>
      <InfoRow v-if="license.tallySerial" label="For Tally serial" mono>
        {{ license.tallySerial }}
        <span v-if="license.tallySerialSeen && license.tallySerialSeen !== license.tallySerial" class="bad">
          (connected Tally: {{ license.tallySerialSeen }})
        </span>
      </InfoRow>
      <InfoRow label="Valid until">{{ license.expiryDate || '—' }}</InfoRow>
      <InfoRow v-if="license.maxWhatsappAccounts" label="WhatsApp numbers allowed">
        {{ license.maxWhatsappAccounts }}
      </InfoRow>
      <InfoRow label="Last checked">{{ formatTimestamp(license.lastCheckAt) }}</InfoRow>
      <InfoRow v-if="license.offlineUntil && license.usable" label="Works offline until">
        {{ formatTimestamp(license.offlineUntil) }}
      </InfoRow>
    </dl>

    <div class="actions">
      <button v-if="canCheck" type="button" class="btn" :disabled="!!busy || license.checking" @click="checkNow">
        {{ busy === 'check' || license.checking ? 'Checking…' : 'Check now' }}
      </button>
      <button
        v-if="activated && !needsKey && !license.devMode"
        type="button"
        class="btn"
        :disabled="!!busy"
        @click="showKeyForm = true"
      >
        Activate again
      </button>
      <router-link v-if="license.usable" to="/tally" class="btn btn--primary">Open the connector →</router-link>
    </div>
  </section>

  <section v-if="needsKey && !license.devMode && license.state !== 'not_configured'" class="card">
    <h2>Activate this PC</h2>

    <!-- Tally serial -> our server checks it has an active subscription -->
    <p class="muted intro">
      The connector works with your Tally license. It reads the serial number from your Tally: if it has an active plan with
      us, this PC is activated at once.
    </p>
    <form class="form" autocomplete="off" @submit.prevent="activateSerial">
      <div class="field">
        <span>How does this app reach Tally?</span>
        <div class="row">
          <label class="choice"><input v-model="tally.via" type="radio" value="local" /> This PC or office network</label>
          <label class="choice"><input v-model="tally.via" type="radio" value="ngrok" /> ngrok (Tally on another network)</label>
        </div>
        <div class="row">
          <template v-if="tally.via === 'local'">
            <input v-model="tally.host" type="text" class="grow" placeholder="localhost or 192.168.1.10" spellcheck="false" aria-label="Tally address" />
            <input v-model="tally.port" type="text" class="port" inputmode="numeric" placeholder="9000" aria-label="Port" />
          </template>
          <input v-else v-model="tally.tunnelUrl" type="text" class="grow" placeholder="https://xxxx-xx-xx.ngrok-free.app" spellcheck="false" aria-label="ngrok address" />
          <button type="button" class="btn" :disabled="detecting || !!busy || !tallyAddressReady(tally)" @click="detectSerial()">
            {{ detecting ? 'Reading Tally…' : 'Read from Tally' }}
          </button>
        </div>
        <span class="muted small">
          <template v-if="tally.via === 'local'">
            <strong>localhost</strong> = this PC; for Tally on another PC of the office enter its name or IP address.
          </template>
          <template v-else>On the Tally computer run <span class="mono">ngrok http 9000</span> and paste the https address it shows.</template>
          Tally must be open with its HTTP server on (F1 → Settings → Connectivity → Client/Server: Both, port 9000).
        </span>
      </div>
      <label class="field">
        <span>Tally serial number</span>
        <input :value="serial" type="text" class="mono" placeholder="Read from Tally" readonly tabindex="-1" aria-readonly="true" />
        <span v-if="readState" class="small read-state" :class="`read-state--${readState.tone}`">{{ readState.text }}</span>
        <span class="muted small">Read from your Tally by itself; it cannot be typed. Tally must be open and reachable at the address above.</span>
      </label>
      <div class="actions">
        <button type="submit" class="btn btn--primary" :disabled="!!busy || license.checking || detecting || !serial">
          {{ busy === 'serial' ? 'Activating…' : 'Activate' }}
        </button>
      </div>
    </form>

    <div v-if="showKeyForm" class="actions">
      <button type="button" class="btn" :disabled="!!busy" @click="showKeyForm = false">Cancel</button>
    </div>
    <p class="muted small">
      One license works on the number of PCs your plan allows. To move it to a new PC, ask sales to reset it.
    </p>
  </section>

  <section class="card">
    <h2>Contact sales</h2>
    <p v-if="contact.message && !license.usable" class="intro">{{ contact.message }}</p>
    <dl>
      <InfoRow v-if="contact.phone" label="Phone">{{ contact.phone }}</InfoRow>
      <InfoRow v-if="contact.whatsapp" label="WhatsApp" mono>+{{ contact.whatsapp }}</InfoRow>
      <InfoRow v-if="contact.email" label="E-mail">{{ contact.email }}</InfoRow>
      <InfoRow v-if="!contact.email && supportEmail" label="E-mail">{{ supportEmail }}</InfoRow>
      <InfoRow v-if="license.machineId" label="This PC's ID" mono>{{ license.machineId }}</InfoRow>
    </dl>
    <p class="muted small">Tell sales your Tally serial number (or this PC's ID) when you call.</p>
  </section>
</template>

<style scoped>
.read-state--idle {
  color: var(--muted, #8a9a93);
}
.read-state--ok {
  color: var(--ok, #2fb37a);
}
.read-state--bad {
  color: var(--bad, #e5675a);
}
.intro {
  margin-bottom: 14px;
  font-size: 14px;
}
.intro.bad {
  color: var(--bad, #b42318);
  font-weight: 600;
}
.mono {
  font-family: var(--font-mono);
}
.form {
  display: flex;
  flex-direction: column;
  gap: 14px;
  max-width: 460px;
}
.field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 13px;
  color: var(--muted);
}
.field input {
  letter-spacing: 0.04em;
  text-transform: uppercase;
}
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 16px;
}
.small {
  font-size: 12px;
}
.pill {
  display: inline-block;
  padding: 3px 10px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  background: #eef1f0;
  color: #44514c;
}
.pill--ok {
  background: #dff3e6;
  color: #176b3a;
}
.pill--info {
  background: #e3edfb;
  color: #1d4f91;
}
.pill--warn {
  background: #fdf1d7;
  color: #8a5a00;
}
.pill--bad {
  background: #fbe2e0;
  color: #a1251b;
}
.row {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
}
.grow {
  flex: 1 1 260px;
  text-transform: none !important;
  letter-spacing: normal !important;
}
.port {
  width: 90px;
}
.choice {
  display: flex;
  gap: 6px;
  align-items: center;
  font-size: 13px;
  color: var(--fg);
  text-transform: none;
}
.link {
  background: none;
  border: 0;
  padding: 0;
  color: var(--accent);
  cursor: pointer;
  font: inherit;
  text-decoration: underline;
}
.bad {
  color: var(--bad, #b42318);
}
</style>
