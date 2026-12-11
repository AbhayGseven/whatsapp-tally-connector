<script setup>
import { computed, reactive, ref, toRef, watch } from 'vue';
import { useStatusStore } from '../stores/status.js';
import { useSelectionStore } from '../stores/selection.js';

const api = () => window.connector.or;
const status = useStatusStore();

// ---------------------------------------------------------------- company

const companies = computed(() => status.companies);
// Shared with the other pages: the chosen company stays when switching pages.
const companyId = toRef(useSelectionStore(), 'companyId');
watch(
  companies,
  (list) => {
    // Only when the list is known: an empty list while loading must not reset the choice.
    if (list.length && !list.some((c) => c.id === companyId.value)) companyId.value = list[0].id;
  },
  { immediate: true },
);
const company = computed(() => companies.value.find((c) => c.id === companyId.value) ?? null);
const numbers = computed(() => status.whatsapp.accounts.filter((a) => a.companyId === companyId.value));
// The company's one WhatsApp number: reminders always go from it (not editable).
const companyNumber = computed(() => numbers.value.find((a) => a.phoneNumber) ?? numbers.value[0] ?? null);
const numberLabel = (a) => `${a.phoneNumber || a.label}${a.status === 'connected' ? '' : ' (not connected)'}`;

// ---------------------------------------------------------------- settings

const pdfCount = (r) => (r.bills ?? []).filter((b) => b.pdf === 'sent').length;
const settings = reactive({
  enabled: false,
  syncIntervalMin: 60,
  sendIntervalHours: 24,
  minAmount: 0,
  maxAmount: 0,
  minOverdueDays: 0,
  mode: 'billwise',
  senderSessionId: '',
  messageTemplate: '',
  testMode: true,
  testNumber: '',
  sendFromHour: 9,
  sendToHour: 21,
  attachPdf: true,
});
// "Remind the same customer every" is entered in DAYS (1, 2, 0.5, 1.25 ...); it is saved
// in hours (days x 24), rounded to whole minutes.
// Sync interval is entered in hours (points allowed) and saved as whole minutes.
const syncHours = ref(1);
const syncMinutesOf = computed(() => (Number(syncHours.value) > 0 ? Math.round(Number(syncHours.value) * 60) : 0));
watch(syncHours, () => {
  if (syncMinutesOf.value >= 1) settings.syncIntervalMin = syncMinutesOf.value;
});
const sendDays = ref(1);
const daysToMinutes = (d) => Math.round(Number(d) * 1440);
const sendMinutesOf = computed(() => (Number(sendDays.value) > 0 ? daysToMinutes(sendDays.value) : 0));
watch(sendDays, (d) => {
  if (Number(d) > 0) settings.sendIntervalHours = daysToMinutes(d) / 60;
});
// 1440 -> "1,440 minutes (24 hours)"; 90 -> "90 minutes (1 h 30 min)"
const minutesText = (m) => {
  const h = Math.floor(m / 60);
  const rest = m % 60;
  const hours = h && rest ? `${h} h ${rest} min` : h ? `${h} hour${h === 1 ? '' : 's'}` : `${rest} min`;
  return `${m.toLocaleString('en-IN')} minutes (${hours})`;
};
const syncState = ref(null);
const settingsMsg = ref(null);
const saving = ref(false);

function applySettings(s) {
  Object.assign(settings, {
    enabled: s.enabled,
    syncIntervalMin: s.syncIntervalMin,
    sendIntervalHours: s.sendIntervalHours,
    // 0 is shown as an empty box (= no limit).
    minAmount: s.minAmount || '',
    maxAmount: s.maxAmount || '',
    minOverdueDays: s.minOverdueDays,
    mode: s.mode,
    senderSessionId: s.senderSessionId ?? '',
    messageTemplate: s.messageTemplate ?? '',
    testMode: s.testMode,
    testNumber: s.testNumber ? `+${s.testNumber}` : '',
    sendFromHour: s.sendFromHour,
    sendToHour: s.sendToHour,
    attachPdf: s.attachPdf !== false,
  });
  // Stored in hours; shown in days (e.g. 24 h -> 1, 36 h -> 1.5, 12 h -> 0.5).
  syncHours.value = Math.round((s.syncIntervalMin / 60) * 10000) / 10000;
  sendDays.value = Math.round((s.sendIntervalHours / 24) * 10000) / 10000;
  syncState.value = s.syncState;
}
const sendIntervalText = () => `${sendDays.value} day(s) (${minutesText(sendMinutesOf.value)})`;

async function loadSettings() {
  settingsMsg.value = null;
  try {
    applySettings(await api().getSettings(companyId.value));
  } catch (error) {
    settingsMsg.value = { tone: 'bad', text: error.message };
  }
}

