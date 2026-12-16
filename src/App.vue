<script setup>
import { computed, onMounted, ref, watch } from 'vue';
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

// Small line icons of the menu (24 x 24, drawn with the text colour).
const ICONS = {
  tally: '<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5"/><path d="M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/>',
  company: '<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M9 21v-4h6v4M8 7h2M14 7h2M8 11h2M14 11h2"/>',
  whatsapp: '<path d="M21 11.5a8.4 8.4 0 0 1-12.3 7.5L3 21l1.9-5.6A8.4 8.4 0 1 1 21 11.5z"/>',
  settings: '<path d="M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1"/><circle cx="15" cy="6" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="18" r="2"/>',
  assistant: '<path d="M12 3l1.9 4.6 4.6 1.9-4.6 1.9L12 16l-1.9-4.6-4.6-1.9 4.6-1.9z"/><path d="M19 15l.9 2.1 2.1.9-2.1.9L19 21l-.9-2.1-2.1-.9 2.1-.9z"/>',
  voucher: '<path d="M6 3h12v18l-3-2-3 2-3-2-3 2z"/><path d="M9 8h6M9 12h6"/>',
  master: '<path d="M4 5a2 2 0 0 1 2-2h14v16H6a2 2 0 0 0-2 2z"/><path d="M4 19V5M9 8h7"/>',
  reports: '<path d="M4 20h16"/><path d="M7 16v-5M12 16V7M17 16v-3"/>',
  customer: '<circle cx="9" cy="8" r="3.5"/><path d="M3 20a6 6 0 0 1 12 0"/><path d="M16 4h5v5h-2l-2 2V9h-1z"/>',
  approval: '<circle cx="12" cy="12" r="9"/><path d="M8 12l3 3 5-6"/>',
  reminder: '<path d="M6 8a6 6 0 1 1 12 0c0 7 3 8 3 8H3s3-1 3-8"/><path d="M10 20a2 2 0 0 0 4 0"/>',
  queue: '<path d="M9 6h11M9 12h11M9 18h11"/><path d="M4 6h1M4 12h1M4 18h1"/>',
  status: '<path d="M3 12h4l3-7 4 14 3-7h4"/>',
  api: '<path d="M8 7l-5 5 5 5M16 7l5 5-5 5M13.5 5l-3 14"/>',
  license: '<circle cx="8" cy="15" r="4"/><path d="M11 12l9-9M16 7l3 3M14 9l2 2"/>',
  email: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 7l9 6 9-6"/>',
};

// Pages hidden from the menu for now (still under testing). To show one again, remove it here.
const HIDDEN = new Set(['/ai-assistant', '/voucher-ai', '/reports-ai', '/outstanding', '/customer-requests']);

// The menu: groups (by what they do) that open and close like a dropdown.
const allGroups = [
  {
    title: 'Setup',
    links: [
      // Configure Tally is not in the menu: the Tally address is set (and changed) on the License page.
      { to: '/companies', icon: 'company', label: 'Connect Company' },
      { to: '/whatsapp', icon: 'whatsapp', label: 'Connect WhatsApp' },
      { to: '/settings', icon: 'settings', label: 'Settings' },
    ],
  },
  {
    title: 'AI on WhatsApp',
    links: [
      { to: '/ai-assistant', icon: 'assistant', label: 'AI Assistant' },
      { to: '/voucher-ai', icon: 'voucher', label: 'Voucher with AI' },
      { to: '/master-ai', icon: 'master', label: 'Master with AI' },
      { to: '/reports-ai', icon: 'reports', label: 'Reports with AI' },
      { to: '/customer-requests', icon: 'customer', label: 'Customer Requests' },
    ],
  },
  {
    title: 'Automation',
    links: [
      { to: '/voucher-approval', icon: 'approval', label: 'Voucher Approval' },
      { to: '/outstanding', icon: 'reminder', label: 'Outstanding Reminders' },
    ],
  },
  {
    title: 'System',
    links: [
      { to: '/queue', icon: 'queue', label: 'Action Queue' },
      { to: '/status', icon: 'status', label: 'Connection Status' },
      { to: '/cloud-api', icon: 'api', label: 'WhatsApp API' },
      // Email is built but switched off for now (features.js)
      ...(FEATURES.email ? [{ to: '/email', icon: 'email', label: 'Email' }] : []),
      { to: '/license', icon: 'license', label: 'License' },
    ],
  },
];
const groups = allGroups
  .map((g) => ({ ...g, links: g.links.filter((l) => !HIDDEN.has(l.to)) }))
  .filter((g) => g.links.length);

