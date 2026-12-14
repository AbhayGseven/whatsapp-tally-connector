import { createRouter, createWebHashHistory } from 'vue-router';
import TallySetup from './pages/TallySetup.vue';
import Companies from './pages/Companies.vue';
import WhatsAppConnection from './pages/WhatsAppConnection.vue';
import ConnectionStatus from './pages/ConnectionStatus.vue';
import Settings from './pages/Settings.vue';
import VoucherApproval from './pages/VoucherApproval.vue';
import OutstandingReminders from './pages/OutstandingReminders.vue';
import ActionQueue from './pages/ActionQueue.vue';
import VoucherAi from './pages/VoucherAi.vue';
import MasterAi from './pages/MasterAi.vue';
import CustomerRequests from './pages/CustomerRequests.vue';
import ReportsAi from './pages/ReportsAi.vue';
import License from './pages/License.vue';
import CloudApi from './pages/CloudApi.vue';
import { useStatusStore } from './stores/status.js';

// Hash history works with file:// in the packaged application.
// Setup order: 2.1 Configure Tally -> 2.2 Connect Company -> 2.3 Connect WhatsApp -> 2.4 Settings.
const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    { path: '/', redirect: '/tally' },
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
    { path: '/queue', name: 'queue', component: ActionQueue, meta: { title: 'Action Queue' } },
    { path: '/cloud-api', name: 'cloud-api', component: CloudApi, meta: { title: 'WhatsApp API' } },
    { path: '/status', name: 'status', component: ConnectionStatus, meta: { title: 'Connection Status' } },
    { path: '/license', name: 'license', component: License, meta: { title: 'License', open: true } },
    { path: '/:pathMatch(.*)*', redirect: '/tally' },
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
