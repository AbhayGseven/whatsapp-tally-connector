<script setup>
import { computed, onMounted, reactive, ref } from 'vue';
import { useTallyStore } from '../stores/tally.js';
import { useStatusStore } from '../stores/status.js';
import { formatTimestamp } from '../utils/format.js';
import { emptyTallyAddress, tallyAddressFrom, tallyAddressPayload, tallyAddressReady } from '../utils/tallyAddress.js';
import StatusBadge from '../components/StatusBadge.vue';
import InfoRow from '../components/InfoRow.vue';

const store = useTallyStore();
const status = useStatusStore();
// Pre-filled until an address is saved: the Tally on this PC (localhost:9000); in
// development GWT_DEV_TALLY_URL may replace it (see electron/services/tallyDefaults.js).
// An https:// address (Tally behind a tunnel such as ngrok) carries its own port, so the
// Port field is hidden.
const form = reactive(emptyTallyAddress()); // { via: local | ngrok, host, port, tunnelUrl }
const message = ref(null);

const tally = computed(() => status.tally);
const configured = computed(() => Boolean(store.config));
const ready = computed(() => tallyAddressReady(form));
const changed = computed(() => {
  if (!store.config) return true;
  return JSON.stringify(tallyAddressPayload(form)) !== JSON.stringify(tallyAddressPayload(tallyAddressFrom(store.config)));
});

onMounted(async () => {
  try {
    await store.loadConfig();
    if (store.config) {
      Object.assign(form, tallyAddressFrom(store.config));
    } else {
      await status.init();
      const d = status.appInfo?.defaultTally;
      if (d) Object.assign(form, tallyAddressFrom(d));
    }
  } catch (error) {
    message.value = { tone: 'bad', text: error.message };
  }
});

async function act(action, success) {
  message.value = null;
  try {
    const result = await action();
    message.value = { tone: 'ok', text: success(result) };
  } catch (error) {
    message.value = { tone: 'bad', text: error.message };
  }
}

const test = () =>
  act(() => store.testConnection(tallyAddressPayload(form)), (r) => `Success: ${r.product} is running at ${r.url} (${r.latencyMs} ms).`);

const save = () =>
  act(() => store.saveConfig(tallyAddressPayload(form)), (r) => `Saved. Connected to ${r.product} at ${r.url}. Next: connect a company.`);
</script>

<template>
  <header class="page-header">
    <h1>Configure Tally</h1>
    <StatusBadge :status="tally.status" />
  </header>

  <section class="card">
    <h2>Tally address</h2>
    <form class="form" autocomplete="off" @submit.prevent="save">
      <fieldset class="via">
        <legend>How does this app reach Tally?</legend>
        <label class="choice">
          <input v-model="form.via" type="radio" value="local" />
          <span><b>This PC or office network</b> <span class="muted">(address and port, usually localhost : 9000)</span></span>
        </label>
        <label class="choice">
          <input v-model="form.via" type="radio" value="ngrok" />
          <span><b>ngrok</b> <span class="muted">(Tally on another network, through an ngrok address)</span></span>
        </label>
      </fieldset>

      <div v-if="form.via === 'local'" class="row">
        <label class="field grow">
          <span>Tally address</span>
          <input v-model="form.host" type="text" placeholder="localhost or 192.168.1.10" required spellcheck="false" />
        </label>
        <label class="field port">
          <span>Port</span>
          <input v-model="form.port" type="text" inputmode="numeric" placeholder="9000" spellcheck="false" />
        </label>
      </div>
      <label v-else class="field">
        <span>ngrok address</span>
        <input v-model="form.tunnelUrl" type="text" placeholder="https://xxxx-xx-xx.ngrok-free.app" required spellcheck="false" />
        <span class="muted small">
          On the Tally computer run <span class="mono">ngrok http 9000</span> and copy the https address it shows. A free
          ngrok address changes when ngrok restarts: enter the new one here then.
        </span>
      </label>

      <p v-if="message" class="alert" :class="`alert--${message.tone}`">{{ message.text }}</p>

      <div class="actions">
        <button type="button" class="btn" :disabled="!!store.busy || !ready" @click="test">
          {{ store.busy === 'test' ? 'Testing…' : 'Test Tally Connection' }}
        </button>
        <button type="submit" class="btn btn--primary" :disabled="!!store.busy || !ready || (configured && !changed)">
          {{ store.busy === 'save' ? 'Saving…' : configured ? 'Save changes' : 'Save' }}
        </button>
        <router-link v-if="configured && tally.status === 'connected'" to="/companies" class="btn next">
          Next: Connect Company →
        </router-link>
      </div>
    </form>
  </section>

  <section v-if="configured" class="card">
    <h2>Current connection</h2>
    <dl>
      <InfoRow label="Status"><StatusBadge :status="tally.status" /></InfoRow>
      <InfoRow label="Tally URL" mono>{{ tally.url }}</InfoRow>
      <InfoRow label="Tally product">{{ tally.product || '—' }}</InfoRow>
      <InfoRow label="Last checked">{{ formatTimestamp(tally.lastCheck) }}</InfoRow>
      <InfoRow label="Serial number" mono>{{ status.license.tallySerialSeen || '—' }}</InfoRow>
    </dl>
    <p v-if="tally.status === 'error' && tally.message" class="alert alert--bad result">{{ tally.message }}</p>
    <p class="muted small">This app checks Tally every minute.</p>
  </section>

  <section class="card help">
    <h2>If the test fails</h2>
    <ol>
      <li>Make sure Tally is open on {{ form.host || 'that computer' }}.</li>
      <li>
        In TallyPrime press <strong>F1 (Help) → Settings → Connectivity → Client/Server configuration</strong>.
        Set <em>TallyPrime acts as</em> to <strong>Both</strong> and <em>Port</em> to
        <strong>{{ form.port || 9000 }}</strong>. Restart Tally after changing it.
      </li>
      <li>In Tally.ERP 9: <strong>F12 → Advanced Configuration</strong>, same settings.</li>
      <li>If Tally is on another computer, allow the port in that computer's Windows Firewall.</li>
      <li>
        Using an <span class="mono">https://</span> tunnel (e.g. ngrok): the tunnel must be running on the Tally computer
        and point to Tally's port. A free ngrok address changes each time ngrok restarts; enter the new one here.
      </li>
    </ol>
  </section>
</template>

<style scoped>
.via {
  border: 0;
  padding: 0;
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.via legend {
  font-size: 13px;
  color: var(--muted);
  margin-bottom: 4px;
}
.choice {
  display: flex;
  gap: 8px;
  align-items: center;
  font-size: 14px;
}
.small {
  font-size: 12px;
}
.intro {
  margin-bottom: 16px;
  font-size: 13px;
}
.mono {
  font-family: var(--font-mono);
}
.form {
  display: flex;
  flex-direction: column;
  gap: 16px;
  max-width: 560px;
}
.row {
  display: flex;
  gap: 12px;
  flex-wrap: wrap;
}
.field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 13px;
  color: var(--muted);
}
.grow {
  flex: 1 1 260px;
}
.port {
  flex: 0 0 120px;
}
.actions {
  display: flex;
  gap: 10px;
  align-items: center;
  flex-wrap: wrap;
}
.next {
  text-decoration: none;
  margin-left: auto;
}
.result {
  margin-top: 14px;
}
.small {
  font-size: 12.5px;
  margin: 12px 0 0;
}
.help ol {
  margin: 0;
  padding-left: 20px;
  line-height: 1.9;
  font-size: 13.5px;
}
</style>