// Which groups are open: remembered on this PC. The group of the page shown always opens.
const OPEN_KEY = 'wtc.menu.groups';
function savedOpen() {
  try {
    const list = JSON.parse(localStorage.getItem(OPEN_KEY) ?? 'null');
    return Array.isArray(list) && list.every((t) => groups.some((g) => g.title === t)) ? list : null;
  } catch {
    return null;
  }
}
const open = ref(new Set(savedOpen() ?? ['Setup']));
const groupOf = (path) => groups.find((g) => g.links.some((l) => path === l.to || path.startsWith(`${l.to}/`)))?.title ?? null;
const activeGroup = computed(() => groupOf(route.path));
function remember() {
  try {
    localStorage.setItem(OPEN_KEY, JSON.stringify([...open.value]));
  } catch {
    // storage not available: only this session remembers it
  }
}
function toggle(title) {
  const next = new Set(open.value);
  if (next.has(title)) next.delete(title);
  else next.add(title);
  open.value = next;
  remember();
}
watch(
  activeGroup,
  (title) => {
    if (title && !open.value.has(title)) {
      open.value = new Set([...open.value, title]);
      remember();
    }
  },
  { immediate: true },
);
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
          <div v-for="group in groups" :key="group.title" class="nav__group" :class="{ 'is-open': open.has(group.title) }">
            <button
              type="button"
              class="nav__head"
              :class="{ 'has-active': activeGroup === group.title }"
              :aria-expanded="open.has(group.title)"
              @click="toggle(group.title)"
            >
              <span class="nav__head-label">{{ group.title }}</span>
              <span v-if="!open.has(group.title)" class="nav__count">{{ group.links.length }}</span>
              <svg class="nav__chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg>
            </button>
            <div class="nav__panel">
              <div class="nav__panel-inner">
                <RouterLink
                  v-for="link in group.links"
                  :key="link.to"
                  :to="link.to"
                  class="nav__link"
                  :title="link.label"
                  :tabindex="open.has(group.title) ? 0 : -1"
                >
                  <svg class="nav__icon" viewBox="0 0 24 24" aria-hidden="true" v-html="ICONS[link.icon]"></svg>
                  <span class="nav__label">{{ link.label }}</span>
                </RouterLink>
              </div>
            </div>
          </div>
        </template>
        <RouterLink v-else to="/license" class="nav__link">
          <svg class="nav__icon" viewBox="0 0 24 24" aria-hidden="true" v-html="ICONS.license"></svg>
          <span class="nav__label">License</span>
        </RouterLink>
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
  min-height: 0;
  background: var(--sidebar);
  color: var(--sidebar-fg);
  padding: 16px 8px 12px;
}
.brand {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 8px 12px;
  margin-bottom: 4px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
}
.brand__mark {
  width: 30px;
  height: 30px;
  border-radius: 8px;
  display: grid;
  place-items: center;
  background: var(--accent);
  color: #fff;
  font-size: 14px;
  font-weight: 700;
}
.brand__name {
  font-weight: 700;
  font-size: 14px;
  line-height: 1.2;
}
.brand__sub {
  font-size: 11px;
  opacity: 0.6;
}
/* The menu scrolls on its own: the status footer below always stays in view. */
.nav {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 2px 0;
  scrollbar-width: thin;
  scrollbar-color: transparent transparent;
}
.nav:hover {
  scrollbar-color: rgba(255, 255, 255, 0.15) transparent;
}
.nav__group {
  display: flex;
  flex-direction: column;
}
/* Group header: a button that opens / closes its links. */
.nav__head {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 8px 10px 5px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 10.5px;
  font-weight: 600;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  text-align: left;
  cursor: pointer;
  opacity: 0.5;
  transition: opacity 0.12s;
}
.nav__head:hover,
.nav__head.has-active {
  opacity: 0.85;
}
.nav__head:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}
.nav__icon,
.nav__chevron {
  flex: none;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.7;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.nav__icon {
  width: 16px;
  height: 16px;
  opacity: 0.75;
}
.nav__head-label {
  flex: 1;
}
.nav__count {
  font-size: 10px;
  letter-spacing: 0;
  padding: 0 6px;
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.1);
}
.nav__chevron {
  width: 14px;
  height: 14px;
  opacity: 0.8;
  transform: rotate(-90deg);
  transition: transform 0.18s ease;
}
.nav__group.is-open .nav__chevron {
  transform: rotate(0deg);
}
/* The links slide open / closed. */
.nav__panel {
  display: grid;
  grid-template-rows: 0fr;
  transition: grid-template-rows 0.2s ease;
}
.nav__group.is-open .nav__panel {
  grid-template-rows: 1fr;
}
.nav__panel-inner {
  overflow: hidden;
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-height: 0;
}
.nav__group.is-open .nav__panel-inner {
  padding-bottom: 6px;
}
.nav__link {
  position: relative;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 7px 10px;
  border-radius: 7px;
  color: inherit;
  text-decoration: none;
  font-size: 13px;
  line-height: 1.3;
  opacity: 0.78;
  transition: background 0.12s, opacity 0.12s;
}
.nav__label {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.nav__link:hover {
  background: rgba(255, 255, 255, 0.06);
  opacity: 1;
}
.nav__link.router-link-active {
  background: rgba(255, 255, 255, 0.1);
  opacity: 1;
  font-weight: 600;
}
.nav__link.router-link-active::before {
  content: '';
  position: absolute;
  left: 0;
  top: 7px;
  bottom: 7px;
  width: 3px;
  border-radius: 2px;
  background: var(--accent);
}
.nav__link.router-link-active .nav__icon {
  stroke: #5fd3a2;
  opacity: 1;
}
.sidebar__footer {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 8px;
  padding: 10px 8px 0;
  border-top: 1px solid rgba(255, 255, 255, 0.08);
}
.mini {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  opacity: 0.9;
}
.version {
  font-size: 10.5px;
  opacity: 0.45;
  padding-top: 2px;
}
.content {
  overflow-y: auto;
  padding: 28px 36px;
}
</style>
