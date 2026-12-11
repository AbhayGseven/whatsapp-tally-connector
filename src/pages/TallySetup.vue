<script setup>
import { computed, onMounted, reactive, ref } from 'vue';
import { useTallyStore } from '../stores/tally.js';
import { useStatusStore } from '../stores/status.js';
import { formatTimestamp } from '../utils/format.js';
import StatusBadge from '../components/StatusBadge.vue';
import InfoRow from '../components/InfoRow.vue';

const store = useTallyStore();
const status = useStatusStore();
const form = reactive({ host: 'localhost', port: '9000' });
const message = ref(null);

const tally = computed(() => status.tally);
const configured = computed(() => Boolean(store.config));
const changed = computed(
  () => !store.config || store.config.host !== form.host.trim() || String(store.config.port) !== String(form.port).trim(),
);

onMounted(async () => {
  try {
    await store.loadConfig();
    if (store.config) {
      form.host = store.config.host;
      form.port = String(store.config.port);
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
  act(() => store.testConnection({ ...form }), (r) => `Success: ${r.product} is running at ${r.url} (${r.latencyMs} ms).`);

const save = () =>
  act(() => store.saveConfig({ ...form }), (r) => `Saved. Connected to ${r.product} at ${r.url}. Next: connect a company.`);
</script>

<template>
  <header class="page-header">
    <h1>Configure Tally</h1>
    <StatusBadge :status="tally.status" />
  </header>

  <section class="card">
    <h2>Tally address</h2>
    <p class="muted intro">
      Where this app reaches Tally. Tally is usually on this computer (<span class="mono">localhost</span>) on port
      <span class="mono">9000</span>.
    </p>

    <form class="form" autocomplete="off" @submit.prevent="save">
      <div class="row">
        <label class="field grow">
          <span>Tally URL</span>
          <input v-model="form.host" type="text" placeholder="localhost" required spellcheck="false" />
        </label>
        <label class="field port">
          <span>Port</span>
          <input v-model="form.port" type="text" inputmode="numeric" placeholder="9000" spellcheck="false" />
        </label>
      </div>

      <p v-if="message" class="alert" :class="`alert--${message.tone}`">{{ message.text }}</p>

      <div class="actions">
        <button type="button" class="btn" :disabled="!!store.busy || !form.host" @click="test">
          {{ store.busy === 'test' ? 'Testing…' : 'Test Tally Connection' }}
        </button>
        <button type="submit" class="btn btn--primary" :disabled="!!store.busy || !form.host || (configured && !changed)">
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
      <InfoRow label="Serial number"><span class="muted">Captured in a later step</span></InfoRow>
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
    </ol>
  </section>
</template>

<style scoped>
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