async function saveSettings() {
  saving.value = true;
  settingsMsg.value = null;
  try {
    // Plain copy: reactive objects cannot cross the Electron bridge.
    applySettings(await api().saveSettings(companyId.value, { ...settings }));
    settingsMsg.value = {
      tone: 'ok',
      text: settings.enabled
        ? `Settings saved. Tally is synced every ${syncHours.value} hour(s) (${settings.syncIntervalMin} min); reminders go every ${sendIntervalText()} per customer${settings.testMode ? ' — TEST MODE: only to your test number' : ''}.`
        : 'Settings saved. Reminders are off for this company.',
    };
    loadPreview();
  } catch (error) {
    settingsMsg.value = { tone: 'bad', text: error.message };
  } finally {
    saving.value = false;
  }
}

const HOURS = Array.from({ length: 25 }, (_, h) => h);
const hourLabel = (h) => (h === 24 ? '24:00 (midnight)' : `${String(h).padStart(2, '0')}:00`);

// ---------------------------------------------------------------- customers (preview)

const preview = ref(null);
const previewMsg = ref(null);
const syncing = ref(false);
const busyLedger = ref(null);
const openLedger = ref(null);
const showAll = ref(false);

const rows = computed(() => {
  const list = preview.value?.rows ?? [];
  return showAll.value ? list : list.filter((r) => r.qualifies || r.skipped);
});

async function loadPreview() {
  if (!companyId.value) return;
  try {
    preview.value = await api().preview(companyId.value);
    syncState.value = preview.value.syncState;
  } catch (error) {
    previewMsg.value = { tone: 'bad', text: error.message };
  }
}

async function syncNow() {
  syncing.value = true;
  previewMsg.value = null;
  try {
    preview.value = await api().syncNow(companyId.value);
    syncState.value = preview.value.syncState;
    const s = preview.value.summary;
    previewMsg.value = { tone: 'ok', text: `Synced from Tally: ${s.customers} customer(s) with outstanding, ${s.qualifying} match the reminder settings.` };
  } catch (error) {
    previewMsg.value = { tone: 'bad', text: error.message };
    loadPreview();
  } finally {
    syncing.value = false;
  }
}

async function sendNow(row) {
  const to = settings.testMode ? `your test number ${settings.testNumber}` : `${row.ledger} (+${row.phone})`;
  if (!window.confirm(`Send a reminder for ${row.ledger} now to ${to}?\n\nTally is read again first; nothing is sent if it was paid.`)) return;
  busyLedger.value = row.ledger;
  previewMsg.value = null;
  try {
    const r = await api().sendNow(companyId.value, row.ledger);
    previewMsg.value =
      r.status === 'SENT'
        ? { tone: 'ok', text: `${r.code}: reminder sent to +${r.sentTo}${r.test ? ' (test)' : ''}.` }
        : { tone: 'bad', text: `${r.code}: not sent — ${r.error}` };
    await Promise.all([loadPreview(), loadReminders()]);
  } catch (error) {
    previewMsg.value = { tone: 'bad', text: error.message };
  } finally {
    busyLedger.value = null;
  }
}

async function toggleSkip(row) {
  busyLedger.value = row.ledger;
  try {
    preview.value = await api().setSkip(companyId.value, row.ledger, !row.skipped);
  } catch (error) {
    previewMsg.value = { tone: 'bad', text: error.message };
  } finally {
    busyLedger.value = null;
  }
}

const rowState = (r) => {
  if (r.skipped) return { tone: 'idle', text: "Don't remind" };
  if (!r.qualifies) return { tone: 'idle', text: r.reason };
  if (r.nextAt && r.nextAt > Date.now() + 60_000) return { tone: 'info', text: `Next ${time(r.nextAt)}` };
  return { tone: 'ok', text: settings.enabled ? 'Due — next run' : 'Due (feature off)' };
};

// ---------------------------------------------------------------- reminder log

const reminders = ref([]);
const filters = reactive({ status: '', from: '', to: '', search: '' });
const logMsg = ref(null);
const openId = ref(null);

// 10 reminders per page.
const PAGE_SIZE = 10;
const page = ref(1);
const pageCount = computed(() => Math.max(1, Math.ceil(reminders.value.length / PAGE_SIZE)));
const pagedReminders = computed(() => reminders.value.slice((page.value - 1) * PAGE_SIZE, page.value * PAGE_SIZE));
const shownFrom = computed(() => (reminders.value.length ? (page.value - 1) * PAGE_SIZE + 1 : 0));
const shownTo = computed(() => Math.min(page.value * PAGE_SIZE, reminders.value.length));
// Page buttons: first, last, and two around the current page, with "…" between.
const pageList = computed(() => {
  const total = pageCount.value;
  const current = page.value;
  const wanted = new Set([1, total, current - 2, current - 1, current, current + 1, current + 2].filter((p) => p >= 1 && p <= total));
  const list = [];
  let last = 0;
  for (const p of [...wanted].sort((a, b) => a - b)) {
    if (p - last > 1) list.push('…' + p);
    list.push(p);
    last = p;
  }
  return list;
});
function goTo(p) {
  page.value = Math.min(Math.max(1, p), pageCount.value);
  openId.value = null;
}
watch(pageCount, (n) => {
  if (page.value > n) page.value = n;
});

