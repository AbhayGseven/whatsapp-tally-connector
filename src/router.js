import { createRouter, createWebHashHistory } from 'vue-router';
import TallySetup from './pages/TallySetup.vue';
// The License page opens first without a license, so it loads with the app.
import License from './pages/License.vue';
import { useStatusStore } from './stores/status.js';
import { FEATURES } from './features.js';
// Other pages load on first visit (own chunk): faster start, smaller main bundle.
const Companies = () => import('./pages/Companies.vue');
const WhatsAppConnection = () => import('./pages/WhatsAppConnection.vue');
const ConnectionStatus = () => import('./pages/ConnectionStatus.vue');
const Settings = () => import('./pages/Settings.vue');
const VoucherApproval = () => import('./pages/VoucherApproval.vue');
const OutstandingReminders = () => import('./pages/OutstandingReminders.vue');
const ActionQueue = () => import('./pages/ActionQueue.vue');
const VoucherAi = () => import('./pages/VoucherAi.vue');
const MasterAi = () => import('./pages/MasterAi.vue');
const CustomerRequests = () => import('./pages/CustomerRequests.vue');
const ReportsAi = () => import('./pages/ReportsAi.vue');
const AiAssistant = () => import('./pages/AiAssistant.vue');
const CloudApi = () => import('./pages/CloudApi.vue');
const Email = () => import('./pages/Email.vue');

// Hash history works with file:// in the packaged application.
// Setup order: 2.1 Configure Tally -> 2.2 Connect Company -> 2.3 Connect WhatsApp -> 2.4 Settings.
const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    { path: '/', redirect: '/companies' },
    { path: '/tally', name: 'tally', component: TallySetup, meta: { title: 'Configure Tally' } },
    { path: '/companies', name: 'companies', component: Companies, meta: { title: 'Connect Company' } },
    { path: '/whatsapp', name: 'whatsapp', component: WhatsAppConnection, meta: { title: 'Connect WhatsApp' } },
    { path: '/settings', name: 'settings', component: Settings, meta: { title: 'Settings' } },
    { path: '/voucher-approval', name: 'voucher-approval', component: VoucherApproval, meta: { title: 'Voucher Approval' } },
    { path: '/outstanding', name: 'outstanding', component: OutstandingReminders, meta: { title: 'Outstanding Reminders' } },
    { path: '/voucher-ai', name: 'voucher-ai', component: VoucherAi, meta: { title: 'Voucher with AI' } },
    { path: '/master-ai', name: 'master-ai', component: MasterAi, meta: { title: 'Master with AI' } },
    { path: '/customer-requests', name: 'customer-requests', component: CustomerRequests, meta: { title: 'Customer Requests with AI' } },
    { path: '/reports-ai', name: 'reports-ai', component: ReportsAi, meta: { title: 'Reports with AI' } },
    { path: '/ai-assistant', name: 'ai-assistant', component: AiAssistant, meta: { title: 'AI Assistant' } },
    { path: '/queue', name: 'queue', component: ActionQueue, meta: { title: 'Action Queue' } },
    { path: '/cloud-api', name: 'cloud-api', component: CloudApi, meta: { title: 'WhatsApp API' } },
    ...(FEATURES.email ? [{ path: '/email', name: 'email', component: Email, meta: { title: 'Email' } }] : []),
    { path: '/status', name: 'status', component: ConnectionStatus, meta: { title: 'Connection Status' } },
    { path: '/license', name: 'license', component: License, meta: { title: 'License', open: true } },
    { path: '/:pathMatch(.*)*', redirect: '/companies' },
  ],
});

// Without a usable license only the License page opens (the main process also
// refuses the features' requests, see ipc/handlers.js).
router.beforeEach(async (to) => {
  if (to.meta.open) return true;
  const status = useStatusStore();
  await status.init();
  return status.license.usable ? true : { name: 'license' };
});

export default router;
