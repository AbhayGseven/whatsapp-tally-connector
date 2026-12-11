<script setup>
import { computed, ref } from 'vue';
import { useStatusStore } from '../stores/status.js';
import { formatTimestamp } from '../utils/format.js';
import StatusBadge from '../components/StatusBadge.vue';
import InfoRow from '../components/InfoRow.vue';

const status = useStatusStore();
const errors = computed(() => status.snapshot?.errors ?? []);
const update = computed(() => status.snapshot?.update ?? { status: 'disabled' });
const accounts = computed(() => status.whatsapp.accounts);
const connectedSessions = computed(() => accounts.value.filter((a) => a.status === 'connected').length);
const busy = ref(false);
const appMessage = ref(null);

const updateLabel = computed(() => {
  const u = update.value;
  switch (u.status) {
    case 'checking': return 'Checking for updates…';
    case 'downloading': return `Downloading version ${u.version}…`;
    case 'ready': return `Version ${u.version} is ready to install.`;
    case 'up_to_date': return `Up to date (checked ${formatTimestamp(u.lastCheck)})`;
    case 'error': return 'Last update check failed. See Errors above.';
    default: return 'Automatic updates are not configured for this build.';
  }
});

async function run(action) {
  busy.value = true;
  appMessage.value = null;
  try {
    await action();
  } catch (error) {
    appMessage.value = error.message;
  } finally {
    busy.value = false;
  }
}

const toggleStartup = (enabled) =>
  run(async () => {
    status.appInfo.startup = await window.connector.app.setStartup(enabled);
  });

const installUpdate = () => run(() => window.connector.app.installUpdate());
</script>

<template>
  <header class="page-header">
    <h1>Connection Status</h1>
  </header>

  <section class="card">
    <h2>Overview</h2>
    <dl>
      <InfoRow label="Tally connection">
        <StatusBadge :status="status.tally.status" />
        <span v-if="status.tally.status === 'error' && status.tally.message" class="muted detail">{{ status.tally.message }}</span>
      </InfoRow>
      <InfoRow label="Tally URL" mono>{{ status.tally.url || '—' }}</InfoRow>
      <InfoRow label="Last Tally check">{{ formatTimestamp(status.tally.lastCheck) }}</InfoRow>
      <InfoRow label="Connected companies">{{ status.companies.length }}</InfoRow>
      <InfoRow label="WhatsApp">
        <StatusBadge :status="status.whatsapp.status" />
        <span class="muted detail">{{ connectedSessions }} of {{ accounts.length }} session(s) connected</span>
      </InfoRow>
      <InfoRow label="Connected numbers" mono>
        {{ status.connectedNumbers.length ? status.connectedNumbers.join(', ') : '—' }}
      </InfoRow>
      <InfoRow label="Device UUID" mono>{{ status.snapshot?.deviceUuid || '—' }}</InfoRow>
    </dl>
  </section>

  <section class="card">
    <div class="card__head">
      <h2>Errors</h2>
      <button v-if="errors.length" type="button" class="btn" @click="status.clearErrors()">Clear</button>
    </div>
    <p v-if="errors.length === 0" class="muted">No errors.</p>
    <ul v-else class="errors">
      <li v-for="(error, index) in errors" :key="index">
        <span class="errors__time">{{ formatTimestamp(error.at) }}</span>
        <span class="errors__source">{{ error.source }}</span>
        <span>{{ error.message }}</span>
      </li>
    </ul>
  </section>

  <section v-if="status.appInfo" class="card">
    <h2>Application</h2>
    <dl>
      <InfoRow label="Version">{{ status.appInfo.version }}</InfoRow>
      <InfoRow label="Publisher">{{ status.appInfo.publisher?.name }}</InfoRow>
      <InfoRow label="Support">
        <a :href="`mailto:${status.appInfo.publisher?.supportEmail}`">{{ status.appInfo.publisher?.supportEmail }}</a>
      </InfoRow>
      <InfoRow label="Background mode">
        Keeps running in the system tray when this window is closed or minimized. Use the tray icon to open it again
        or to quit.
      </InfoRow>
      <InfoRow label="Platform">{{ status.appInfo.platform }} / {{ status.appInfo.arch }}</InfoRow>
      <InfoRow label="Electron">{{ status.appInfo.electron }}</InfoRow>
      <InfoRow :label="status.appInfo.startup.platform === 'win32' ? 'Start with Windows' : 'Start automatically'">
        <label class="toggle">
          <input
            type="checkbox"
            :checked="status.appInfo.startup.enabled"
            :disabled="!status.appInfo.startup.supported || busy"
            @change="toggleStartup($event.target.checked)"
          />
          <span v-if="status.appInfo.startup.supported">
            Launch automatically when I sign in to {{ status.appInfo.startup.platform === 'win32' ? 'Windows' : 'this computer' }}
          </span>
          <span v-else class="muted">Available in the installed application</span>
        </label>
      </InfoRow>
      <InfoRow label="Updates">
        <div class="update">
          <span>{{ updateLabel }}</span>
          <button v-if="update.status === 'ready'" type="button" class="btn btn--primary" :disabled="busy" @click="installUpdate">
            Restart and update
          </button>
        </div>
      </InfoRow>
    </dl>
    <p v-if="appMessage" class="alert alert--bad app-message">{{ appMessage }}</p>
  </section>
</template>

<style scoped>
.card__head {
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.errors {
  list-style: none;
  margin: 0;
  padding: 0;
  font-size: 13px;
}
.errors li {
  display: grid;
  grid-template-columns: 170px 110px 1fr;
  gap: 12px;
  padding: 8px 0;
  border-bottom: 1px solid var(--line);
}
.errors__time {
  color: var(--muted);
}
.detail {
  margin-left: 8px;
  font-size: 12px;
}
.toggle {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
}
.update {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.app-message {
  margin-top: 12px;
}
.errors__source {
  font-weight: 600;
  color: var(--bad);
}
</style>
