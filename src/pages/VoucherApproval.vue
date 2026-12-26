<script setup>
import { confirmBox } from '../utils/confirmBox.js';
import { computed, onBeforeUnmount, reactive, ref, toRef, watch } from 'vue';
import { useStatusStore } from '../stores/status.js';
import { useSelectionStore } from '../stores/selection.js';

const api = () => window.connector.va;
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
// One WhatsApp number per company: approvals are always sent from it (same choice as the
// app: a linked number first, in the order they were added).
const companyNumber = computed(() => numbers.value.find((a) => a.phoneNumber) ?? numbers.value[0] ?? null);

// ---------------------------------------------------------------- settings

const settings = reactive({
  enabled: false,
  syncIntervalMin: 5,
});
// The vouchers' dates read from Tally: always the current financial year (from the app,
// YYYYMMDD) - shown only, it moves on by itself on 1 April.
const defaultRange = ref({ dateFrom: null, dateTo: null });
const showDate = (ymd) => (/^\d{8}$/.test(ymd ?? '') ? `${ymd.slice(6, 8)}-${ymd.slice(4, 6)}-${ymd.slice(0, 4)}` : '—');
const syncState = ref(null);
// Scan progress per voucher type of the current rules: [{ voucherType, lastAlterId, lastSyncAt, lastFound, lastError }]
const typeSync = ref([]);
// Shown next to "Scan now": how far the voucher types of the CURRENT rules were read (the
// highest of them). Not the company-wide number, which also counts types of rules removed
// since - that looked as if other voucher types were still scanned.
const scannedUpTo = computed(() => (typeSync.value.length ? Math.max(...typeSync.value.map((t) => Number(t.lastAlterId) || 0)) : null));
const postingPaused = ref(null);
const resuming = ref(false);
async function resumePosting() {
  if (!await confirmBox('Did you delete the extra voucher(s) in the Day Book? Approved vouchers will now be made Regular in Tally.')) return;
  resuming.value = true;
  try {
    const s = await api().resumePosting(companyId.value);
    postingPaused.value = null;
    settingsMsg.value = { tone: 'ok', text: `Posting resumed. Approved vouchers${s.unblocked ? ` (and ${s.unblocked} failed one(s))` : ''} are updated in Tally at the next scan.` };
  } catch (error) {
    settingsMsg.value = { tone: 'bad', text: error.message };
  } finally {
    resuming.value = false;
  }
}
const settingsMsg = ref(null);
const savingSettings = ref(false);

// Add-on: edit one voucher type's "Scanned up to AlterID" (the next scan reads after it).
const scanEdit = ref({ type: null, value: '', busy: false });
const scanEditMsg = ref(null);
const scanEditRow = computed(() => typeSync.value.find((t) => t.voucherType === scanEdit.value.type) ?? null);
const scanEditNumber = computed(() => Number(String(scanEdit.value.value).trim()));
const scanEditWarning = computed(() => {
  const t = scanEditRow.value;
  const n = scanEditNumber.value;
  if (!t || !Number.isInteger(n) || n < 1) return null;
  if (n > t.lastAlterId) return { tone: 'bad', text: `Vouchers with AlterID ${t.lastAlterId + 1} to ${n} will be skipped (never read).` };
  if (n < t.lastAlterId) {
    return { tone: 'warn', text: `The next scan reads this type again after AlterID ${n}. Vouchers that already have an approval are skipped (no second message).` };
  }
  return null;
});
function startScanEdit(t) {
  scanEdit.value = { type: t.voucherType, value: String(t.lastAlterId || ''), busy: false };
  scanEditMsg.value = null;
}
function cancelScanEdit() {
  scanEdit.value = { type: null, value: '', busy: false };
}
async function saveScanEdit() {
  const t = scanEditRow.value;
  const n = scanEditNumber.value;
  if (!t) return;
  if (!Number.isInteger(n) || n < 1) {
    scanEditMsg.value = { tone: 'bad', text: 'AlterID must be a whole number of 1 or more.' };
    return;
  }
  if (n > t.lastAlterId && !await confirmBox(`${t.voucherType}: vouchers with AlterID ${t.lastAlterId + 1} to ${n} will never be read. Continue?`)) return;
  scanEdit.value.busy = true;
  try {
    const s = await api().setScanFrom(companyId.value, t.voucherType, n);
    // Only the scan table (unsaved edits of the other settings are kept).
    typeSync.value = s.typeSync ?? [];
    syncState.value = s.syncState;
    scanEditMsg.value = { tone: 'ok', text: `${t.voucherType}: the next scan starts after AlterID ${n}.` };
    cancelScanEdit();
  } catch (error) {
    scanEditMsg.value = { tone: 'bad', text: error.message };
    scanEdit.value.busy = false;
  }
}

// The settings as last saved (the ON/OFF switch saves only ON/OFF, not unsaved edits).
let savedSettings = null;
function applySettings(s) {
  savedSettings = s;
  Object.assign(settings, {
    enabled: s.enabled,
    syncIntervalMin: s.syncIntervalMin,
  });
  if (s.defaultRange) defaultRange.value = s.defaultRange;
  postingPaused.value = s.postingPaused ? s.postingPausedReason || 'Posting to Tally is paused.' : null;
  syncState.value = s.syncState;
  typeSync.value = s.typeSync ?? [];
}

async function loadSettings() {
  settingsMsg.value = null;
  try {
    applySettings(await api().getSettings(companyId.value));
  } catch (error) {
    settingsMsg.value = { tone: 'bad', text: error.message };
  }
}

// Saved by itself as soon as a setting is changed (no Save button).
const saveState = ref(''); // '' | 'saving' | 'saved'
let savedTimer = null;
async function saveSettings() {
  const n = Number(settings.syncIntervalMin);
  if (!Number.isInteger(n) || n < 1 || n > 1440) {
    settingsMsg.value = { tone: 'bad', text: 'Scan interval must be a whole number of minutes from 1 to 1440.' };
    return;
  }
  savingSettings.value = true;
  saveState.value = 'saving';
  settingsMsg.value = null;
  clearTimeout(savedTimer);
  try {
    // Plain copy: reactive objects cannot cross the Electron bridge. No dates are saved
    // (always the current financial year); an old saved range is cleared.
    applySettings(await api().saveSettings(companyId.value, { ...settings, dateFrom: '', dateTo: '' }));
    saveState.value = 'saved';
    savedTimer = setTimeout(() => (saveState.value = ''), 2500);
  } catch (error) {
    saveState.value = '';
    settingsMsg.value = { tone: 'bad', text: error.message };
  } finally {
    savingSettings.value = false;
  }
}

// ON / OFF for this company: saved at once (like Master with AI).
const toggling = ref(false);
async function toggleEnabled() {
  const on = !settings.enabled;
  if (!on && !await confirmBox(`Turn Voucher Approval OFF for ${company.value?.name ?? 'this company'}? Tally will not be scanned and no approval is sent until it is on again.`)) return;
  toggling.value = true;
  settingsMsg.value = null;
  try {
    // Only ON/OFF changes: the other settings are sent as last saved.
    const saved = savedSettings
      ? { syncIntervalMin: savedSettings.syncIntervalMin, dateFrom: '', dateTo: '' }
      : { syncIntervalMin: settings.syncIntervalMin, dateFrom: '', dateTo: '' };
    applySettings(await api().saveSettings(companyId.value, { ...saved, enabled: on }));
    settingsMsg.value = { tone: 'ok', text: on ? 'Voucher Approval is ON for this company.' : 'Voucher Approval is OFF for this company.' };
  } catch (error) {
    settingsMsg.value = { tone: 'bad', text: error.message };
  } finally {
    toggling.value = false;
  }
}

