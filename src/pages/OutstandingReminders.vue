<script setup>
import { confirmBox } from '../utils/confirmBox.js';
import { computed, nextTick, onBeforeUnmount, reactive, ref, toRef, watch } from 'vue';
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
  ledgerGroups: [], // Tally groups whose customers get reminders ([] = all groups)
});
// ---- Tally groups (under Sundry Debtors), from the last sync: [{ name, parent, depth, customers }]
const groups = ref([]);
const groupMode = ref('all'); // 'all' | 'some'
const groupChosen = (name) => settings.ledgerGroups.includes(name);
// A group inside a chosen group is in by itself (its parent's tick covers it).
const groupImplied = (g) => {
  let parent = g.parent;
  const seen = new Set();
  while (parent && !seen.has(parent)) {
    if (groupChosen(parent)) return true;
    seen.add(parent);
    parent = groups.value.find((x) => x.name === parent)?.parent ?? null;
  }
  return false;
};
function setGroupMode(mode) {
  groupMode.value = mode;
  if (mode === 'all') settings.ledgerGroups = [];
  else loadGroups(); // the list from Tally, before any sync (company ON or OFF)
}
function toggleGroup(name, on) {
  settings.ledgerGroups = on ? [...new Set([...settings.ledgerGroups, name])] : settings.ledgerGroups.filter((g) => g !== name);
}
// Groups chosen earlier that are no longer in Tally (renamed / deleted).
const missingGroups = computed(() => settings.ledgerGroups.filter((g) => groups.value.length && !groups.value.some((x) => x.name === g)));
// Only the group names from Tally (no sync, no reminder). Works before the first sync and
// while the company is OFF; Tally must be running with the company open.
const groupsLoading = ref(false);
const groupsError = ref('');
async function loadGroups() {
  if (!companyId.value || groupsLoading.value || typeof api().loadGroups !== 'function') return;
  const id = companyId.value;
  groupsLoading.value = true;
  groupsError.value = '';
  try {
    const r = await api().loadGroups(id);
    if (id !== companyId.value) return; // another company was chosen meanwhile
    groups.value = r?.groups ?? groups.value;
    groupsError.value = r?.error ?? '';
  } catch (e) {
    if (id === companyId.value) groupsError.value = e?.message ?? String(e);
  } finally {
    groupsLoading.value = false;
  }
}
async function refreshGroups() {
  try {
    groups.value = (await api().getSettings(companyId.value)).groups ?? [];
  } catch {
    // keeps the list it has
  }
}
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
// The period read from Tally: always the current financial year (as in Voucher Approval).
const period = ref({ dateFrom: null, dateTo: null, source: null, offsetMs: null });
const showDate = (ymd) => (/^\d{8}$/.test(ymd ?? '') ? `${ymd.slice(6, 8)}-${ymd.slice(4, 6)}-${ymd.slice(0, 4)}` : '—');
const settingsMsg = ref(null);
// False until this company's settings came: ON/OFF is not shown before (no OFF flash).
const settingsLoaded = ref(false);
const saving = ref(false);

function applySettings(s) {
  settingsLoaded.value = true;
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
    ledgerGroups: Array.isArray(s.ledgerGroups) ? [...s.ledgerGroups] : [],
  });
  groups.value = s.groups ?? [];
  groupMode.value = settings.ledgerGroups.length ? 'some' : 'all';
  // Stored in hours; shown in days (e.g. 24 h -> 1, 36 h -> 1.5, 12 h -> 0.5).
  syncHours.value = Math.round((s.syncIntervalMin / 60) * 10000) / 10000;
  sendDays.value = Math.round((s.sendIntervalHours / 24) * 10000) / 10000;
  syncState.value = s.syncState;
  if (s.period) period.value = s.period;
  markSaved();
  nextTick(markSaved); // after the hours / days boxes have updated the settings
}

// ---- View / Edit (as in the Action Queue): the settings show as a short summary; "Edit
// settings" opens the form, Save saves it, Cancel puts the saved values back.
const editing = ref(false);
let autoTimer = null; // (no auto-save any more; kept so the old clean-up lines stay harmless)
const savedKey = ref('');
let flashTimer = null;
const snapshot = () => JSON.stringify(settings);
function markSaved() {
  savedKey.value = snapshot();
}
const dirty = computed(() => editing.value && snapshot() !== savedKey.value);
function startEdit() {
  settingsMsg.value = null;
  editing.value = true;
  loadGroups(); // the groups list from Tally as soon as the settings open
}
// The saved values back in the form (hours / days boxes and the group choice too).
function cancelEdit() {
  if (savedKey.value) Object.assign(settings, JSON.parse(savedKey.value));
  syncHours.value = Math.round((settings.syncIntervalMin / 60) * 10000) / 10000;
  sendDays.value = Math.round((settings.sendIntervalHours / 24) * 10000) / 10000;
  groupMode.value = settings.ledgerGroups.length ? 'some' : 'all';
  nextTick(markSaved);
  editing.value = false;
  settingsMsg.value = null;
}
function flash(text) {
  settingsMsg.value = { tone: 'ok', text };
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => {
    if (settingsMsg.value?.text === text) settingsMsg.value = null;
  }, 2500);
}

async function loadSettings() {
  settingsLoaded.value = false;
  editing.value = false;
  clearTimeout(autoTimer);
  autoTimer = null;
  settingsMsg.value = null;
  try {
    applySettings(await api().getSettings(companyId.value));
  } catch (error) {
    settingsMsg.value = { tone: 'bad', text: error.message };
  }
}

