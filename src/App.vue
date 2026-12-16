<script setup>
import { computed, onMounted, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useStatusStore } from './stores/status.js';
import StatusBadge from './components/StatusBadge.vue';
import { FEATURES } from './features.js';

const status = useStatusStore();
const route = useRoute();
const router = useRouter();
onMounted(() => status.init());

const license = computed(() => status.license);
// The license can end while a page is open (expiry, suspension): go to the License page.
watch(
  () => license.value.usable,
  (usable) => {
    if (!usable && license.value.state !== 'checking' && !route.meta.open) router.replace('/license');
  },
);

const links = [
  { to: '/tally', label: '1. Configure Tally' },
  { to: '/companies', label: '2. Connect Company' },
  { to: '/whatsapp', label: '3. Connect WhatsApp' },
  { to: '/settings', label: '4. Settings' },
  { to: '/voucher-approval', label: '5. Voucher Approval' },
  { to: '/outstanding', label: '6. Outstanding Reminders' },
  { to: '/voucher-ai', label: '7. Voucher with AI' },
  { to: '/master-ai', label: '8. Master with AI' },
  { to: '/customer-requests', label: '9. Customer Requests with AI' },
  { to: '/reports-ai', label: '10. Reports with AI' },
  { to: '/ai-assistant', label: '11. AI Assistant' },
  { to: '/queue', label: 'Action Queue' },
  { to: '/cloud-api', label: 'WhatsApp API' },
  ...(FEATURES.email ? [{ to: '/email', label: 'Email' }] : []),
  { to: '/status', label: 'Connection Status' },
];
</script>

<template>
  <div class="shell">
    <aside class="sidebar">
      <div class="brand">
        <div class="brand__mark" aria-hidden="true">W</div>
        <div>
          <div class="brand__name">WhatsApp Tally</div>
          <div class="brand__sub">Connector</div>
        </div>
      </div>

      <nav class="nav">
        <template v-if="license.usable">
          <RouterLink v-for="link in links" :key="link.to" :to="link.to" class="nav__link">
            {{ link.label }}
          </RouterLink>
        </template>
        <RouterLink to="/license" class="nav__link">License</RouterLink>
      </nav>

      <div class="sidebar__footer">
        <div class="mini">
          <span>WhatsApp</span>
          <StatusBadge :status="status.whatsapp.status" />
        </div>
        <div class="mini">
          <span>Tally</span>
          <StatusBadge :status="status.tally.status" />
        </div>
        <div v-if="status.appInfo" class="version">
          v{{ status.appInfo.version }} · {{ status.appInfo.publisher?.name }}
        </div>
      </div>
    </aside>

    <main class="content">
      <p v-if="status.loadError" class="alert alert--bad">{{ status.loadError }}</p>
      <p v-if="license.usable && license.warning && route.name !== 'license'" class="alert alert--warn">
        Your subscription ends on {{ license.expiryDate }}
        ({{ license.daysLeft === 0 ? 'today' : `${license.daysLeft} day${license.daysLeft === 1 ? '' : 's'} left` }}).
        <RouterLink to="/license">Renew with sales</RouterLink>
      </p>
      <RouterView />
    </main>
  </div>
</template>

<style scoped>
.shell {
  display: grid;
  grid-template-columns: 240px 1fr;
  height: 100vh;
}
.sidebar {
  display: flex;
  flex-direction: column;
  background: var(--sidebar);
  color: var(--sidebar-fg);
  padding: 20px 14px;
}
.brand {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 8px 22px;
}
.brand__mark {
  width: 34px;
  height: 34px;
  border-radius: 9px;
  display: grid;
  place-items: center;
  background: var(--accent);
  color: #fff;
  font-weight: 700;
}
.brand__name {
  font-weight: 700;
  font-size: 15px;
}
.brand__sub {
  font-size: 12px;
  opacity: 0.7;
}
.nav {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.nav__link {
  padding: 9px 12px;
  border-radius: 8px;
  color: inherit;
  text-decoration: none;
  font-size: 14px;
  opacity: 0.82;
}
.nav__link:hover {
  background: rgba(255, 255, 255, 0.07);
  opacity: 1;
}
.nav__link.router-link-active {
  background: rgba(255, 255, 255, 0.12);
  opacity: 1;
  font-weight: 600;
}
.sidebar__footer {
  margin-top: auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 0 8px;
}
.mini {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
  opacity: 0.9;
}
.version {
  font-size: 11.5px;
  opacity: 0.5;
  padding-top: 6px;
}
.content {
  overflow-y: auto;
  padding: 28px 36px;
}
</style>