// ---------------------------------------------------------------- activity log
// One timeline of everything Voucher Approval did: its requests to Tally (kept in memory by
// the app) and each approval's activity - sent on WhatsApp, reminders, YES / NO replies,
// posted to Tally, cancelled ... (saved in the database). Newest first.
const logOpen = ref(false);
const tallyLog = ref([]);
const activity = ref([]);
const logFilter = ref('all'); // all | tally | whatsapp | posting | approval
const logDetail = ref(null); // the opened row (Tally: with its request / response XML)
const logError = ref(null);
let logTimer = null;
async function loadTallyLog() {
  if (!companyId.value) return;
  try {
    const [t, a] = await Promise.all([api().tallyLog(companyId.value), api().activityLog(companyId.value)]);
    tallyLog.value = t;
    activity.value = a;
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
    readClearedAt();
    loadTallyLog();
    logTimer = setInterval(loadTallyLog, 2000); // live while the log is open
  }
}
// What each approval activity means: title, group (for the filter) and result tone.
const ACTIVITY = {
  SENT: { title: 'WhatsApp: approval sent', group: 'whatsapp', tone: 'ok', label: 'Sent' },
  REMINDER: { title: 'WhatsApp: reminder sent', group: 'whatsapp', tone: 'ok', label: 'Sent' },
  YES: { title: 'WhatsApp reply: YES (approved)', group: 'whatsapp', tone: 'ok', label: 'Approved' },
  NO: { title: 'WhatsApp reply: NO (rejected)', group: 'whatsapp', tone: 'bad', label: 'Rejected' },
  IGNORED_REPLY: { title: 'WhatsApp reply not used', group: 'whatsapp', tone: 'idle', label: 'Ignored' },
  POSTED: { title: 'Tally: voucher made Regular', group: 'posting', tone: 'ok', label: 'Posted' },
  POST_FAILED: { title: 'Tally: could not make the voucher Regular', group: 'posting', tone: 'bad', label: 'Failed' },
  NARRATION: { title: 'Tally: narration written', group: 'posting', tone: 'ok', label: 'Done' },
  PDF: { title: 'Voucher print made (PDF)', group: 'approval', tone: 'ok', label: 'Done' },
  NO_RULE: { title: 'No rule for this voucher - not sent', group: 'approval', tone: 'bad', label: 'No rule' },
  CANCELLED: { title: 'Approval cancelled', group: 'approval', tone: 'idle', label: 'Cancelled' },
  DRY_RUN: { title: 'Dry run', group: 'approval', tone: 'idle', label: 'Dry run' },
};
const LEVEL = { checker: 'Checker', approver: 'Approver', system: '' };
const plusNo = (n) => (n ? `+${String(n).replace(/^\+/, '')}` : '');
// "Clear logs": the log starts empty again from now. Tally requests are removed from memory;
// the approvals' activity is only hidden from this screen (the app still needs it to match
// replies and send reminders), so nothing about the approvals changes. Remembered per company.
const CLEARED_KEY = (id) => `wtc.va.logClearedAt.${id}`;
const clearedAt = ref(0);
function readClearedAt() {
  try {
    clearedAt.value = Number(localStorage.getItem(CLEARED_KEY(companyId.value))) || 0;
  } catch {
    clearedAt.value = 0;
  }
}
async function clearLogs() {
  if (!await confirmBox('Clear the activity log? It starts empty from now. Approvals are not changed.')) return;
  try {
    await api().clearTallyLog();
    clearedAt.value = Date.now();
    try {
      localStorage.setItem(CLEARED_KEY(companyId.value), String(clearedAt.value));
    } catch {
      // storage not available: cleared for this session only
    }
    logDetail.value = null;
    loadTallyLog();
  } catch (error) {
    logError.value = error.message;
  }
}
// Both kinds in one list, newest first.
const timeline = computed(() => {
  const rows = [
    ...tallyLog.value.map((e) => ({ key: `t${e.id}`, kind: 'tally', group: 'tally', at: e.at, entry: e })),
    ...activity.value.map((e) => {
      const info = ACTIVITY[e.action] ?? { title: e.action, group: 'approval', tone: 'idle', label: e.action };
      return { key: `a${e.id}`, kind: 'activity', group: info.group, at: e.createdAt, entry: e, info };
    }),
  ];
  return rows.filter((r) => r.at >= clearedAt.value).sort((a, b) => b.at - a.at);
});
const shownLog = computed(() => (logFilter.value === 'all' ? timeline.value : timeline.value.filter((r) => r.group === logFilter.value)));
const LOG_FILTERS = [
  { value: 'all', label: 'All' },
  { value: 'tally', label: 'Tally requests' },
  { value: 'whatsapp', label: 'WhatsApp' },
  { value: 'posting', label: 'Posting to Tally' },
  { value: 'approval', label: 'Approvals' },
];
async function openLogEntry(row) {
  if (logDetail.value?.key === row.key) {
    logDetail.value = null;
    return;
  }
  if (row.kind === 'activity') {
    logDetail.value = { key: row.key, ...row.entry };
    return;
  }
  try {
    const full = (await api().tallyLogEntry(row.entry.id)) ?? { ...row.entry, request: '', response: '(no longer kept)' };
    logDetail.value = { key: row.key, ...full };
  } catch (error) {
    logError.value = error.message;
  }
}
function copyText(text) {
  navigator.clipboard?.writeText(text ?? '');
}
const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const took = (ms) => (ms === null || ms === undefined ? '…' : ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);
const size = (bytes) => (bytes === null || bytes === undefined ? '' : bytes < 1024 ? `${bytes} B` : bytes < 1048576 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1048576).toFixed(1)} MB`);
const RESULT = { ok: 'OK', running: 'Waiting…', timeout: 'Timed out', error: 'Failed', 'tally-error': 'Tally error' };
watch(companyId, () => {
  logDetail.value = null;
  readClearedAt();
  if (logOpen.value) loadTallyLog();
});
onBeforeUnmount(stopLogTimer);

const DEFAULT_MESSAGE = 'Approval needed ({level})\nID: {id}\nPlease reply with YES or NO for approval.';
// "Sent from" of a rule.
const senderText = (id) => {
  if (!id) return 'Not set';
  const own = numbers.value.find((a) => a.id === id);
  return own ? numberLabel(own) : 'Removed number';
};
// One "+" in front of a number, whether it was saved with "+" or without.
const plus = (n) => (n ? `+${String(n).replace(/^\+/, '')}` : '');
const hoursText = (h) => (h > 0 ? `Reminder after ${h} h` : 'No reminder');
const numberLabel = (a) => `${a.phoneNumber || a.label}${a.status === 'connected' ? '' : ' (not connected)'}`;

// ---------------------------------------------------------------- rules

const rules = ref([]);
const voucherTypes = ref([]);
const typesError = ref(null);
const groups = ref(null); // null = not loaded
const groupsError = ref(null);
const rulesMsg = ref(null);
const editing = ref(false);
const savingRule = ref(false);

// Max amount 0 = no upper limit (the app saves it as a very large amount).
const NO_LIMIT = 1_000_000_000_000;
const isNoLimit = (v) => Number(v) >= NO_LIMIT;

const emptyRule = () => ({
  id: '',
  voucherType: '',
  minAmount: '0',
  amountLimit: '0', // 0 = every amount
  checkerType: 'none',
  checkerValue: '',
  checkerName: '',
  approverType: 'number',
  approverValue: '',
  approverName: '',
  // Automatic: the company's WhatsApp number.
  senderSessionId: companyNumber.value?.id ?? '',
  messageTemplate: '',
  reminderHours: 0,
});
const form = reactive(emptyRule());

// Message text check (the same rules as the app checks on Save): only known
// placeholders, every { closed, and {id} present. Empty = the standard message.
const PLACEHOLDERS = ['level', 'id', 'voucher_id', 'type', 'number', 'date', 'party', 'amount'];
const templateError = computed(() => {
  const t = String(form.messageTemplate ?? '').trim();
  if (!t) return null;
  const tokens = t.match(/\{[^{}]*\}/g) ?? [];
  if (/[{}]/.test(t.replace(/\{[^{}]*\}/g, ''))) return 'A { or } is not closed.';
  const unknown = [...new Set(tokens.filter((tok) => !PLACEHOLDERS.includes(tok.slice(1, -1))))];
  if (unknown.length) return `Unknown: ${unknown.join(', ')}. Use only the placeholders below (small letters).`;
  if (!tokens.includes('{id}')) return 'Add {id} (the approval ID) to the message.';
  return null;
});

// Saved contacts (name + number): typing a name suggests them, choosing one fills the number.
const contacts = ref([]);
async function loadContacts() {
  try {
    contacts.value = (await api().listContacts?.(companyId.value)) ?? [];
  } catch {
    contacts.value = [];
  }
}
// A name chosen from the suggestions (exact name) fills its number. A name that is not a
// saved contact empties a number that belongs to a saved contact (enter the new number);
// a number typed by hand for a new name is kept.
function pickContact(level) {
  const key = `${level}Value`;
  const name = String(form[`${level}Name`] ?? '').trim().toLowerCase();
  const hit = name && contacts.value.find((c) => c.name.trim().toLowerCase() === name);
  if (hit) form[key] = hit.phone;
  else if (contacts.value.some((c) => c.phone === String(form[key] ?? '').replace(/\D/g, ''))) form[key] = '';
}

async function loadRules() {
  loadContacts();
  try {
    rules.value = await api().listRules(companyId.value);
  } catch (error) {
    rulesMsg.value = { tone: 'bad', text: error.message };
  }
}

async function loadVoucherTypes() {
  typesError.value = null;
  try {
    voucherTypes.value = await api().listVoucherTypes(companyId.value);
  } catch (error) {
    voucherTypes.value = [];
    typesError.value = error.message;
  }
}

// Groups of the number chosen in "Send approvals from": it can send only to groups it is in.
const groupsFor = ref(null); // the number the list was loaded for
async function loadGroups() {
  groupsError.value = null;
  const sender = form.senderSessionId;
  if (!sender) {
    groups.value = [];
    groupsFor.value = null;
    groupsError.value = 'Choose "Send approvals from" first: the groups of that WhatsApp number are shown.';
    return;
  }
  groups.value = null;
  try {
    const list = await api().listGroups(companyId.value, sender);
    if (form.senderSessionId !== sender) return; // changed meanwhile
    groups.value = list;
    groupsFor.value = sender;
  } catch (error) {
    groups.value = [];
    groupsFor.value = null;
    groupsError.value = error.message;
  }
}

// Number <-> group: what was entered for one kind is kept aside and the fields are
// emptied, so a group ID never lands in the mobile box (and a mobile never in the group
// list). Switching back brings the earlier entry back.
const typeStash = { checker: {}, approver: {} };
let lastType = { checker: null, approver: null };
function switchType(role) {
  const type = form[`${role}Type`];
  const prev = lastType[role];
  if (prev) typeStash[role][prev] = { value: form[`${role}Value`], name: form[`${role}Name`] };
  const back = typeStash[role][type] ?? { value: '', name: '' };
  form[`${role}Value`] = back.value;
  form[`${role}Name`] = back.name;
  lastType[role] = type;
}
// Called when the form opens (new rule or edit): remember the starting kind.
function resetTypeStash() {
  typeStash.checker = {};
  typeStash.approver = {};
  lastType = { checker: form.checkerType, approver: form.approverType };
}

const usesGroup = computed(() => form.checkerType === 'group' || form.approverType === 'group');
watch(
  () => [usesGroup.value, form.senderSessionId, editing.value],
  ([group, sender, open]) => {
    if (open && group && (groups.value === null || groupsFor.value !== sender || !sender)) loadGroups();
  },
);

// A group in the rule that the sending number is not in (e.g. after changing the number).
const missingGroups = computed(() => {
  if (!groups.value || groupsFor.value !== form.senderSessionId || !form.senderSessionId) return [];
  const out = [];
  for (const [type, value, label] of [
    [form.checkerType, form.checkerValue, 'Checker'],
    [form.approverType, form.approverValue, 'Approver'],
  ]) {
    if (type === 'group' && value && !groups.value.some((g) => g.id === value)) out.push(label);
  }
  return out;
});

function newRule() {
  Object.assign(form, emptyRule());
  resetTypeStash();
  rulesMsg.value = null;
  editing.value = true;
}

function editRule(r) {
  Object.assign(form, {
    id: r.id,
    voucherType: r.voucherType,
    minAmount: String(r.minAmount ?? 0),
    amountLimit: isNoLimit(r.amountLimit) ? '0' : String(r.amountLimit),
    checkerType: r.checkerType ?? 'none',
    checkerValue: r.checkerValue ?? '',
    checkerName: r.checkerName ?? '',
    approverType: r.approverType,
    approverValue: r.approverValue,
    approverName: r.approverName ?? '',
    senderSessionId: companyNumber.value?.id ?? '',
    messageTemplate: r.messageTemplate ?? '',
    reminderHours: r.reminderHours ?? 0,
  });
  resetTypeStash();
  rulesMsg.value = null;
  editing.value = true;
}

async function saveRule() {
  savingRule.value = true;
  rulesMsg.value = null;
  if (templateError.value) {
    rulesMsg.value = { tone: 'bad', text: `Message text: ${templateError.value}` };
    return;
  }
  try {
    rules.value = await api().saveRule(companyId.value, { ...form });
    loadContacts(); // a new name + number is now a saved contact
    editing.value = false;
    rulesMsg.value = { tone: 'ok', text: 'Rule saved.' };
  } catch (error) {
    rulesMsg.value = { tone: 'bad', text: error.message };
  } finally {
    savingRule.value = false;
  }
}

async function deleteRule(r) {
  if (!await confirmBox(`Delete the rule "${r.voucherType} ${range(r)}"?`)) return;
  try {
    rules.value = await api().deleteRule(companyId.value, r.id);
    rulesMsg.value = { tone: 'ok', text: 'Rule deleted.' };
  } catch (error) {
    rulesMsg.value = { tone: 'bad', text: error.message };
  }
}

const money = (v) => `₹${Number(v || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const range = (r) => {
  const min = r.minAmount ?? r.rangeFrom ?? 0;
  if (!isNoLimit(r.amountLimit)) return `${money(min)} – ${money(r.amountLimit)}`;
  return Number(min) > 0 ? `${money(min)} and above` : 'Any amount';
};
const groupName = (id) => groups.value?.find((g) => g.id === id)?.name;
function contact(type, value, name) {
  if (!type) return null;
  if (type === 'group') return { main: name || groupName(value) || 'WhatsApp group', sub: 'Group' };
  return { main: name || `+${value}`, sub: name ? `+${value}` : 'Number' };
}

// ---------------------------------------------------------------- scan now

const scanning = ref(false);
async function scanNow() {
  scanning.value = true;
  settingsMsg.value = null;
  try {
    const r = await api().scanNow(companyId.value);
    syncState.value = r.syncState;
    api().getSettings(companyId.value).then((s) => (typeSync.value = s.typeSync ?? [])).catch(() => {});
    settingsMsg.value = r.ok
      ? { tone: 'ok', text: r.queued ? `Scan done: ${r.message ?? ''}` : `Scan done: ${r.found ?? 0} changed voucher(s), ${r.created ?? 0} new approval(s), ${r.sent ?? 0} sent.` }
      : { tone: 'bad', text: `Scan problem: ${r.error}` };
    loadApprovals();
  } catch (error) {
    settingsMsg.value = { tone: 'bad', text: error.message };
  } finally {
    scanning.value = false;
  }
}

// ---------------------------------------------------------------- approval log

const STATUS_LABEL = {
  PENDING_CHECKER: 'With Checker',
  PENDING_APPROVER: 'With Approver',
  APPROVED: 'Approved (not posted)',
  POSTED: 'Posted to Tally',
  POST_FAILED: 'Post failed',
  REJECTED: 'Rejected',
  CANCELLED: 'Cancelled',
  NO_RULE: 'No rule',
};
const ACTION_LABEL = {
  SENT: 'Sent on WhatsApp',
  REMINDER: 'Reminder sent',
  YES: 'Replied YES',
  NO: 'Replied NO',
  POSTED: 'Made Regular in Tally',
  POST_FAILED: 'Tally update failed',
  CANCELLED: 'Cancelled',
  NO_RULE: 'No matching rule',
  IGNORED_REPLY: 'Reply ignored',
  DRY_RUN: 'Not changed in Tally (old dry-run)',
  PDF: 'PDF made',
  NARRATION: 'Narration in Tally',
};
const statusTone = (s) =>
  ({ POSTED: 'ok', APPROVED: 'ok', REJECTED: 'bad', POST_FAILED: 'bad', NO_RULE: 'warn', CANCELLED: 'idle' })[s] ?? 'info';
const isPending = (s) => s === 'PENDING_CHECKER' || s === 'PENDING_APPROVER';
const isActive = (s) => isPending(s) || s === 'APPROVED' || s === 'POST_FAILED';
// Only the newest round of a voucher can be sent again.
const isLatestRound = (a) => !detail.value?.rounds?.length || detail.value.rounds.at(-1).id === a.id;
const who = (t) => (!t ? '—' : t.type === 'group' ? `${t.name || 'group'} (group)` : `${t.name ? `${t.name} ` : ''}+${t.value}`);

const approvals = ref([]);
const filters = reactive({ status: '', voucherType: '', from: '', to: '', search: '' });
const logMsg = ref(null);
const openId = ref(null);
const detail = ref(null);
const busy = ref(null);
// 10 approvals per page.
const PAGE_SIZE = 10;
const page = ref(1);
const pageCount = computed(() => Math.max(1, Math.ceil(approvals.value.length / PAGE_SIZE)));
const pagedApprovals = computed(() => approvals.value.slice((page.value - 1) * PAGE_SIZE, page.value * PAGE_SIZE));
const shownFrom = computed(() => (approvals.value.length ? (page.value - 1) * PAGE_SIZE + 1 : 0));
const shownTo = computed(() => Math.min(page.value * PAGE_SIZE, approvals.value.length));
// Page buttons: first, last, and two around the current page, with "…" between.
const pageList = computed(() => {
  const total = pageCount.value;
  const current = page.value;
  const wanted = new Set([1, total, current - 2, current - 1, current, current + 1, current + 2].filter((p) => p >= 1 && p <= total));
  const list = [];
  let last = 0;
  for (const p of [...wanted].sort((a, b) => a - b)) {
    if (p - last > 1) list.push(`…${p}`);
    list.push(p);
    last = p;
  }
  return list;
});
function goTo(p) {
  page.value = Math.min(Math.max(1, p), pageCount.value);
  openId.value = null;
  detail.value = null;
}
watch(pageCount, (n) => {
  if (page.value > n) page.value = n;
});
const logTypes = computed(() => [...new Set([...rules.value.map((r) => r.voucherType), ...approvals.value.map((a) => a.voucherType)])].filter(Boolean).sort());

async function loadApprovals() {
  if (!companyId.value) return;
  try {
    const day = (s, end) => (s ? new Date(`${s}T${end ? '23:59:59.999' : '00:00:00'}`).getTime() : 0);
    approvals.value = await api().listApprovals(companyId.value, {
      status: filters.status,
      voucherType: filters.voucherType,
      search: filters.search.trim(),
      from: day(filters.from, false),
      to: day(filters.to, true),
    });
    if (openId.value) await loadDetail(openId.value);
  } catch (error) {
    logMsg.value = { tone: 'bad', text: error.message };
  }
}

async function loadDetail(id) {
  try {
    detail.value = await api().getApproval(companyId.value, id);
  } catch (error) {
    logMsg.value = { tone: 'bad', text: error.message };
  }
}

function toggle(a) {
  if (openId.value === a.id) {
    openId.value = null;
    detail.value = null;
    return;
  }
  openId.value = a.id;
  detail.value = null;
  loadDetail(a.id);
}

async function act(kind, a) {
  if (kind === 'cancel' && !await confirmBox(`Cancel ${a.code}? The voucher stays Optional in Tally.`)) return;
  busy.value = kind;
  logMsg.value = null;
  try {
    if (kind === 'pdf') await api().openPdf(companyId.value, a.id);
    if (kind === 'resend') await api().resend(companyId.value, a.id);
    if (kind === 'cancel') await api().cancel(companyId.value, a.id);
    if (kind === 'retry') {
      const r = await api().retryPost(companyId.value, a.id);
      logMsg.value = { tone: r.status === 'POSTED' ? 'ok' : 'warn', text: r.message };
    }
    if (kind === 'resend') logMsg.value = { tone: 'ok', text: `${a.code} sent again.` };
    if (kind === 'again') {
      const r = await api().sendAgain(companyId.value, a.id);
      logMsg.value = r.error
        ? { tone: 'warn', text: `New approval ${r.code} created, but: ${r.error}` }
        : { tone: 'ok', text: `New approval ${r.code} started for the same voucher.` };
    }
    if (kind === 'recheck') {
      const r = await api().recheckNoRule(companyId.value);
      logMsg.value = r.error
        ? { tone: 'bad', text: `Could not read Tally: ${r.error}` }
        : r.sent
          ? { tone: 'ok', text: `${r.sent} voucher(s) now match a rule and were sent for approval.` }
          : { tone: 'warn', text: r.notOptional ? 'The voucher is no longer Optional in Tally.' : 'Still no rule covers this voucher. Check the voucher type and amount limit.' };
    }
    await loadApprovals();
  } catch (error) {
    logMsg.value = { tone: 'bad', text: error.message };
  } finally {
    busy.value = null;
  }
}

function exportCsv() {
  const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const answer = (x) => (x ? `${x.action} +${x.number} ${new Date(x.at).toLocaleString()}` : '');
  const rows = [
    ['Approval ID', 'Voucher ID', 'Voucher Type', 'Voucher No', 'Date', 'Party', 'Amount', 'Status', 'Sent from', 'Checker', 'Approver', 'Error'],
    ...approvals.value.map((a) => [
      a.code, a.voucherUid, a.voucherType, a.voucherNo, a.voucherDate, a.party, a.amount,
      STATUS_LABEL[a.status] ?? a.status, a.senderNumber ? plus(a.senderNumber) : '', answer(a.checkerAnswer), answer(a.approverAnswer), a.error,
    ]),
  ];
  const blob = new Blob([`﻿${rows.map((r) => r.map(cell).join(',')).join('\r\n')}`], { type: 'text/csv;charset=utf-8' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = `voucher-approvals-${(company.value?.name ?? 'company').replace(/[^\w-]+/g, '_')}-${new Date().toISOString().slice(0, 10)}.csv`;
  link.click();
  URL.revokeObjectURL(link.href);
}

let searchTimer = null;
watch(
  () => [filters.status, filters.voucherType, filters.from, filters.to, filters.search],
  () => {
    page.value = 1;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(loadApprovals, 250);
  },
);
// The main process bumps this when anything changes (new voucher, reply, post).
watch(
  () => status.snapshot?.voucherApproval?.version,
  () => {
    loadApprovals();
    if (companyId.value) {
      api()
        .getSettings(companyId.value)
        .then((s) => {
          syncState.value = s.syncState;
          typeSync.value = s.typeSync ?? [];
        })
        .catch(() => {});
    }
  },
);

// ---------------------------------------------------------------- lifecycle

watch(
  companyId,
  (id) => {
    editing.value = false;
    groups.value = null;
    rules.value = [];
    approvals.value = [];
    page.value = 1;
    openId.value = null;
    detail.value = null;
    if (!id) return;
    loadSettings();
    loadRules();
    loadVoucherTypes();
    loadApprovals();
  },
  { immediate: true },
);
const time = (ms) => (ms ? new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : 'Never');
</script>

<template>
  <header class="page-header">
    <h1>Voucher Approval</h1>
    <span class="muted">Optional vouchers in Tally → Checker → Approver on WhatsApp</span>
  </header>

  <section v-if="companies.length === 0" class="card empty">
    <p>Connect a Tally company first.</p>
    <router-link to="/companies" class="btn btn--primary">Connect Company</router-link>
  </section>

  <template v-else>
    <div class="company-pick">
      <label for="va-company">Company</label>
      <select id="va-company" v-model="companyId">
        <option v-for="c in companies" :key="c.id" :value="c.id">{{ c.name }}</option>
      </select>
    </div>

    <div v-if="postingPaused" class="alert alert--bad paused">
      <strong>Posting to Tally is paused.</strong>
      <span>{{ postingPaused }}</span>
      <span>Approvals continue on WhatsApp; approved vouchers wait and are updated in Tally after you resume.</span>
      <button type="button" class="btn btn--primary" :disabled="resuming" @click="resumePosting">
        {{ resuming ? 'Resuming…' : 'I fixed it in Tally — Resume posting' }}
      </button>
    </div>

    <!-- ============================== SETTINGS ============================== -->
    <section class="card">
      <header class="settings-bar">
        <h2>Settings · {{ company?.name }}</h2>
        <button
          type="button"
          class="switch"
          :class="{ on: settings.enabled }"
          role="switch"
          :aria-checked="settings.enabled"
          :disabled="toggling"
          @click="toggleEnabled"
        >
          <span class="switch__knob" />
          <span class="switch__text">{{ settings.enabled ? 'Company ON' : 'Company OFF' }}</span>
        </button>
      </header>
      <p v-if="settingsMsg" class="alert" :class="`alert--${settingsMsg.tone}`">{{ settingsMsg.text }}</p>
      <p v-if="!settings.enabled" class="note">OFF: Tally is not scanned and no approval is sent for this company.</p>

      <form class="settings" @submit.prevent="saveSettings">

        <fieldset class="group">
          <legend>Scanning</legend>
          <div class="scan-row">
            <label class="field">
              <span class="label">Scan every</span>
              <span class="unit-row">
                <input v-model.number="settings.syncIntervalMin" type="number" min="1" max="1440" class="num" required title="Default 5 minutes" @change="saveSettings" />
                <span>minutes</span>
              </span>
            </label>
            <div class="field">
              <span class="label">Vouchers dated from</span>
              <span class="fixed-date" title="Always the current financial year">{{ showDate(defaultRange.dateFrom) }}</span>
            </div>
            <div class="field">
              <span class="label">to</span>
              <span class="fixed-date" title="Always the current financial year">{{ showDate(defaultRange.dateTo) }}</span>
            </div>
          </div>
          <p v-if="defaultRange.source === 'computer'" class="help warn">
            Could not get today's date from the internet - this computer's date is used. Check that it is correct.
          </p>
          <p v-else-if="Math.abs(defaultRange.offsetMs ?? 0) > 86_400_000" class="help warn">
            This computer's date is wrong - the internet date is used. Correct the date in Windows.
          </p>
        </fieldset>

        <div class="footer">
          <button type="button" class="btn" :disabled="scanning || !settings.enabled" :title="settings.enabled ? '' : 'Turn Voucher Approval ON first'" @click="scanNow">
            {{ scanning ? 'Scanning Tally…' : 'Scan now' }}
          </button>
          <span class="muted small">
            Last scan: {{ time(syncState?.lastSyncAt) }} ·
            <template v-if="scannedUpTo === null">no voucher type is scanned (no rules)</template>
            <template v-else>Scanned up to AlterID: <span class="mono">{{ scannedUpTo }}</span> <span v-if="typeSync.length > 1">(highest of the rule types)</span></template>
          </span>
          <span v-if="saveState" class="save-state" :class="saveState">{{ saveState === 'saving' ? 'Saving…' : '✓ Saved' }}</span>
        </div>
        <p v-if="syncState?.lastError" class="alert alert--bad">Last scan problem: {{ syncState.lastError }}</p>

        <div class="type-scan">
          <h3>Scan progress per voucher type</h3>
          <p class="help">
            Only the voucher types of the approval rules below are read from Tally - one request per type, one after the
            other. Each type remembers the last AlterID it was read up to.
          </p>
          <p v-if="typeSync.length === 0" class="muted small">No approval rules yet: no voucher type is scanned.</p>
          <table v-else class="table">
            <thead>
              <tr>
                <th>Voucher type</th>
                <th>Scanned up to AlterID</th>
                <th>Last scan</th>
                <th>Found last time</th>
                <th>Status</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="t in typeSync" :key="t.voucherType">
                <td><strong>{{ t.voucherType }}</strong></td>
                <td class="mono">
                  <span v-if="scanEdit.type === t.voucherType" class="scan-edit">
                    <input
                      v-model="scanEdit.value"
                      type="number"
                      min="1"
                      step="1"
                      class="num scan-edit__input"
                      :aria-label="`Scanned up to AlterID for ${t.voucherType}`"
                      @keydown.enter.prevent="saveScanEdit"
                      @keydown.esc.prevent="cancelScanEdit"
                    />
                  </span>
                  <template v-else>{{ t.lastAlterId }}</template>
                </td>
                <td>{{ time(t.lastSyncAt) }}</td>
                <td>{{ t.lastSyncAt ? t.lastFound : '—' }}</td>
                <td>
                  <span v-if="t.lastError" class="bad">{{ t.lastError }}</span>
                  <span v-else-if="t.lastSyncAt" class="ok">OK</span>
                  <span v-else class="muted">Not scanned yet (first scan reads its Optional vouchers)</span>
                </td>
                <td class="scan-edit__actions">
                  <template v-if="scanEdit.type === t.voucherType">
                    <button type="button" class="btn btn--sm btn--primary" :disabled="scanEdit.busy" @click="saveScanEdit">
                      {{ scanEdit.busy ? 'Saving…' : 'Save' }}
                    </button>
                    <button type="button" class="btn btn--sm btn--link" :disabled="scanEdit.busy" @click="cancelScanEdit">Cancel</button>
                  </template>
                  <button v-else-if="!scanEdit.type" type="button" class="btn btn--sm" title="Change where the next scan of this type starts" @click="startScanEdit(t)">
                    Edit
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
          <p v-if="scanEditWarning" class="help scan-edit__note" :class="scanEditWarning.tone === 'bad' ? 'bad' : 'warn-text'">{{ scanEditWarning.text }}</p>
          <p v-if="scanEditMsg" class="alert scan-edit__note" :class="`alert--${scanEditMsg.tone}`">{{ scanEditMsg.text }}</p>
        </div>
      </form>
    </section>

    <!-- ============================== RULES ============================== -->
    <section class="card">
      <div class="head">
        <h2>Approval rules · {{ company?.name }}</h2>
        <button v-if="!editing" type="button" class="btn btn--primary" @click="newRule">+ Add rule</button>
      </div>
      <p v-if="rulesMsg" class="alert" :class="`alert--${rulesMsg.tone}`">{{ rulesMsg.text }}</p>

      <!-- Add / edit form -->
      <form v-if="editing" class="rule-form" @submit.prevent="saveRule">
        <div class="rule-cols">
          <!-- Left: who and which vouchers -->
          <div class="rule-col">
          <label class="field">
            <span class="label">Voucher type</span>
            <select v-if="voucherTypes.length" v-model="form.voucherType" required>
              <option value="" disabled>Choose…</option>
              <option v-for="t in voucherTypes" :key="t.name" :value="t.name">
                {{ t.name }}{{ t.parent && t.parent !== t.name ? ` (${t.parent})` : '' }}
              </option>
            </select>
            <input v-else v-model="form.voucherType" placeholder="e.g. Sales" required />
            <span v-if="typesError" class="help warn">Could not load types from Tally ({{ typesError }}). Type it in.</span>
          </label>

          <fieldset class="contact">
            <legend>Checker <span class="muted">(optional)</span></legend>
            <select v-model="form.checkerType" @change="switchType('checker')">
              <option value="none">No checker — send straight to Approver</option>
              <option value="number">WhatsApp number</option>
              <option value="group">WhatsApp group</option>
            </select>
            <template v-if="form.checkerType === 'number'">
              <input v-model="form.checkerName" list="va-contacts" placeholder="Name, e.g. Ramesh" maxlength="80" autocomplete="off" @input="pickContact('checker')" />
              <input v-model="form.checkerValue" placeholder="Mobile, e.g. 98765 43210" required />
            </template>
            <template v-else-if="form.checkerType === 'group'">
              <select v-model="form.checkerValue" required @change="form.checkerName = groupName(form.checkerValue) || ''">
                <option value="" disabled>{{ groups === null ? 'Loading groups…' : 'Choose a group' }}</option>
                <option v-for="g in groups ?? []" :key="g.id" :value="g.id">{{ g.name }}</option>
                <option v-if="groups && form.checkerValue && !groups.some((g) => g.id === form.checkerValue)" :value="form.checkerValue">
                  {{ form.checkerName || 'Saved group' }} — not in this number's groups
                </option>
              </select>
            </template>
          </fieldset>

          <fieldset class="contact">
            <legend>Approver <span class="req">*</span></legend>
            <select v-model="form.approverType" @change="switchType('approver')">
              <option value="number">WhatsApp number</option>
              <option value="group">WhatsApp group</option>
            </select>
            <template v-if="form.approverType === 'number'">
              <input v-model="form.approverName" list="va-contacts" placeholder="Name, e.g. Owner" maxlength="80" autocomplete="off" @input="pickContact('approver')" />
              <input v-model="form.approverValue" placeholder="Mobile, e.g. 98765 43210" required />
            </template>
            <template v-else>
              <select v-model="form.approverValue" required @change="form.approverName = groupName(form.approverValue) || ''">
                <option value="" disabled>{{ groups === null ? 'Loading groups…' : 'Choose a group' }}</option>
                <option v-for="g in groups ?? []" :key="g.id" :value="g.id">{{ g.name }}</option>
                <option v-if="groups && form.approverValue && !groups.some((g) => g.id === form.approverValue)" :value="form.approverValue">
                  {{ form.approverName || 'Saved group' }} — not in this number's groups
                </option>
              </select>
            </template>
          </fieldset>
          <!-- Suggestions for the Checker / Approver name (saved contacts). -->
          <datalist id="va-contacts">
            <option v-for="c in contacts" :key="c.phone" :value="c.name">{{ c.phone }}</option>
          </datalist>
          </div>

          <!-- Right: amount, reminder, message -->
          <div class="rule-col">
          <div class="amount-pair">
            <label class="field">
              <span class="label">Min amount (₹)</span>
              <input v-model="form.minAmount" inputmode="decimal" placeholder="0" />
            </label>
            <label class="field">
              <span class="label">Max amount (₹) <span class="muted">0 = no limit</span></span>
              <input v-model="form.amountLimit" inputmode="decimal" placeholder="0" />
            </label>
          </div>
          <label class="field">
            <span class="label">Reminder after</span>
            <span class="unit-row">
              <input v-model.number="form.reminderHours" type="number" min="0" max="168" step="0.5" class="num" title="0 = no reminder" />
              <span>hours</span>
            </span>
          </label>
          <label class="field">
            <span class="label">Message text <span class="muted">(optional)</span></span>
            <textarea
              v-model="form.messageTemplate"
              rows="3"
              maxlength="1000"
              :placeholder="DEFAULT_MESSAGE"
              :class="{ invalid: templateError }"
              title="Placeholders: {level} {id} {voucher_id} {type} {number} {date} {party} {amount}"
            ></textarea>
            <span v-if="templateError" class="help bad">{{ templateError }}</span>
          </label>
          </div>
        </div>

        <p v-if="usesGroup && missingGroups.length && !groupsError" class="alert alert--warn">
          The {{ missingGroups.join(' and ') }} group is not one of {{ senderText(form.senderSessionId) }}'s WhatsApp groups, so messages to it would fail.
          Choose a group from the list, or add this number to that group.
        </p>
        <p v-if="groupsError && (form.checkerType === 'group' || form.approverType === 'group')" class="alert alert--warn">
          {{ groupsError }}
        </p>
        <p v-else-if="form.checkerType === 'group' || form.approverType === 'group'" class="muted small">
          In a group, any member can reply YES or NO; the app records who replied.
          <button type="button" class="link" @click="loadGroups">Reload groups</button>
        </p>

        <div class="actions">
          <button type="submit" class="btn btn--primary" :disabled="savingRule">
            {{ savingRule ? 'Saving…' : form.id ? 'Save rule' : 'Add rule' }}
          </button>
          <button type="button" class="btn" @click="editing = false">Cancel</button>
          <span v-if="companyNumber" class="muted small send-from">Sent from {{ numberLabel(companyNumber) }}</span>
          <span v-else class="help warn send-from">
            No WhatsApp number linked to this company. <router-link to="/whatsapp">Connect WhatsApp</router-link>
          </span>
        </div>
      </form>

      <!-- Rules table -->
      <p v-if="!editing && rules.length === 0" class="muted empty-rules">No rules yet. Click "Add rule".</p>
      <div v-if="rules.length" class="table-wrap">
        <table class="table">
          <thead>
            <tr>
              <th>Voucher type</th>
              <th>Amount range</th>
              <th>Checker</th>
              <th>Approver</th>
              <th>Sent from</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in rules" :key="r.id" :class="{ off: !r.active }">
              <td><strong>{{ r.voucherType }}</strong></td>
              <td class="nowrap">{{ range(r) }}</td>
              <td>
                <template v-if="contact(r.checkerType, r.checkerValue, r.checkerName)">
                  <div>{{ contact(r.checkerType, r.checkerValue, r.checkerName).main }}</div>
                  <div class="sub">{{ contact(r.checkerType, r.checkerValue, r.checkerName).sub }}</div>
                </template>
                <span v-else class="muted">— (straight to Approver)</span>
              </td>
              <td>
                <div>{{ contact(r.approverType, r.approverValue, r.approverName).main }}</div>
                <div class="sub">{{ contact(r.approverType, r.approverValue, r.approverName).sub }}</div>
              </td>
              <td>
                <span :class="{ 'not-set': !companyNumber }">{{ companyNumber ? numberLabel(companyNumber) : 'Not set' }}</span>
                <div class="sub">{{ hoursText(r.reminderHours) }}<template v-if="r.messageTemplate"> · Own message text</template></div>
              </td>
              <td class="end">
                <button type="button" class="link" @click="editRule(r)">Edit</button>
                <button type="button" class="link link--bad" @click="deleteRule(r)">Delete</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- ============================== APPROVAL LOG ============================== -->
    <section class="card">
      <div class="head">
        <h2>Approval log · {{ company?.name }}</h2>
        <button type="button" class="btn" :disabled="approvals.length === 0" @click="exportCsv">Export CSV</button>
      </div>

      <div class="filters">
        <select v-model="filters.status" aria-label="Status">
          <option value="">All statuses</option>
          <option v-for="(label, key) in STATUS_LABEL" :key="key" :value="key">{{ label }}</option>
        </select>
        <select v-model="filters.voucherType" aria-label="Voucher type">
          <option value="">All voucher types</option>
          <option v-for="t in logTypes" :key="t" :value="t">{{ t }}</option>
        </select>
        <label class="date">From <input v-model="filters.from" type="date" /></label>
        <label class="date">To <input v-model="filters.to" type="date" /></label>
        <input v-model="filters.search" class="search" type="search" placeholder="Search ID, voucher no., party…" />
      </div>
      <p v-if="logMsg" class="alert" :class="`alert--${logMsg.tone}`">{{ logMsg.text }}</p>

      <p v-if="approvals.length === 0" class="muted empty-rules">No approvals yet. Optional vouchers found in Tally appear here.</p>
      <div v-else class="table-wrap">
        <table class="table log">
          <thead>
            <tr>
              <th>Approval ID</th>
              <th>Voucher</th>
              <th>Date</th>
              <th>Party</th>
              <th class="r">Amount</th>
              <th>Status</th>
              <th>Checker</th>
              <th>Approver</th>
            </tr>
          </thead>
          <tbody>
            <template v-for="a in pagedApprovals" :key="a.id">
              <tr class="row" :class="{ open: openId === a.id }" tabindex="0" @click="toggle(a)" @keydown.enter="toggle(a)">
                <td>
                  <strong class="mono">{{ a.code }}</strong>
                  <div class="sub mono">{{ a.voucherUid }}</div>
                  <div v-if="a.senderNumber" class="sub">from {{ plus(a.senderNumber) }}</div>
                </td>
                <td>{{ a.voucherType }} <span v-if="a.voucherNo">#{{ a.voucherNo }}</span></td>
                <td class="nowrap">{{ a.voucherDate }}</td>
                <td>{{ a.party || '—' }}</td>
                <td class="r nowrap">{{ money(a.amount) }}</td>
                <td>
                  <span class="pill" :class="`pill--${a.replacedBy ? 'idle' : statusTone(a.status)}`">{{ STATUS_LABEL[a.status] ?? a.status }}</span>
                  <div v-if="a.replacedBy" class="sub">Old round · now {{ a.replacedBy.code }}</div>
                </td>
                <td>
                  <template v-if="a.checkerAnswer">
                    {{ a.checkerAnswer.action }} · +{{ a.checkerAnswer.number }}
                    <div class="sub">{{ time(a.checkerAnswer.at) }}</div>
                  </template>
                  <span v-else class="muted">—</span>
                </td>
                <td>
                  <template v-if="a.approverAnswer">
                    {{ a.approverAnswer.action }} · +{{ a.approverAnswer.number }}
                    <div class="sub">{{ time(a.approverAnswer.at) }}</div>
                  </template>
                  <span v-else class="muted">—</span>
                </td>
              </tr>
              <tr v-if="openId === a.id && detail" class="detail-row">
                <td colspan="8">
                  <div class="detail">
                    <p v-if="detail.replacedBy" class="alert alert--warn">
                      This is an old round of this voucher. It ended as "{{ STATUS_LABEL[detail.status] ?? detail.status }}"
                      <template v-if="detail.error"> because: {{ detail.error }}</template>
                      — that was true at {{ time(detail.createdAt) }}. The current round is
                      <strong class="mono">{{ detail.replacedBy.code }}</strong> ({{ STATUS_LABEL[detail.replacedBy.status] ?? detail.replacedBy.status }}).
                    </p>
                    <p v-else-if="detail.error" class="alert alert--bad">{{ detail.error }}</p>
                    <div class="detail-head">
                      <span class="muted small">
                        Checker: {{ who(detail.checker) }} · Approver: {{ who(detail.approver) }}<template v-if="detail.senderNumber"> · Sent from {{ plus(detail.senderNumber) }}</template> · Tally AlterID {{ detail.alterId }}
                      </span>
                      <span v-if="detail.rounds.length > 1" class="muted small">
                        Rounds for {{ detail.voucherUid }}:
                        <span v-for="r in detail.rounds" :key="r.id" class="mono">{{ r.code }} ({{ STATUS_LABEL[r.status] }}) </span>
                      </span>
                    </div>
                    <ol class="timeline">
                      <li v-for="e in detail.log" :key="e.id" :class="`ev--${e.action}`">
                        <span class="when">{{ time(e.createdAt) }}</span>
                        <span class="ev">{{ ACTION_LABEL[e.action] ?? e.action }}</span>
                        <span v-if="e.level !== 'system'" class="lvl">{{ e.level }}</span>
                        <span v-if="e.actorNumber" class="who">+{{ e.actorNumber }}</span>
                        <span v-if="e.senderNumber" class="who">from {{ plus(e.senderNumber) }}</span>
                        <span v-if="e.chatId && e.chatId.endsWith('@g.us')" class="who">group</span>
                        <pre v-if="e.rawText && e.action !== 'SENT' && e.action !== 'REMINDER'" class="raw">{{ e.rawText }}</pre>
                      </li>
                    </ol>
                    <div class="actions">
                      <button v-if="detail.hasPdf" type="button" class="btn" @click.stop="act('pdf', a)">Open PDF</button>
                      <button v-if="a.status === 'NO_RULE'" type="button" class="btn btn--primary" :disabled="!!busy" @click.stop="act('recheck', a)">
                        {{ busy === 'recheck' ? 'Checking…' : 'Check rules again' }}
                      </button>
                      <button v-if="isPending(a.status)" type="button" class="btn" :disabled="!!busy" @click.stop="act('resend', a)">
                        {{ busy === 'resend' ? 'Sending…' : 'Resend' }}
                      </button>
                      <button
                        v-if="(a.status === 'APPROVED' || a.status === 'POST_FAILED') && !a.postBlocked"
                        type="button"
                        class="btn btn--primary"
                        :disabled="!!busy"
                        @click.stop="act('retry', a)"
                      >
                        {{ busy === 'retry' ? 'Posting…' : 'Retry post to Tally' }}
                      </button>
                      <button
                        v-if="['REJECTED', 'CANCELLED', 'NO_RULE'].includes(a.status) && isLatestRound(a)"
                        type="button"
                        class="btn btn--primary"
                        :disabled="!!busy"
                        title="Starts a new approval for the same voucher (still Optional in Tally)"
                        @click.stop="act('again', a)"
                      >
                        {{ busy === 'again' ? 'Sending…' : 'Send again (new approval)' }}
                      </button>
                      <button v-if="isActive(a.status)" type="button" class="btn btn--danger-outline" :disabled="!!busy" @click.stop="act('cancel', a)">
                        Cancel
                      </button>
                    </div>
                  </div>
                </td>
              </tr>
            </template>
          </tbody>
        </table>
      </div>

      <nav v-if="approvals.length" class="pager" aria-label="Approval log pages">
        <span class="muted small">Showing {{ shownFrom }}–{{ shownTo }} of {{ approvals.length }} approval(s)</span>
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
    <section class="card">
      <div class="head">
        <button type="button" class="log-toggle" :aria-expanded="logOpen" @click="toggleLog">
          <svg class="log-toggle__chevron" :class="{ open: logOpen }" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg>
          <h2>Activity log · {{ company?.name }}</h2>
        </button>
        <span v-if="logOpen" class="log-actions">
          <span class="muted small">Live · {{ shownLog.length }} entr{{ shownLog.length === 1 ? 'y' : 'ies' }}</span>
          <button type="button" class="btn btn--sm btn--danger-line" :disabled="!timeline.length" @click="clearLogs">Clear logs</button>
        </span>
      </div>
      <p class="muted small">
        Everything Voucher Approval does, by time: requests to Tally, approvals sent on WhatsApp, reminders, YES / NO replies
        and vouchers made Regular in Tally. Click a row for details.
      </p>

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
        <p v-if="!shownLog.length" class="muted small">Nothing yet. Press <em>Scan now</em> above to see Tally requests.</p>
        <div v-else class="table-wrap">
          <table class="table log-table">
            <thead>
              <tr>
                <th>Time</th>
                <th>What happened</th>
                <th>Voucher</th>
                <th>Took</th>
                <th>Result</th>
              </tr>
            </thead>
            <tbody>
              <template v-for="row in shownLog" :key="row.key">
                <!-- a request to Tally -->
                <tr v-if="row.kind === 'tally'" class="log-row" :class="{ open: logDetail?.key === row.key }" @click="openLogEntry(row)">
                  <td class="mono">{{ clock(row.at) }}</td>
                  <td>
                    <span class="log-src log-src--tally">Tally</span>
                    <strong>{{ row.entry.name }}</strong>
                    <div class="muted small mono">{{ row.entry.kind }}<template v-if="row.entry.requestId"> · {{ row.entry.requestId }}</template></div>
                  </td>
                  <td>
                    {{ row.entry.voucherType || '—' }}
                    <div v-if="row.entry.dates" class="muted small">{{ row.entry.dates }}</div>
                  </td>
                  <td class="mono" :class="{ slow: row.entry.ms >= 10000 }">{{ took(row.entry.ms) }}</td>
                  <td>
                    <span class="log-badge" :class="`log-badge--${row.entry.status}`">{{ RESULT[row.entry.status] ?? row.entry.status }}</span>
                    <div class="muted small">{{ row.entry.error || row.entry.summary }}<template v-if="row.entry.bytes !== null"> · {{ size(row.entry.bytes) }}</template></div>
                  </td>
                </tr>
                <!-- an approval's activity (WhatsApp / posting / approval) -->
                <tr v-else class="log-row" :class="{ open: logDetail?.key === row.key }" @click="openLogEntry(row)">
                  <td class="mono">{{ clock(row.at) }}<div class="muted small">{{ new Date(row.at).toLocaleDateString() }}</div></td>
                  <td>
                    <span class="log-src" :class="`log-src--${row.group}`">{{ row.group === 'whatsapp' ? 'WhatsApp' : row.group === 'posting' ? 'Tally' : 'Approval' }}</span>
                    <strong>{{ row.info.title }}</strong>
                    <div class="muted small">
                      <template v-if="LEVEL[row.entry.level]">{{ LEVEL[row.entry.level] }}</template>
                      <template v-if="row.entry.actorNumber || row.entry.senderNumber"> · {{ plusNo(row.entry.actorNumber || row.entry.senderNumber) }}</template>
                    </div>
                  </td>
                  <td>
                    <span class="mono">{{ row.entry.code }}</span>
                    <div class="muted small">{{ row.entry.voucherType }} {{ row.entry.voucherNo }}<template v-if="row.entry.party"> · {{ row.entry.party }}</template><template v-if="row.entry.amount !== null"> · {{ money(row.entry.amount) }}</template></div>
                  </td>
                  <td class="muted">—</td>
                  <td><span class="log-badge" :class="`log-badge--${row.info.tone === 'bad' ? 'error' : row.info.tone === 'ok' ? 'ok' : 'idle'}`">{{ row.info.label }}</span></td>
                </tr>

                <!-- details -->
                <tr v-if="logDetail?.key === row.key" class="log-detail">
                  <td colspan="5">
                    <template v-if="row.kind === 'tally'">
                      <div class="log-meta">
                        <span><span class="muted">Address:</span> <span class="mono">{{ logDetail.url }}</span></span>
                        <span v-if="logDetail.company"><span class="muted">Company:</span> {{ logDetail.company }}</span>
                        <span v-if="logDetail.filter"><span class="muted">Filter:</span> <span class="mono">{{ logDetail.filter }}</span></span>
                      </div>
                      <div class="log-xml">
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
                          <pre>{{ logDetail.response || (logDetail.status === 'running' ? 'Waiting for Tally…' : logDetail.error || '(nothing)') }}</pre>
                        </div>
                      </div>
                    </template>
                    <template v-else>
                      <div class="log-meta">
                        <span><span class="muted">When:</span> {{ new Date(logDetail.createdAt).toLocaleString() }}</span>
                        <span><span class="muted">Approval:</span> <span class="mono">{{ logDetail.code }}</span></span>
                        <span v-if="logDetail.level !== 'system'"><span class="muted">Level:</span> {{ LEVEL[logDetail.level] }}</span>
                        <span v-if="logDetail.actorNumber"><span class="muted">From:</span> {{ plusNo(logDetail.actorNumber) }}</span>
                        <span v-if="logDetail.senderNumber"><span class="muted">Sent by:</span> {{ plusNo(logDetail.senderNumber) }}</span>
                        <span v-if="logDetail.chatId"><span class="muted">Chat:</span> <span class="mono">{{ logDetail.chatId }}</span></span>
                        <span v-if="logDetail.waMessageId"><span class="muted">Message ID:</span> <span class="mono">{{ logDetail.waMessageId }}</span></span>
                      </div>
                      <pre v-if="logDetail.rawText" class="log-text">{{ logDetail.rawText }}</pre>
                      <p v-else class="muted small">No text.</p>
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
/* ---- Tally request log */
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
.log-src--tally,
.log-src--posting {
  background: #e8effa;
  color: #2a67b1;
}
.log-src--whatsapp {
  background: var(--ok-bg);
  color: var(--ok);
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
.settings-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 8px;
}
.settings-bar h2 {
  margin: 0;
}
.note {
  margin: 0 0 12px;
  padding: 8px 12px;
  border-radius: 8px;
  background: var(--idle-bg);
  color: var(--muted);
  font-size: 13px;
}
/* ON / OFF switch (as in Master with AI) */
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
  opacity: 0.7;
  cursor: wait;
}
.switch__knob {
  width: 20px;
  height: 20px;
  border-radius: 50%;
  background: var(--surface);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.2);
}
.switch.on {
  background: var(--accent);
  border-color: var(--accent);
  color: #fff;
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
.scan-row {
  display: grid;
  grid-template-columns: auto minmax(160px, 1fr) minmax(160px, 1fr);
  gap: 16px;
  align-items: end;
}
.scan-row .field {
  margin: 0;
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
.scan-row .num {
  width: 90px;
}
@media (max-width: 720px) {
  .scan-row {
    grid-template-columns: 1fr;
  }
}
.save-state {
  margin-left: auto;
  font-size: 12.5px;
  color: var(--muted);
}
.save-state.saved {
  color: var(--ok);
  font-weight: 600;
}
.range-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin: 4px 0 6px;
}
.type-view,
.type-edit,
.type-edit__dates,
.type-edit__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.type-edit {
  gap: 6px 10px;
}
.type-view__own {
  font-weight: 600;
}
.type-dates input {
  width: 132px;
  padding: 4px 8px;
}
.btn--sm {
  padding: 5px 12px;
  font-size: 12.5px;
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
.type-scan {
  margin-top: 18px;
}
.type-scan h3 {
  font-size: 14px;
  margin: 0 0 4px;
}
.type-scan .ok {
  color: #15803d;
  font-weight: 600;
}
.type-scan .bad {
  color: #b91c1c;
}
.unit-row input:not(.num) {
  min-width: 0;
  flex: 1;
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
.info-cards {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
  gap: 12px;
}
.info-card {
  display: grid;
  gap: 4px;
  align-content: start;
  padding: 12px 14px;
  border-radius: 10px;
  background: var(--bg);
  font-size: 13px;
}
.footer {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
/* ---- compact log + pagination */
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
.table.log .timeline {
  font-size: 11.5px;
}
.table.log .detail {
  padding: 10px 12px;
}
.pager {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  margin-top: 10px;
}
.pages {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}
.page-btn {
  font: inherit;
  font-size: 12.5px;
  min-width: 32px;
  height: 30px;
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
/* add-on: edit "Scanned up to AlterID" */
.scan-edit__input {
  width: 110px;
  padding: 4px 8px;
}
.scan-edit__actions {
  white-space: nowrap;
  text-align: right;
}
.scan-edit__note.warn-text {
  color: var(--warn);
}
.scan-edit__note {
  margin: 8px 0 0;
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
.not-set {
  color: #b45309;
  font-weight: 600;
}
.help.warn {
  color: var(--warn);
}
.help.ok {
  color: var(--ok);
}
.pdf-info {
  font-size: 13.5px;
}
.wrap {
  flex-wrap: wrap;
}
.inline {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}
.num {
  width: 90px;
}
.check {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  font-size: 13.5px;
}
.check input {
  margin-top: 3px;
  width: 16px;
  height: 16px;
  accent-color: var(--accent);
}
.paused {
  display: grid;
  gap: 6px;
  justify-items: start;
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
.rule-cols {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 18px;
  align-items: start;
}
.rule-col {
  display: grid;
  gap: 14px;
  align-content: start;
  min-width: 0;
}
.amount-pair {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}
.rule-col textarea {
  width: 100%;
  box-sizing: border-box;
}
.send-from {
  margin-left: auto;
}
@media (max-width: 720px) {
  .rule-cols {
    grid-template-columns: 1fr;
  }
}
.rule-form {
  display: grid;
  gap: 14px;
  background: var(--bg);
  border-radius: 10px;
  padding: 14px;
  margin: 10px 0 14px;
}
.rule-form input,
.rule-form select {
  background: var(--surface);
}
.contact {
  border: 1px solid var(--line);
  border-radius: 8px;
  padding: 8px 12px 12px;
  margin: 0;
  display: grid;
  gap: 8px;
  align-content: start;
}
.contact legend {
  font-size: 12.5px;
  font-weight: 600;
  padding: 0 4px;
}
.req {
  color: var(--bad);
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
.link {
  font: inherit;
  background: none;
  border: none;
  color: var(--accent);
  cursor: pointer;
  padding: 2px 6px;
  font-weight: 600;
}
.link--bad {
  color: var(--bad);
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
.r {
  text-align: right;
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
  white-space: nowrap;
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
  gap: 10px;
}
.detail-head {
  display: flex;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.timeline {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 6px;
  font-size: 12.5px;
}
.timeline li {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 10px;
  padding-left: 12px;
  border-left: 2px solid var(--line);
}
.timeline .ev--YES,
.timeline .ev--POSTED {
  border-left-color: var(--ok);
}
.timeline .ev--NO,
.timeline .ev--POST_FAILED,
.timeline .ev--CANCELLED {
  border-left-color: var(--bad);
}
.timeline .ev--IGNORED_REPLY,
.timeline .ev--DRY_RUN,
.timeline .ev--NO_RULE {
  border-left-color: var(--warn);
}
.when {
  color: var(--muted);
  min-width: 150px;
}
.ev {
  font-weight: 600;
}
.lvl {
  text-transform: capitalize;
  color: var(--muted);
}
.who {
  color: var(--info);
}
.raw {
  flex-basis: 100%;
  margin: 2px 0 0;
  max-height: 120px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: var(--font-mono);
  font-size: 11.5px;
  color: var(--muted);
  background: var(--surface);
  border-radius: 6px;
  padding: 6px 8px;
}
.btn--danger-outline {
  background: transparent;
  border-color: var(--bad);
  color: var(--bad);
}
.help.bad {
  color: var(--bad);
}
textarea.invalid {
  border-color: var(--bad);
}
</style>