// Saves the form now (plus patch, e.g. { enabled }). The form is not reloaded, so typing
// is never overwritten.
async function persist(patch = {}) {
  clearTimeout(autoTimer);
  autoTimer = null;
  const id = companyId.value;
  // Plain copy: reactive objects cannot cross the Electron bridge.
  // Plain list too (a reactive array cannot cross the bridge either).
  const saved = await api().saveSettings(id, { ...settings, ledgerGroups: [...settings.ledgerGroups], ...patch });
  if (id === companyId.value) {
    Object.assign(settings, patch);
    savedKey.value = snapshot();
    syncState.value = saved.syncState;
  }
  return saved;
}

async function saveForm() {
  if (snapshot() === savedKey.value) {
    editing.value = false;
    return;
  }
  saving.value = true;
  try {
    await persist();
    editing.value = false;
    flash('Settings saved.');
    loadPreview();
  } catch (error) {
    clearTimeout(flashTimer);
    settingsMsg.value = { tone: 'bad', text: error.message };
  } finally {
    saving.value = false;
  }
}

const toggling = ref(false);
async function toggleCompany() {
  const on = !settings.enabled;
  if (!on && !await confirmBox(`Turn Outstanding Reminders OFF for ${company.value?.name ?? 'this company'}? Nothing is synced or sent until it is on again.`)) return;
  toggling.value = true;
  clearTimeout(flashTimer);
  settingsMsg.value = null;
  try {
    let saved;
    if (dirty.value) {
      saved = await api().saveSettings(companyId.value, { ...JSON.parse(savedKey.value), enabled: on });
      settings.enabled = on;
      savedKey.value = JSON.stringify({ ...JSON.parse(savedKey.value), enabled: on });
      syncState.value = saved.syncState;
    } else saved = await persist({ enabled: on });
    settingsMsg.value = {
      tone: 'ok',
      text: on
        ? `Outstanding Reminders is ON for this company${saved.testMode ? ' — TEST MODE: only to your test number' : ''}.`
        : 'Outstanding Reminders is OFF for this company.',
    };
    loadPreview();
  } catch (error) {
    settingsMsg.value = { tone: 'bad', text: error.message };
  } finally {
    toggling.value = false;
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

const groupView = ref(''); // customers list: '' = all groups
const rows = computed(() => {
  let list = preview.value?.rows ?? [];
  if (groupView.value) list = list.filter((r) => (r.group ?? '') === groupView.value);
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
    refreshGroups(); // the sync also read the company's groups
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
  if (!await confirmBox(`Send a reminder for ${row.ledger} now to ${to}?\n\nTally is read again first; nothing is sent if it was paid.`)) return;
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

// The help under "Overdue amount" and "Bills overdue by", written from the values typed,
// so it is clear when a reminder goes and when it does not.
const rupees = (n) => `₹${Number(n).toLocaleString('en-IN')}`;
const amountRule = computed(() => {
  const min = Number(settings.minAmount) || 0;
  const max = Number(settings.maxAmount) || 0;
  if (min > 0 && max > 0 && min > max) {
    return { warn: true, text: `Minimum ${rupees(min)} is more than maximum ${rupees(max)}: no customer will get a reminder.` };
  }
  if (min > 0 && max > 0) {
    return { text: `Reminder only when the overdue amount is ${rupees(min)} to ${rupees(max)}. Below ${rupees(min)} or above ${rupees(max)}: no reminder.` };
  }
  if (min > 0) return { text: `Reminder only when the overdue amount is ${rupees(min)} or more. Below ${rupees(min)}: no reminder. Empty = no limit.` };
  if (max > 0) return { text: `Reminder only when the overdue amount is up to ${rupees(max)}. Above ${rupees(max)}: no reminder. Empty = no limit.` };
  return { text: 'Any overdue amount gets a reminder (no limit). Empty = no limit.' };
});
const daysRule = computed(() => {
  const n = Math.max(0, Math.floor(Number(settings.minOverdueDays) || 0));
  const due = new Date(2026, 11, 1); // example: a bill due on 1 Dec
  const from = new Date(due.getTime() + Math.max(n, 1) * 86_400_000);
  const fromText = `${from.getDate()}-${MONTHS[from.getMonth()]}`;
  const base = n === 0
    ? `A bill counts from the day after its due date: due 1-Dec → reminder from ${fromText}.`
    : `A bill counts ${n} day${n === 1 ? '' : 's'} after its due date: due 1-Dec → reminder from ${fromText}. Bills less overdue: no reminder.`;
  return `${base} Due date = bill date + credit period in Tally.`;
});

const money = (n) => `₹${Number(n ?? 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
// ---- the short summary shown when the form is closed
const durationText = (min) => {
  const m = Math.round(Number(min) || 0);
  if (m >= 1440 && m % 1440 === 0) return `${m / 1440} day${m === 1440 ? '' : 's'}`;
  if (m >= 60 && m % 60 === 0) return `${m / 60} hour${m === 60 ? '' : 's'}`;
  if (m >= 60) return `${Math.floor(m / 60)} h ${m % 60} min`;
  return `${m} min`;
};
// Three columns, label + value, like the form's three sections.
const summary = computed(() => {
  const min = Number(settings.minAmount) || 0;
  const max = Number(settings.maxAmount) || 0;
  const amount = min && max ? `${rupees(min)} – ${rupees(max)}` : min ? `${rupees(min)} or more` : max ? `Up to ${rupees(max)}` : 'Any amount';
  const days = Number(settings.minOverdueDays) || 0;
  const groupsText = !settings.ledgerGroups.length
    ? 'All groups'
    : settings.ledgerGroups.length <= 2
      ? settings.ledgerGroups.join(', ')
      : `${settings.ledgerGroups.length} groups`;
  return [
    {
      title: 'Schedule',
      rows: [
        { label: 'Sync from Tally', value: `Every ${durationText(settings.syncIntervalMin)}` },
        { label: 'Same customer', value: `Every ${durationText(Math.round(settings.sendIntervalHours * 60))}` },
        { label: 'Send between', value: `${hourLabel(settings.sendFromHour)} – ${settings.sendToHour === 24 ? '24:00' : hourLabel(settings.sendToHour)}` },
        { label: 'Tally data', value: `${showDate(period.value.dateFrom)} to ${showDate(period.value.dateTo)}` },
      ],
    },
    {
      title: 'Who gets a reminder',
      rows: [
        { label: 'Overdue amount', value: amount },
        { label: 'Overdue by', value: days ? `${days} days or more` : 'Any overdue bill' },
        { label: 'Tally groups', value: groupsText, title: settings.ledgerGroups.join(', ') },
      ],
    },
    {
      title: 'Message & sending',
      rows: [
        { label: 'Message shows', value: settings.mode === 'ledger' ? 'Ledger-wise' : 'Bill-wise' },
        { label: 'Bill PDF', value: settings.attachPdf ? 'Attached' : 'Not attached' },
        { label: 'Message text', value: settings.messageTemplate.trim() ? 'Own text' : 'Standard' },
      ],
    },
  ];
});

const time = (ms) => (ms ? new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : 'Never');
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const day = (ms) => {
  if (ms === null || ms === undefined) return '—';
  const d = new Date(ms);
  return `${d.getUTCDate()}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()}`;
};
const overdueText = (days) => (days === null || days === undefined ? '—' : days > 0 ? `${days} days overdue` : days === 0 ? 'Due today' : `Due in ${-days} days`);
// ---------------------------------------------------------------- activity log
// Everything Outstanding Reminders did, newest first: Tally syncs (how long, how many
// customers), reminders sent / failed / skipped / waiting (time of Tally, PDF and WhatsApp)
// and each request sent to Tally. Live (every 2 s) while open.
const logOpen = ref(false);
const logRows = ref([]);
const logFilter = ref('all');
const logDetail = ref(null);
const logError = ref(null);
let logTimer = null;
const LOG_CLEARED_KEY = (id) => `wtc.or.logClearedAt.${id}`;
const logClearedAt = ref(0);
function readLogClearedAt() {
  try {
    logClearedAt.value = Number(localStorage.getItem(LOG_CLEARED_KEY(companyId.value))) || 0;
  } catch {
    logClearedAt.value = 0;
  }
}
async function loadLog() {
  if (!companyId.value) return;
  try {
    logRows.value = await api().activityLog(companyId.value);
    logError.value = null;
  } catch (error) {
    logError.value = error.message;
  }
}
function stopLogTimer() {
  clearInterval(logTimer);
  logTimer = null;
}
function toggleLog() {
  logOpen.value = !logOpen.value;
  stopLogTimer();
  if (logOpen.value) {
    readLogClearedAt();
    loadLog();
    logTimer = setInterval(loadLog, 2000);
  }
}
async function clearLog() {
  if (!await confirmBox('Clear the activity log? It starts empty from now. The reminder log is not changed.')) return;
  try {
    await api().clearActivity(companyId.value);
    logClearedAt.value = Date.now();
    try {
      localStorage.setItem(LOG_CLEARED_KEY(companyId.value), String(logClearedAt.value));
    } catch {
      // storage not available: cleared for this session only
    }
    logDetail.value = null;
    loadLog();
  } catch (error) {
    logError.value = error.message;
  }
}
const LOG_FILTERS = [
  { value: 'all', label: 'All' },
  { value: 'sync', label: 'Syncs' },
  { value: 'reminder', label: 'Reminders' },
  { value: 'tally', label: 'Tally requests' },
];
const SOURCE = { sync: 'Sync', reminder: 'Reminder', tally: 'Tally' };
const RESULT = { ok: 'OK', running: 'Running…', wait: 'Waiting', idle: 'Info', error: 'Failed', timeout: 'Timed out', 'tally-error': 'Tally error' };
const logVisible = computed(() => logRows.value.filter((r) => r.at >= logClearedAt.value));
const logShown = computed(() => (logFilter.value === 'all' ? logVisible.value : logVisible.value.filter((r) => r.source === logFilter.value)));
async function openLogRow(row) {
  if (logDetail.value?.key === row.key) {
    logDetail.value = null;
    return;
  }
  if (!row.ref || !row.hasBody) {
    logDetail.value = { key: row.key, row };
    return;
  }
  try {
    // Plain values: a Vue (reactive) object cannot cross the Electron bridge.
    const full = await api().activityEntry({ kind: row.ref.kind, id: row.ref.id });
    logDetail.value = { key: row.key, row, ...(full ?? { request: '', response: '(no longer kept)' }) };
  } catch (error) {
    logError.value = error.message;
  }
}
const size = (bytes) => (bytes === null || bytes === undefined ? '' : bytes < 1024 ? `${bytes} B` : bytes < 1048576 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1048576).toFixed(1)} MB`);
const copyText = (text) => navigator.clipboard?.writeText(text ?? '');
const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const took = (ms) => (ms === null || ms === undefined ? '—' : ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);
watch(companyId, () => {
  groupsError.value = '';
  logDetail.value = null;
  readLogClearedAt();
  if (logOpen.value) loadLog();
});
onBeforeUnmount(stopLogTimer);
</script>

<template>
  <header class="page-header">
    <div>
      <h1>Outstanding Reminders</h1>
      <p class="muted page-sub">Customers' pending bills in Tally → payment reminder on WhatsApp.</p>
    </div>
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
    <section class="card company" :class="{ off: !settings.enabled }">
      <header class="bar">
        <div class="bar__title">
          <h2>{{ company?.name }}</h2>
          <span class="muted small">
            <template v-if="companyNumber">Sends from <span class="mono">{{ numberLabel(companyNumber) }}</span></template>
            <router-link v-else to="/whatsapp" class="warn-link">No WhatsApp number – connect one</router-link>
            · Last sync: {{ time(syncState?.lastSyncAt) }}
          </span>
        </div>
        <button
          type="button"
          class="switch"
          :class="{ on: settings.enabled, pending: !settingsLoaded }"
          role="switch"
          :aria-checked="settings.enabled"
          :disabled="toggling"
          @click="toggleCompany"
        >
          <span class="switch__knob" />
          <span class="switch__text">{{ settings.enabled ? 'Company ON' : 'Company OFF' }}</span>
        </button>
      </header>

      <p v-if="settingsMsg" class="alert msg" :class="`alert--${settingsMsg.tone}`">
        {{ settingsMsg.text }}
        <button type="button" class="msg__close" aria-label="Close" @click="settingsMsg = null">×</button>
      </p>
      <p v-if="!companyNumber" class="note note--connect">
        <span>Connect a WhatsApp number for this company first.</span>
      </p>
      <p v-else-if="settingsLoaded && !settings.enabled" class="note note--connect">
        <span>OFF: nothing is synced from Tally and no reminder is sent for this company.</span>
      </p>

      <div class="settings-head">
        <div class="settings-head__title">
          <h3>Settings</h3>
          <span v-if="settings.testMode" class="badge badge--warn" title="Reminders go only to the test number">
            Test mode · {{ settings.testNumber || 'no test number' }}
          </span>
          <span v-else class="badge badge--ok" title="Reminders go to the customers">Live · to customers</span>
        </div>
        <button v-if="!editing" type="button" class="btn btn--small edit-btn" :disabled="!settingsLoaded" @click="startEdit">✎ Edit settings</button>
      </div>
      <div v-if="!editing" class="summary-grid">
        <section v-for="g in summary" :key="g.title" class="summary-col">
          <h4>{{ g.title }}</h4>
          <dl>
            <template v-for="r in g.rows" :key="r.label">
              <dt>{{ r.label }}</dt>
              <dd :title="r.title || null">{{ r.value }}</dd>
            </template>
          </dl>
        </section>
      </div>
      <template v-if="!editing">
        <p v-if="period.source === 'computer'" class="help warn view-note">
          Could not get today's date from the internet - this computer's date is used. Check that it is correct.
        </p>
        <p v-else-if="Math.abs(period.offsetMs ?? 0) > 86_400_000" class="help warn view-note">
          This computer's date is wrong - the internet date is used. Correct the date in Windows.
        </p>
        <p v-if="missingGroups.length" class="help warn view-note">Groups not in Tally any more: {{ missingGroups.join(', ') }}. Edit settings to remove them.</p>
      </template>

      <form v-if="editing" class="settings" @submit.prevent="saveForm">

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
              <span v-if="syncMinutesOf >= 1" class="help">= {{ syncMinutesOf }} minutes</span>
            </label>

            <div class="field">
              <span class="label">Tally data from</span>
              <span class="fixed-date" title="Always the current financial year">{{ showDate(period.dateFrom) }}</span>
            </div>
            <div class="field">
              <span class="label">to</span>
              <span class="fixed-date" title="Always the current financial year">{{ showDate(period.dateTo) }}</span>
            </div>

            <div class="field">
              <span class="label">Remind the same customer every</span>
              <span class="unit-row">
                <input v-model.number="sendDays" type="number" min="0.001" max="30" step="any" class="num" required aria-label="Days" />
                <span>days</span>
              </span>
              <span v-if="sendMinutesOf >= 1" class="help">= {{ minutesText(sendMinutesOf) }}</span>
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
            </div>
          </div>
          <p class="help">
            Always the current financial year, whatever period is open in Tally. It moves to the next year by
            itself on 1 April. Bills still pending from earlier years come in as the opening balance.
          </p>
          <p v-if="period.source === 'computer'" class="help warn">
            Could not get today's date from the internet - this computer's date is used. Check that it is correct.
          </p>
          <p v-else-if="Math.abs(period.offsetMs ?? 0) > 86_400_000" class="help warn">
            This computer's date is wrong - the internet date is used. Correct the date in Windows.
          </p>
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
              <span class="help" :class="{ warn: amountRule.warn }">{{ amountRule.text }}</span>
            </label>

            <label class="field">
              <span class="label">Bills overdue by at least</span>
              <span class="unit-row">
                <input v-model.number="settings.minOverdueDays" type="number" min="0" max="3650" class="num" required />
                <span>days</span>
              </span>
              <span class="help">{{ daysRule }}</span>
            </label>
          </div>

          <div class="field groups-field">
            <span class="label">Tally groups</span>
            <div class="choices">
              <label class="choice" :class="{ on: groupMode === 'all' }">
                <input type="radio" :checked="groupMode === 'all'" @change="setGroupMode('all')" />
                <span><strong>All groups</strong><span class="help block">Every customer under Sundry Debtors</span></span>
              </label>
              <label class="choice" :class="{ on: groupMode === 'some' }">
                <input type="radio" :checked="groupMode === 'some'" @change="setGroupMode('some')" />
                <span><strong>Only selected groups</strong><span class="help block">Reminders go only to customers of these groups</span></span>
              </label>
            </div>
            <template v-if="groupMode === 'some'">
              <div class="groups-bar">
                <span v-if="groupsLoading" class="help">Loading the groups from Tally…</span>
                <span v-else-if="groupsError" class="help warn">Groups not read from Tally: {{ groupsError }}{{ groups.length ? ' Showing the groups read earlier.' : '' }}</span>
                <button type="button" class="link" :disabled="groupsLoading" title="Read the groups from Tally again (no sync, no reminder)" @click="loadGroups">↻ Groups</button>
              </div>
              <p v-if="!groups.length && !groupsLoading" class="help">No groups yet. Open the company in Tally, then click <strong>↻ Groups</strong>.</p>
              <div v-else-if="groups.length" class="group-list">
                <label
                  v-for="g in groups"
                  :key="g.name"
                  class="group-item"
                  :class="{ on: groupChosen(g.name) || groupImplied(g) }"
                  :style="{ paddingLeft: `${10 + g.depth * 20}px` }"
                >
                  <input
                    type="checkbox"
                    :checked="groupChosen(g.name) || groupImplied(g)"
                    :disabled="groupImplied(g)"
                    @change="toggleGroup(g.name, $event.target.checked)"
                  />
                  <span>{{ g.name }}</span>
                  <span class="muted small">{{ g.customers ? `${g.customers} owe` : '' }}</span>
                </label>
              </div>
              <span v-if="groups.length && !settings.ledgerGroups.length" class="help warn">Tick at least one group. Until then reminders go to all groups.</span>
              <span v-if="missingGroups.length" class="help warn">Not in Tally any more: {{ missingGroups.join(', ') }}. <button type="button" class="link" @click="settings.ledgerGroups = settings.ledgerGroups.filter((g) => !missingGroups.includes(g))">Remove</button></span>
              <span v-if="groups.length" class="help">A ticked group includes its sub-groups.</span>
            </template>
          </div>
        </fieldset>

        <!-- Message -->
        <fieldset class="group">
          <legend>Message &amp; sending</legend>
          <div class="field">
              <span class="label">Message shows</span>
              <div class="choices">
                <label class="choice" :class="{ on: settings.mode === 'billwise' }">
                  <input v-model="settings.mode" type="radio" value="billwise" />
                  <span><strong>Bill-wise</strong><span class="help block">Each overdue bill with its details</span></span>
                </label>
                <label class="choice" :class="{ on: settings.mode === 'ledger' }">
                  <input v-model="settings.mode" type="radio" value="ledger" />
                  <span><strong>Ledger-wise</strong><span class="help block">Ledger balance with overdue entries</span></span>
                </label>
              </div>
              <label v-if="settings.mode === 'ledger'" class="check pdf-check">
                <input v-model="settings.attachPdf" type="checkbox" />
                <span><strong>Attach bill PDF</strong> — Tally print of each overdue bill</span>
              </label>
              <label v-if="settings.mode === 'billwise'" class="check pdf-check">
                <input v-model="settings.attachPdf" type="checkbox" />
                <span><strong>Attach bill PDF</strong> — due bills in one PDF (up to 10)</span>
              </label>
          </div>

          <div class="test-box" :class="{ on: settings.testMode }">
            <label class="check">
              <input v-model="settings.testMode" type="checkbox" />
              <span><strong>Test mode</strong> — send reminders only to my test number</span>
            </label>
            <label v-if="settings.testMode" class="unit-row">
              <span>Test number</span>
              <input v-model="settings.testNumber" type="tel" placeholder="+91 98765 43210" class="tel" />
            </label>
          </div>

          <label class="field">
            <span class="label">Message text (optional)</span>
            <textarea
              v-model="settings.messageTemplate"
              rows="7"
              maxlength="1000"
              placeholder="Dear {party},&#10;&#10;This is a payment reminder from *{company}*.&#10;&#10;{bills}&#10;&#10;*Total due: {amount}*&#10;&#10;Kindly arrange the payment at the earliest.&#10;Please ignore if already paid."
            ></textarea>
            <span class="help">Empty = standard message · {party} {company} {amount} {total} {days} {count} {bills} · *bold*</span>
          </label>
        </fieldset>

        <div class="form-foot">
          <span v-if="dirty" class="unsaved">● Unsaved changes</span>
          <span class="spacer"></span>
          <button class="btn" type="button" :disabled="saving" @click="cancelEdit">Cancel</button>
          <button class="btn btn--primary" type="submit" :disabled="saving || !dirty">{{ saving ? 'Saving…' : 'Save settings' }}</button>
        </div>
      </form>

      <div class="view-foot">
        <span><span class="muted">Last reminder sent</span> {{ time(syncState?.lastSendAt) }}</span>
        <span v-if="syncState?.sendNote" class="muted">{{ syncState.sendNote }}</span>
      </div>
      <p v-if="syncState?.lastError" class="alert alert--bad view-error">Last sync problem: {{ syncState.lastError }}</p>
    </section>

    <!-- ============================== CUSTOMERS ============================== -->
    <section class="card">
      <div class="head">
        <h2>Customers with outstanding · {{ company?.name }}</h2>
        <button type="button" class="btn" :disabled="syncing" @click="syncNow">{{ syncing ? 'Syncing (Action Queue)…' : 'Sync now' }}</button>
      </div>
      <p v-if="previewMsg" class="alert" :class="`alert--${previewMsg.tone}`">{{ previewMsg.text }}</p>

      <div v-if="preview?.summary?.customers" class="stats">
        <div><span class="stat">{{ preview.summary.customers }}</span><span class="sub">customers owe</span></div>
        <div><span class="stat">{{ money(preview.summary.total) }}</span><span class="sub">total outstanding</span></div>
        <div><span class="stat ok">{{ preview.summary.qualifying }}</span><span class="sub">match the settings</span></div>
        <div><span class="stat">{{ money(preview.summary.qualifyingAmount) }}</span><span class="sub">overdue (matching)</span></div>
        <div><span class="stat" :class="{ warn: preview.summary.noMobile }">{{ preview.summary.noMobile }}</span><span class="sub">no mobile in ledger</span></div>
      </div>

      <div v-if="preview?.rows?.length" class="list-tools">
        <label class="check show-all">
          <input v-model="showAll" type="checkbox" />
          <span>Show all customers with outstanding (not only those who get a reminder)</span>
        </label>
        <select v-if="groups.length" v-model="groupView" aria-label="Group">
          <option value="">All groups</option>
          <option v-for="g in groups" :key="g.name" :value="g.name">{{ '  '.repeat(g.depth) + g.name }}</option>
        </select>
      </div>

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
                <td><strong>{{ r.ledger }}</strong><div v-if="r.group" class="sub">{{ r.group }}</div></td>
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

    <!-- ============================== ACTIVITY LOG ============================== -->
    <section class="card log-card">
      <div class="head">
        <button type="button" class="log-toggle" :aria-expanded="logOpen" @click="toggleLog">
          <svg class="log-toggle__chevron" :class="{ open: logOpen }" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg>
          <h2>Activity log · {{ company?.name }}</h2>
        </button>
        <span v-if="logOpen" class="log-actions">
          <span class="muted small">Live · {{ logShown.length }} entr{{ logShown.length === 1 ? 'y' : 'ies' }}</span>
          <button type="button" class="btn btn--sm btn--danger-line" :disabled="!logVisible.length" @click="clearLog">Clear logs</button>
        </span>
      </div>
      <p class="muted small">Tally syncs and how long they took, reminders sent / failed / skipped, and each request to Tally. Click a row for details.</p>

      <template v-if="logOpen">
        <div class="log-filters">
          <button
            v-for="f in LOG_FILTERS"
            :key="f.value"
            type="button"
            class="log-chip"
            :class="{ on: logFilter === f.value }"
            @click="logFilter = f.value"
          >
            {{ f.label }}
          </button>
        </div>
        <p v-if="logError" class="alert alert--bad">{{ logError }}</p>
        <p v-if="!logShown.length" class="muted small">Nothing yet. Click Sync now, or wait for the next scheduled sync.</p>
        <div v-else class="table-wrap">
          <table class="table log-table">
            <thead>
              <tr>
                <th>Time</th>
                <th>What happened</th>
                <th>Took</th>
                <th>Result</th>
              </tr>
            </thead>
            <tbody>
              <template v-for="row in logShown" :key="row.key">
                <tr class="log-row" :class="{ open: logDetail?.key === row.key }" @click="openLogRow(row)">
                  <td class="mono">{{ clock(row.at) }}<div class="muted small">{{ new Date(row.at).toLocaleDateString() }}</div></td>
                  <td>
                    <span class="log-src" :class="`log-src--${row.source}`">{{ SOURCE[row.source] ?? row.source }}</span>
                    <strong>{{ row.title }}</strong>
                    <div class="muted small log-lines" :class="{ mono: row.source === 'tally' }">{{ row.detail }}</div>
                  </td>
                  <td class="mono" :class="{ slow: row.ms >= 10000 }">{{ took(row.ms) }}</td>
                  <td>
                    <span class="log-badge" :class="`log-badge--${row.status}`">{{ RESULT[row.status] ?? row.status }}</span>
                    <div v-if="row.result || row.bytes" class="muted small">{{ row.result }}<template v-if="row.bytes !== null && row.bytes !== undefined"> · {{ size(row.bytes) }}</template></div>
                  </td>
                </tr>

                <!-- details -->
                <tr v-if="logDetail?.key === row.key" class="log-detail">
                  <td colspan="4">
                    <div class="log-meta">
                      <span><span class="muted">When:</span> {{ new Date(row.at).toLocaleString() }}</span>
                      <template v-if="row.source === 'tally'">
                        <span v-if="logDetail.url"><span class="muted">Address:</span> <span class="mono">{{ logDetail.url }}</span></span>
                        <span v-if="logDetail.company"><span class="muted">Company:</span> {{ logDetail.company }}</span>
                        <span v-if="logDetail.filter"><span class="muted">Filter:</span> <span class="mono">{{ logDetail.filter }}</span></span>
                      </template>
                    </div>
                    <div v-if="row.source === 'tally' && row.hasBody" class="log-xml">
                      <div>
                        <div class="log-xml__head">
                          <strong>Request sent to Tally</strong>
                          <button type="button" class="btn btn--sm btn--link" @click.stop="copyText(logDetail.request)">Copy</button>
                        </div>
                        <pre>{{ logDetail.request || '(no body: a plain check that Tally is running)' }}</pre>
                      </div>
                      <div>
                        <div class="log-xml__head">
                          <strong>Tally's answer</strong>
                          <button type="button" class="btn btn--sm btn--link" @click.stop="copyText(logDetail.response)">Copy</button>
                        </div>
                        <pre>{{ logDetail.response || logDetail.error || (row.status === 'running' ? 'Waiting…' : '(nothing)') }}</pre>
                      </div>
                    </div>
                    <template v-else>
                      <pre v-if="row.detail" class="log-text">{{ row.detail }}</pre>
                      <template v-if="row.hasBody && logDetail.response">
                        <div class="log-xml__head">
                          <strong>Message sent</strong>
                          <button type="button" class="btn btn--sm btn--link" @click.stop="copyText(logDetail.response)">Copy</button>
                        </div>
                        <pre class="log-text">{{ logDetail.response }}</pre>
                      </template>
                      <p v-if="!row.detail && !row.hasBody" class="muted small">No text.</p>
                    </template>
                  </td>
                </tr>
              </template>
            </tbody>
          </table>
        </div>
      </template>
    </section>
  </template>
</template>

<style scoped>
/* ---- Tally groups */
.groups-field {
  margin-top: 14px;
}
.groups-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 6px;
}
.groups-bar .link {
  margin-left: auto;
}
.group-list {
  display: flex;
  flex-direction: column;
  max-height: 260px;
  overflow-y: auto;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--surface);
  padding: 4px 0;
}
.group-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  font-size: 13.5px;
  cursor: pointer;
}
.group-item:hover {
  background: var(--bg);
}
.group-item.on span:first-of-type {
  font-weight: 600;
}
.group-item input {
  accent-color: var(--accent);
}
.group-item .small {
  margin-left: auto;
}
.list-tools {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
/* ---- activity log (as in Voucher with AI) */
.card.log-card {
  padding: 18px 22px;
}
.log-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border: 0;
  background: none;
  padding: 0;
  cursor: pointer;
  color: inherit;
  font: inherit;
}
.log-toggle h2 {
  margin: 0;
}
.log-toggle__chevron {
  width: 16px;
  height: 16px;
  fill: none;
  stroke: currentColor;
  stroke-width: 2.2;
  transition: transform 0.15s;
}
.log-toggle__chevron.open {
  transform: rotate(90deg);
}
.log-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}
.btn--danger-line {
  border-color: var(--bad);
  color: var(--bad);
  background: transparent;
}
.btn--danger-line:not(:disabled):hover {
  background: var(--bad-bg, #fdecec);
}
.log-filters {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin: 6px 0 10px;
}
.log-chip {
  border: 1px solid var(--line);
  background: var(--surface);
  border-radius: 999px;
  padding: 4px 12px;
  font: inherit;
  font-size: 12.5px;
  color: var(--muted);
  cursor: pointer;
}
.log-chip.on {
  background: var(--accent);
  border-color: var(--accent);
  color: #fff;
  font-weight: 600;
}
.log-src {
  display: inline-block;
  margin-right: 6px;
  padding: 0 6px;
  border-radius: 4px;
  font-size: 10.5px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.03em;
  background: var(--idle-bg);
  color: var(--muted);
  vertical-align: 1px;
}
.log-src--tally {
  background: #e8effa;
  color: #2a67b1;
}
.log-src--sync {
  background: var(--ok-bg);
  color: var(--ok);
}
.log-src--reminder {
  background: #fff4e0;
  color: #9a5b00;
}
.log-text {
  margin: 0;
  padding: 10px;
  max-height: 240px;
  overflow: auto;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--surface);
  font-size: 12px;
  white-space: pre-wrap;
}
.log-table td {
  vertical-align: top;
}
.log-row {
  cursor: pointer;
}
.log-row:hover td,
.log-row.open td {
  background: var(--idle-bg);
}
.log-table .slow {
  color: var(--bad);
  font-weight: 700;
}
.log-badge {
  display: inline-block;
  padding: 1px 8px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 700;
  background: var(--idle-bg);
  color: var(--muted);
}
.log-badge--ok {
  background: var(--ok-bg);
  color: var(--ok);
}
.log-badge--wait,
.log-badge--running {
  background: #fff4e0;
  color: #9a5b00;
}
.log-badge--error,
.log-badge--timeout,
.log-badge--tally-error {
  background: var(--bad-bg, #fdecec);
  color: var(--bad);
}
.log-detail td {
  background: var(--bg);
}
.log-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 18px;
  font-size: 12.5px;
  margin-bottom: 8px;
}
.log-xml {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}
.log-xml__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12.5px;
  margin-bottom: 4px;
}
.log-xml pre {
  margin: 0;
  max-height: 320px;
  overflow: auto;
  padding: 10px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--surface);
  font-size: 11.5px;
  line-height: 1.45;
  white-space: pre-wrap;
  word-break: break-all;
}
@media (max-width: 800px) {
  .log-xml {
    grid-template-columns: 1fr;
  }
}
.btn--link {
  border-color: transparent;
  background: transparent;
  color: var(--muted);
  padding-left: 6px;
  padding-right: 6px;
}
.btn--link:not(:disabled):hover {
  color: var(--fg);
  text-decoration: underline;
}
.btn--link:disabled {
  background: transparent;
  border-color: transparent;
}
.log-lines {
  white-space: pre-line;
}
/* ---- company dropdown */
.company-pick {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 16px;
}
.company-pick label {
  font-weight: 600;
  font-size: 13px;
}
/* Same look as Voucher with AI */
.company-pick select {
  font: inherit;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--bg);
  color: var(--fg);
}
/* ---- settings layout */
.settings {
  display: grid;
  gap: 16px;
  margin-top: 6px;
}
.page-sub {
  margin: 2px 0 0;
  font-size: 13px;
}
/* ---- company card: title bar with the ON/OFF switch (as in Master with AI) */
.card.company {
  padding: 0;
  overflow: hidden;
}
.card.company .settings {
  margin-top: 0;
  padding: 16px 20px 20px;
}
.bar {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 14px 20px;
  border-bottom: 1px solid var(--line);
  flex-wrap: wrap;
}
.bar__title {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
.bar__title h2 {
  margin: 0;
  font-size: 15px;
}
.warn-link {
  color: var(--warn);
  font-weight: 600;
}
.switch {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  border: 1px solid var(--line);
  background: var(--idle-bg);
  border-radius: 999px;
  padding: 3px 12px 3px 3px;
  cursor: pointer;
  font: inherit;
  font-size: 12.5px;
  font-weight: 700;
  color: var(--muted);
}
.switch:disabled {
  opacity: 0.6;
  cursor: default;
}
.switch__knob {
  width: 20px;
  height: 20px;
  border-radius: 50%;
  background: var(--surface);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.2);
  transition: transform 0.15s;
}
.switch.pending {
  visibility: hidden;
}
.switch.on {
  background: var(--accent);
  border-color: var(--accent);
  color: #fff;
}
.msg {
  margin: 16px 20px 0;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 16px;
  font-size: 12.5px;
  line-height: 1.4;
  border: 1px solid color-mix(in srgb, currentColor 20%, transparent);
  border-radius: 10px;
}
.msg__close {
  margin-left: auto;
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: none;
  color: inherit;
  font-size: 16px;
  line-height: 1;
  cursor: pointer;
}
.msg__close:hover {
  background: color-mix(in srgb, currentColor 12%, transparent);
}
.note--connect {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 16px 20px 0;
  padding: 12px 16px;
  font-size: 12.5px;
  line-height: 1.4;
  color: var(--warn);
  background: var(--warn-bg);
  border: 1px solid color-mix(in srgb, var(--warn) 25%, transparent);
  border-radius: 10px;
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
.fixed-date {
  display: block;
  padding: 9px 12px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--idle-bg);
  color: var(--muted);
  font-size: 14px;
  cursor: default;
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
/* ---- settings: summary view and edit form (as in the Action Queue) */
.settings-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 20px 0;
}
.settings-head__title {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.settings-head h3 {
  margin: 0;
  font-size: 14px;
}
.badge {
  font-size: 11.5px;
  font-weight: 600;
  padding: 2px 9px;
  border-radius: 999px;
  border: 1px solid;
  white-space: nowrap;
}
.badge--warn {
  background: #fff7e6;
  border-color: #f3d19e;
  color: #8a5a00;
}
.badge--ok {
  background: #e9f7ef;
  border-color: #b7e1c7;
  color: #146c3b;
}
.edit-btn {
  white-space: nowrap;
  flex-shrink: 0;
}
.summary-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(230px, 1fr));
  gap: 12px;
  padding: 12px 20px 4px;
}
.summary-col {
  border: 1px solid var(--line);
  border-radius: 10px;
  padding: 10px 14px 12px;
  background: var(--bg);
}
.summary-col h4 {
  margin: 0 0 8px;
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--muted, #6b7280);
}
.summary-col dl {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 6px 12px;
  margin: 0;
  font-size: 13px;
}
.summary-col dt {
  color: var(--muted, #6b7280);
}
.summary-col dd {
  margin: 0;
  font-weight: 600;
  text-align: right;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.view-note {
  margin: 6px 20px 0;
}
.view-foot {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 18px;
  margin: 12px 20px 0;
  padding: 10px 0 14px;
  border-top: 1px solid var(--line);
  font-size: 12.5px;
}
.view-error {
  margin: 0 20px 16px;
}
.form-foot {
  display: flex;
  align-items: center;
  gap: 10px;
  padding-top: 4px;
}
.form-foot .spacer {
  flex: 1;
}
.unsaved {
  color: var(--warn);
  font-size: 12.5px;
  font-weight: 600;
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
.card.empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 14px;
  padding: 36px 24px;
  text-align: center;
  overflow: visible;
}
.card.empty p {
  margin: 0;
  font-size: 14px;
  color: var(--muted);
}
.card.empty .btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 9px 20px;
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