async function loadReminders() {
  if (!companyId.value) return;
  try {
    const day = (s, end) => (s ? new Date(`${s}T${end ? '23:59:59.999' : '00:00:00'}`).getTime() : 0);
    reminders.value = await api().listReminders(companyId.value, {
      status: filters.status,
      search: filters.search.trim(),
      from: day(filters.from, false),
      to: day(filters.to, true),
    });
  } catch (error) {
    logMsg.value = { tone: 'bad', text: error.message };
  }
}

function exportCsv() {
  const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rowsOut = [
    ['Reminder ID', 'Date', 'Customer', 'Ledger mobile', 'Sent to', 'Sent from', 'Test', 'Type', 'Overdue amount', 'Total outstanding', 'Max days overdue', 'Bills', 'Status', 'Error', 'Trigger'],
    ...reminders.value.map((r) => [
      r.code, new Date(r.createdAt).toLocaleString(), r.ledger, r.phone ? `+${r.phone}` : '', r.sentTo ? `+${r.sentTo}` : '',
      r.senderNumber ? `+${r.senderNumber}` : '', r.test ? 'Yes' : 'No', r.mode === 'billwise' ? 'Bill-wise' : r.mode === 'ledger' ? 'Ledger-wise' : 'Total only', r.amount, r.total, r.overdueDays ?? '',
      r.bills.map((b) => `${b.ref} ${money(b.amount)}${b.pdf === 'sent' ? ' (PDF)' : ''}`).join('; '), r.status, r.error, r.trigger,
    ]),
  ];
  const blob = new Blob([`﻿${rowsOut.map((r) => r.map(cell).join(',')).join('\r\n')}`], { type: 'text/csv;charset=utf-8' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = `outstanding-reminders-${(company.value?.name ?? 'company').replace(/[^\w-]+/g, '_')}-${new Date().toISOString().slice(0, 10)}.csv`;
  link.click();
  URL.revokeObjectURL(link.href);
}

let searchTimer = null;
watch(
  () => [filters.status, filters.from, filters.to, filters.search],
  () => {
    page.value = 1;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(loadReminders, 250);
  },
);
// The main process bumps this after each sync / reminder.
watch(
  () => status.snapshot?.outstanding?.version,
  () => {
    loadPreview();
    loadReminders();
  },
);

watch(
  companyId,
  (id) => {
    preview.value = null;
    reminders.value = [];
    page.value = 1;
    openId.value = null;
    openLedger.value = null;
    previewMsg.value = null;
    logMsg.value = null;
    if (!id) return;
    loadSettings();
    loadPreview();
    loadReminders();
  },
  { immediate: true },
);

// ---------------------------------------------------------------- helpers

const money = (n) => `₹${Number(n ?? 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const time = (ms) => (ms ? new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : 'Never');
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const day = (ms) => {
  if (ms === null || ms === undefined) return '—';
  const d = new Date(ms);
  return `${d.getUTCDate()}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()}`;
};
const overdueText = (days) => (days === null || days === undefined ? '—' : days > 0 ? `${days} days overdue` : days === 0 ? 'Due today' : `Due in ${-days} days`);
</script>

<template>
  <header class="page-header">
    <h1>Outstanding Reminders</h1>
    <span class="muted">Customers' pending bills in Tally → payment reminder on WhatsApp</span>
  </header>

  <section v-if="companies.length === 0" class="card empty">
    <p>Connect a Tally company first.</p>
    <router-link to="/companies" class="btn btn--primary">Connect Company</router-link>
  </section>

  <template v-else>
    <div class="company-pick">
      <label for="or-company">Company</label>
      <select id="or-company" v-model="companyId">
        <option v-for="c in companies" :key="c.id" :value="c.id">{{ c.name }}</option>
      </select>
    </div>

    <!-- ============================== SETTINGS ============================== -->
    <section class="card">
      <h2>Settings · {{ company?.name }}</h2>
      <p v-if="settingsMsg" class="alert" :class="`alert--${settingsMsg.tone}`">{{ settingsMsg.text }}</p>

      <form class="settings" @submit.prevent="saveSettings">
        <label class="enable" :class="{ on: settings.enabled }">
          <input v-model="settings.enabled" type="checkbox" />
          <span>
            <strong>Enable Outstanding Reminders</strong> for this company
            <span class="help block">{{ settings.enabled ? 'On — Tally is synced and due reminders are sent automatically.' : 'Off — nothing is synced or sent automatically.' }}</span>
          </span>
        </label>

        <!-- Schedule -->
        <fieldset class="group">
          <legend>Schedule</legend>
          <div class="cols">
            <label class="field">
              <span class="label">Sync outstanding from Tally every</span>
              <span class="unit-row">
                <input v-model.number="syncHours" type="number" min="0.02" max="24" step="any" class="num" required aria-label="Hours" />
                <span>hours</span>
              </span>
              <span class="help">
                <template v-if="syncMinutesOf >= 1">= {{ syncMinutesOf }} minutes. </template>
                Default 1 hour. Only reads Tally, never sends.
              </span>
            </label>

            <div class="field">
              <span class="label">Remind the same customer every</span>
              <span class="unit-row">
                <input v-model.number="sendDays" type="number" min="0.001" max="30" step="any" class="num" required aria-label="Days" />
                <span>days</span>
              </span>
              <span class="help">
                <template v-if="sendMinutesOf >= 1">= {{ minutesText(sendMinutesOf) }}. </template>
                <template v-else>Enter days, e.g. 1 or 0.5. </template>
                Default 1 day.
                <template v-if="sendMinutesOf >= 1 && sendMinutesOf < settings.syncIntervalMin">
                  Tally is then read every {{ sendMinutesOf }} min, just before each reminder.
                </template>
              </span>
            </div>

            <div class="field">
              <span class="label">Send only between</span>
              <span class="unit-row">
                <select v-model.number="settings.sendFromHour" aria-label="From hour">
                  <option v-for="h in HOURS.slice(0, 24)" :key="h" :value="h">{{ hourLabel(h) }}</option>
                </select>
                <span>and</span>
                <select v-model.number="settings.sendToHour" aria-label="To hour">
                  <option v-for="h in HOURS.slice(1)" :key="h" :value="h">{{ hourLabel(h) }}</option>
                </select>
              </span>
              <span class="help">Reminders due outside these hours wait for the next run inside them.</span>
            </div>
          </div>
        </fieldset>

        <!-- Who -->
        <fieldset class="group">
          <legend>Who gets a reminder</legend>
          <div class="cols">
            <label class="field">
              <span class="label">Overdue amount (min – max)</span>
              <span class="unit-row">
                <span>₹</span>
                <input v-model.number="settings.minAmount" type="number" min="0" step="1" class="num wide-num" placeholder="Min" title="Minimum (empty = no minimum)" />
                <span>to</span>
                <input v-model.number="settings.maxAmount" type="number" min="0" step="1" class="num wide-num" placeholder="Max" title="Maximum (0 = no limit)" />
              </span>
              <span class="help">Reminder only when overdue is between these. Empty = no limit (all customers).</span>
            </label>

            <label class="field">
              <span class="label">Bills overdue by at least</span>
              <span class="unit-row">
                <input v-model.number="settings.minOverdueDays" type="number" min="0" max="3650" class="num" required />
                <span>days</span>
              </span>
              <span class="help">Reminder starts this many days after the bill's due date. 0 = from the next day.</span>
            </label>

            <div class="field">
              <span class="label">Customer's number</span>
              <span class="info">The <strong>mobile number in the customer's ledger</strong> in Tally. Customers without one are skipped.</span>
            </div>
          </div>
        </fieldset>

        <!-- Message -->
        <fieldset class="group">
          <legend>Message &amp; sending</legend>
          <div class="cols">
            <label class="field">
              <span class="label">Send reminders from</span>
              <input :value="companyNumber ? numberLabel(companyNumber) : 'No WhatsApp number'" class="full" readonly disabled />
              <span v-if="!companyNumber" class="help warn">
                No WhatsApp number linked to this company. <router-link to="/whatsapp">Connect WhatsApp</router-link>
              </span>
            </label>

            <div class="field span2">
              <span class="label">Message shows</span>
              <div class="choices">
                <label class="choice" :class="{ on: settings.mode === 'billwise' }">
                  <input v-model="settings.mode" type="radio" value="billwise" />
                  <span><strong>Bill-wise</strong><span class="help block">Each overdue bill with its voucher: type, no., date, items</span></span>
                </label>
                <label class="choice" :class="{ on: settings.mode === 'ledger' }">
                  <input v-model="settings.mode" type="radio" value="ledger" />
                  <span><strong>Ledger-wise</strong><span class="help block">Ledger balance with the overdue entries</span></span>
                </label>
              </div>
              <label v-if="settings.mode === 'ledger'" class="check pdf-check">
                <input v-model="settings.attachPdf" type="checkbox" />
                <span>
                  <strong>Attach bill PDF</strong> — add the Tally print of each overdue bill
                  <span class="help block">Paid bills are skipped. Part-paid bills show only the balance due. If no PDF can be made, the text is sent.</span>
                </span>
              </label>
              <label v-if="settings.mode === 'billwise'" class="check pdf-check">
                <input v-model="settings.attachPdf" type="checkbox" />
                <span>
                  <strong>Attach bill PDF</strong> — the reminder goes as one message: a PDF of the customer's due bills (Tally's invoice print, one bill per page) with the reminder text under it
                  <span class="help block">Up to 10 bills in the PDF. Bills without an invoice in Tally (e.g. opening balances) are only listed in the text. If no PDF can be made, the reminder goes as text.</span>
                </span>
              </label>
            </div>
          </div>

          <div class="test-box" :class="{ on: settings.testMode }">
            <label class="check">
              <input v-model="settings.testMode" type="checkbox" />
              <span><strong>Test mode</strong> — send every reminder to my test number instead of the customer</span>
            </label>
            <label v-if="settings.testMode" class="unit-row">
              <span>Test number</span>
              <input v-model="settings.testNumber" type="tel" placeholder="+91 98765 43210" class="tel" />
            </label>
            <span class="help">Keep this on until the messages look right, then turn it off to send to customers.</span>
          </div>

          <label class="field">
            <span class="label">Message text (optional)</span>
            <textarea
              v-model="settings.messageTemplate"
              rows="7"
              maxlength="1000"
              placeholder="Dear {party},&#10;&#10;This is a payment reminder from *{company}*.&#10;&#10;{bills}&#10;&#10;*Total due: {amount}*&#10;&#10;Kindly arrange the payment at the earliest.&#10;Please ignore if already paid."
            ></textarea>
            <span class="help">
              Empty = the standard message. Placeholders: {party} {company} {amount} (overdue) {total} (all outstanding) {days} {count} {bills}.
              {bills} = the overdue bills (bill-wise) or the ledger balance with its overdue entries (ledger-wise). *text* shows in bold on WhatsApp.
            </span>
          </label>
        </fieldset>

        <div class="footer">
          <button type="submit" class="btn btn--primary" :disabled="saving">{{ saving ? 'Saving…' : 'Save settings' }}</button>
          <span class="muted small">
            Last sync: {{ time(syncState?.lastSyncAt) }} · Last reminder sent: {{ time(syncState?.lastSendAt) }}
            <template v-if="syncState?.sendNote"><br />{{ syncState.sendNote }}</template>
          </span>
        </div>
        <p v-if="syncState?.lastError" class="alert alert--bad">Last sync problem: {{ syncState.lastError }}</p>
      </form>
    </section>

    <!-- ============================== CUSTOMERS ============================== -->
    <section class="card">
      <div class="head">
        <h2>Customers with outstanding · {{ company?.name }}</h2>
        <button type="button" class="btn" :disabled="syncing" @click="syncNow">{{ syncing ? 'Reading Tally…' : 'Sync now' }}</button>
      </div>
      <p class="muted small">
        From the last sync ({{ time(preview?.syncState?.lastSyncAt) }}). "Sync now" only reads Tally — nothing is sent.
      </p>
      <p v-if="previewMsg" class="alert" :class="`alert--${previewMsg.tone}`">{{ previewMsg.text }}</p>

      <div v-if="preview?.summary?.customers" class="stats">
        <div><span class="stat">{{ preview.summary.customers }}</span><span class="sub">customers owe</span></div>
        <div><span class="stat">{{ money(preview.summary.total) }}</span><span class="sub">total outstanding</span></div>
        <div><span class="stat ok">{{ preview.summary.qualifying }}</span><span class="sub">match the settings</span></div>
        <div><span class="stat">{{ money(preview.summary.qualifyingAmount) }}</span><span class="sub">overdue (matching)</span></div>
        <div><span class="stat" :class="{ warn: preview.summary.noMobile }">{{ preview.summary.noMobile }}</span><span class="sub">no mobile in ledger</span></div>
      </div>

      <label v-if="preview?.rows?.length" class="check show-all">
        <input v-model="showAll" type="checkbox" />
        <span>Show all customers with outstanding (not only those who get a reminder)</span>
      </label>

      <p v-if="!preview?.syncState?.lastSyncAt" class="muted empty-rules">Not synced yet. Click <strong>Sync now</strong> to read the outstanding from Tally.</p>
      <p v-else-if="rows.length === 0" class="muted empty-rules">
        {{ preview.rows.length ? 'No customer matches the reminder settings right now.' : 'No customer has anything outstanding in Tally.' }}
      </p>
      <div v-else class="table-wrap">
        <table class="table log">
          <thead>
            <tr>
              <th>Customer</th>
              <th>Mobile (ledger)</th>
              <th class="r">Overdue</th>
              <th class="r">Total outstanding</th>
              <th>Oldest</th>
              <th>Last reminder</th>
              <th>Status</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            <template v-for="r in rows" :key="r.ledger">
              <tr class="row" :class="{ open: openLedger === r.ledger, off: r.skipped }" tabindex="0"
                @click="openLedger = openLedger === r.ledger ? null : r.ledger" @keydown.enter="openLedger = openLedger === r.ledger ? null : r.ledger">
                <td><strong>{{ r.ledger }}</strong></td>
                <td class="nowrap">
                  <template v-if="r.phone">+{{ r.phone }}</template>
                  <span v-else class="warn-text">{{ r.mobile ? `Invalid: ${r.mobile}` : 'None' }}</span>
                </td>
                <td class="r nowrap">{{ money(r.overdueAmount) }}</td>
                <td class="r nowrap">{{ money(r.total) }}</td>
                <td class="nowrap">{{ r.maxOverdueDays === null ? '—' : overdueText(r.maxOverdueDays) }}</td>
                <td class="nowrap">{{ r.lastSentAt ? time(r.lastSentAt) : '—' }}</td>
                <td><span class="pill" :class="`pill--${rowState(r).tone}`">{{ rowState(r).text }}</span></td>
                <td class="end" @click.stop>
                  <button type="button" class="link" :disabled="!!busyLedger" @click="sendNow(r)">
                    {{ busyLedger === r.ledger ? 'Sending…' : 'Send now' }}
                  </button>
                  <button type="button" class="link link--muted" :disabled="!!busyLedger" @click="toggleSkip(r)">
                    {{ r.skipped ? 'Remind again' : "Don't remind" }}
                  </button>
                </td>
              </tr>
              <tr v-if="openLedger === r.ledger" class="detail-row">
                <td colspan="8">
                  <div class="detail">
                    <table class="table bills">
                      <thead>
                        <tr><th>Bill</th><th>Bill date</th><th>Due date</th><th>Overdue</th><th class="r">Pending</th></tr>
                      </thead>
                      <tbody>
                        <tr v-for="(b, i) in r.bills" :key="i" :class="{ credit: b.amount < 0 }">
                          <td>{{ b.ref }}</td>
                          <td>{{ day(b.billDate) }}</td>
                          <td>{{ day(b.dueDate) }}</td>
                          <td>{{ overdueText(b.overdueDays) }}</td>
                          <td class="r">{{ money(b.amount) }}<span v-if="b.amount < 0" class="sub"> (advance / credit)</span></td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </td>
              </tr>
            </template>
          </tbody>
        </table>
      </div>
    </section>

    <!-- ============================== REMINDER LOG ============================== -->
    <section class="card">
      <div class="head">
        <h2>Reminder log · {{ company?.name }}</h2>
        <button type="button" class="btn" :disabled="reminders.length === 0" @click="exportCsv">Export CSV</button>
      </div>
      <div class="filters">
        <select v-model="filters.status" aria-label="Status">
          <option value="">All</option>
          <option value="SENT">Sent</option>
          <option value="FAILED">Failed</option>
          <option value="TEST">Test only</option>
        </select>
        <label class="date">From <input v-model="filters.from" type="date" /></label>
        <label class="date">To <input v-model="filters.to" type="date" /></label>
        <input v-model="filters.search" class="search" type="search" placeholder="Search ID, customer, number…" />
      </div>
      <p v-if="logMsg" class="alert" :class="`alert--${logMsg.tone}`">{{ logMsg.text }}</p>

      <p v-if="reminders.length === 0" class="muted empty-rules">No reminders yet.</p>
      <div v-else class="table-wrap">
        <table class="table log">
          <thead>
            <tr>
              <th>Reminder ID</th>
              <th>Sent at</th>
              <th>Customer</th>
              <th>Sent to</th>
              <th>Sent from</th>
              <th class="r">Overdue</th>
              <th>Type</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            <template v-for="r in pagedReminders" :key="r.id">
              <tr class="row" :class="{ open: openId === r.id }" tabindex="0" @click="openId = openId === r.id ? null : r.id" @keydown.enter="openId = openId === r.id ? null : r.id">
                <td>
                  <strong class="mono">{{ r.code }}</strong>
                  <div class="sub">{{ r.trigger === 'manual' ? 'Send now' : 'Automatic' }}</div>
                </td>
                <td class="nowrap">{{ time(r.createdAt) }}</td>
                <td>{{ r.ledger }}</td>
                <td class="nowrap">
                  {{ r.sentTo ? `+${r.sentTo}` : '—' }}
                  <div v-if="r.test" class="sub">Test (customer: {{ r.phone ? `+${r.phone}` : 'no mobile' }})</div>
                </td>
                <td class="nowrap">
                  <template v-if="r.senderNumber">+{{ r.senderNumber }}</template>
                  <span v-else class="muted" title="Older reminders did not record the sending number">—</span>
                </td>
                <td class="r nowrap">
                  {{ money(r.amount) }}
                  <div v-if="r.overdueDays !== null" class="sub">{{ r.overdueDays }} days</div>
                </td>
                <td>
                  {{ r.mode === 'billwise' ? `Bill-wise (${r.bills.length})` : r.mode === 'ledger' ? 'Ledger-wise' : 'Total only' }}
                  <div v-if="pdfCount(r)" class="sub">PDF with {{ pdfCount(r) }} bill{{ pdfCount(r) === 1 ? '' : 's' }}</div>
                </td>
                <td>
                  <span class="pill" :class="r.status === 'SENT' ? (r.test ? 'pill--info' : 'pill--ok') : 'pill--bad'">
                    {{ r.status === 'SENT' ? (r.test ? 'Sent (test)' : 'Sent') : 'Failed' }}
                  </span>
                  <div v-if="r.error" class="sub bad-text">{{ r.error }}</div>
                </td>
              </tr>
              <tr v-if="openId === r.id" class="detail-row">
                <td colspan="8">
                  <div class="detail">
                    <span class="muted small">Message sent:</span>
                    <pre class="raw">{{ r.message }}</pre>
                    <template v-if="r.bills.some((b) => b.pdf)">
                      <span class="muted small">Bills in the PDF:</span>
                      <ul class="pdf-list">
                        <li v-for="(b, i) in r.bills.filter((x) => x.pdf)" :key="i">
                          <strong>{{ b.ref }}</strong>
                          <span v-if="b.pdf === 'sent'" class="ok-text"> — in the PDF</span>
                          <span v-else class="bad-text"> — not in the PDF: {{ b.pdfError }}</span>
                        </li>
                      </ul>
                    </template>
                  </div>
                </td>
              </tr>
            </template>
          </tbody>
        </table>
      </div>

      <nav v-if="reminders.length" class="pager" aria-label="Reminder log pages">
        <span class="muted small">Showing {{ shownFrom }}–{{ shownTo }} of {{ reminders.length }} reminder(s)</span>
        <div v-if="pageCount > 1" class="pages">
          <button type="button" class="page-btn" :disabled="page === 1" aria-label="Previous page" @click="goTo(page - 1)">‹ Prev</button>
          <template v-for="p in pageList" :key="p">
            <span v-if="typeof p === 'string'" class="gap">…</span>
            <button
              v-else
              type="button"
              class="page-btn"
              :class="{ on: p === page }"
              :aria-current="p === page ? 'page' : undefined"
              @click="goTo(p)"
            >
              {{ p }}
            </button>
          </template>
          <button type="button" class="page-btn" :disabled="page === pageCount" aria-label="Next page" @click="goTo(page + 1)">Next ›</button>
        </div>
      </nav>
    </section>
  </template>
</template>

<style scoped>
/* ---- company dropdown */
.company-pick {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 14px;
}
.company-pick label {
  font-size: 13px;
  font-weight: 600;
  color: var(--muted);
}
.company-pick select {
  min-width: 260px;
  max-width: 100%;
  font-weight: 600;
  background: var(--surface);
}
/* ---- settings layout */
.settings {
  display: grid;
  gap: 16px;
  margin-top: 6px;
}
.enable {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding: 12px 14px;
  border: 1px solid var(--line);
  border-radius: 10px;
  font-size: 14px;
  cursor: pointer;
}
.enable.on {
  border-color: var(--ok);
  background: var(--ok-bg);
}
.enable input {
  margin-top: 2px;
  width: 18px;
  height: 18px;
  accent-color: var(--accent);
}
.block {
  display: block;
  margin-top: 2px;
}
.group {
  border: 1px solid var(--line);
  border-radius: 10px;
  padding: 14px 16px 16px;
  margin: 0;
  display: grid;
  gap: 16px;
  min-width: 0;
}
.group legend {
  padding: 0 6px;
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--muted);
}
.cols {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(230px, 1fr));
  gap: 16px 24px;
  align-items: start;
}
.span2 {
  grid-column: span 2;
}
@media (max-width: 760px) {
  .span2 {
    grid-column: auto;
  }
}
.unit-row {
  display: flex;
  align-items: center;
  gap: 8px;
  white-space: nowrap;
  font-size: 13.5px;
}
.full {
  width: 100%;
}
.choices {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: 10px;
}
.choice {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: 8px;
  font-size: 13.5px;
  cursor: pointer;
}
.choice.on {
  border-color: var(--accent);
  background: var(--bg);
}
.choice input {
  margin-top: 2px;
  accent-color: var(--accent);
}
.footer {
  display: flex;
  align-items: center;
  gap: 14px;
  flex-wrap: wrap;
  padding-top: 2px;
}
/* ---- compact tables (customers list and reminder log) */
.table.log {
  font-size: 12px;
}
.table.log th,
.table.log td {
  padding: 6px 8px;
}
.table.log th {
  font-size: 11.5px;
}
.table.log .sub {
  font-size: 11px;
}
.table.log .pill {
  font-size: 11px;
  padding: 2px 8px;
}
.table.log .link {
  font-size: 12px;
}
.table.log .detail {
  padding: 10px 12px;
}
.table.log .raw {
  font-size: 11.5px;
}
/* ---- pagination */
.pager {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  margin-top: 12px;
}
.pages {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}
.page-btn {
  font: inherit;
  font-size: 13px;
  min-width: 34px;
  height: 32px;
  padding: 0 10px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--surface);
  color: var(--fg);
  cursor: pointer;
}
.page-btn:hover:not(:disabled) {
  border-color: var(--accent);
}
.page-btn.on {
  background: var(--accent);
  border-color: var(--accent);
  color: #fff;
  font-weight: 600;
}
.page-btn:disabled {
  opacity: 0.45;
  cursor: default;
}
.gap {
  padding: 0 4px;
  color: var(--muted);
}
.empty {
  text-align: center;
  padding: 32px;
}
.empty .btn {
  display: inline-block;
  margin-top: 10px;
  text-decoration: none;
}
.tabs {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  margin-bottom: 14px;
}
.tab {
  font: inherit;
  font-weight: 600;
  padding: 7px 14px;
  border-radius: 999px;
  border: 1px solid var(--line);
  background: var(--surface);
  color: var(--muted);
  cursor: pointer;
}
.tab--on {
  background: var(--accent);
  border-color: var(--accent);
  color: #fff;
}
.head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  margin-bottom: 6px;
}
.head h2 {
  margin: 0;
}
.small {
  font-size: 12.5px;
}
.mono {
  font-family: var(--font-mono);
}
.grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: 14px 18px;
}
.wide {
  grid-column: 1 / -1;
}
.field {
  display: grid;
  gap: 5px;
  align-content: start;
}
.label {
  font-size: 12.5px;
  color: var(--muted);
}
.help {
  font-size: 12px;
  color: var(--muted);
}
.help.warn,
.warn-text {
  color: var(--warn);
}
.bad-text {
  color: var(--bad);
}
.info {
  font-size: 13.5px;
}
.inline {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.num {
  width: 90px;
}
.wide-num {
  width: 130px;
}
.tel {
  width: 190px;
}
.check,
.radio {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  font-size: 13.5px;
}
.radio {
  align-items: center;
}
.check input,
.radio input {
  margin-top: 3px;
  width: 16px;
  height: 16px;
  accent-color: var(--accent);
}
.radio input {
  margin-top: 0;
}
.test-box {
  border: 1px solid var(--line);
  border-radius: 10px;
  padding: 10px 12px;
  gap: 8px;
}
.test-box.on {
  border-color: var(--info);
  background: var(--info-bg);
}
select,
textarea {
  font: inherit;
  color: var(--fg);
  background: var(--bg);
  border: 1px solid var(--line);
  border-radius: 8px;
  padding: 9px 11px;
}
textarea {
  resize: vertical;
}
select:focus,
textarea:focus {
  outline: 2px solid var(--accent);
  outline-offset: -1px;
}
.actions {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.stats {
  display: flex;
  flex-wrap: wrap;
  gap: 10px 28px;
  margin: 10px 0 6px;
}
.stats > div {
  display: grid;
}
.stat {
  font-size: 18px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}
.stat.ok {
  color: var(--ok);
}
.stat.warn {
  color: var(--warn);
}
.show-all {
  margin: 8px 0 4px;
}
.empty-rules {
  padding: 8px 0;
}
.table-wrap {
  overflow-x: auto;
}
.table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}
.table th,
.table td {
  text-align: left;
  padding: 10px 8px;
  border-bottom: 1px solid var(--line);
  vertical-align: top;
}
.table th {
  font-size: 12px;
  color: var(--muted);
  font-weight: 600;
}
.table tr.off {
  opacity: 0.55;
}
.sub {
  font-size: 12px;
  color: var(--muted);
}
.nowrap {
  white-space: nowrap;
}
.end {
  text-align: right;
  white-space: nowrap;
}
.r {
  text-align: right;
}
.link {
  font: inherit;
  background: none;
  border: none;
  color: var(--accent);
  cursor: pointer;
  padding: 2px 6px;
  font-weight: 600;
}
.link--muted {
  color: var(--muted);
}
.link:disabled {
  opacity: 0.5;
  cursor: default;
}
.filters {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  align-items: center;
  margin: 8px 0 12px;
}
.filters input {
  padding: 7px 10px;
}
.date {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  color: var(--muted);
}
.search {
  flex: 1 1 200px;
  min-width: 0;
}
.log .row {
  cursor: pointer;
}
.log .row:hover,
.log .row.open {
  background: var(--bg);
}
.log .row:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}
.pill {
  display: inline-block;
  font-size: 12px;
  font-weight: 600;
  padding: 3px 10px;
  border-radius: 999px;
  background: var(--idle-bg);
  color: var(--muted);
}
.pill--ok {
  background: var(--ok-bg);
  color: var(--ok);
}
.pill--info {
  background: var(--info-bg);
  color: var(--info);
}
.pill--warn {
  background: var(--warn-bg);
  color: var(--warn);
}
.pill--bad {
  background: var(--bad-bg);
  color: var(--bad);
}
.detail-row td {
  background: var(--bg);
  padding: 0;
}
.detail {
  padding: 12px 14px 14px;
  display: grid;
  gap: 8px;
}
.pdf-check {
  margin-top: 10px;
}
.pdf-list {
  margin: 4px 0 0;
  padding-left: 18px;
  font-size: 13px;
}
.ok-text {
  color: var(--ok);
}
.bills {
  background: var(--surface);
  border-radius: 8px;
}
.bills tr.credit td {
  color: var(--muted);
}
.raw {
  margin: 0;
  max-height: 260px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: var(--font-mono);
  font-size: 12px;
  background: var(--surface);
  border-radius: 6px;
  padding: 8px 10px;
}
</style>
