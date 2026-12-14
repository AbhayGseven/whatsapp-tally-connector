<script setup>
import { computed, reactive, ref, toRef, watch } from 'vue';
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
const syncState = ref(null);
// Scan progress per voucher type of the current rules: [{ voucherType, lastAlterId, lastSyncAt, lastFound, lastError }]
const typeSync = ref([]);
const postingPaused = ref(null);
const resuming = ref(false);
async function resumePosting() {
  if (!window.confirm('Did you delete the extra voucher(s) in the Day Book? Approved vouchers will now be made Regular in Tally.')) return;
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

function applySettings(s) {
  Object.assign(settings, {
    enabled: s.enabled,
    syncIntervalMin: s.syncIntervalMin,
  });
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

async function saveSettings() {
  savingSettings.value = true;
  settingsMsg.value = null;
  try {
    // Plain copy: reactive objects cannot cross the Electron bridge.
    applySettings(await api().saveSettings(companyId.value, { ...settings }));
    settingsMsg.value = { tone: 'ok', text: 'Settings saved.' };
  } catch (error) {
    settingsMsg.value = { tone: 'bad', text: error.message };
  } finally {
    savingSettings.value = false;
  }
}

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

const emptyRule = () => ({
  id: '',
  voucherType: '',
  minAmount: '0',
  amountLimit: '',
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
    amountLimit: String(r.amountLimit),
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
  if (!window.confirm(`Delete the rule "${r.voucherType} ${range(r)}"?`)) return;
  try {
    rules.value = await api().deleteRule(companyId.value, r.id);
    rulesMsg.value = { tone: 'ok', text: 'Rule deleted.' };
  } catch (error) {
    rulesMsg.value = { tone: 'bad', text: error.message };
  }
}

const money = (v) => `₹${Number(v || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const range = (r) => `${money(r.minAmount ?? r.rangeFrom ?? 0)} – ${money(r.amountLimit)}`;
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
      ? { tone: 'ok', text: `Scan done: ${r.found ?? 0} changed voucher(s), ${r.created ?? 0} new approval(s), ${r.sent ?? 0} sent.` }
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
  if (kind === 'cancel' && !window.confirm(`Cancel ${a.code}? The voucher stays Optional in Tally.`)) return;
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
      <h2>Settings · {{ company?.name }}</h2>
      <p v-if="settingsMsg" class="alert" :class="`alert--${settingsMsg.tone}`">{{ settingsMsg.text }}</p>

      <form class="settings" @submit.prevent="saveSettings">
        <label class="enable" :class="{ on: settings.enabled }">
          <input v-model="settings.enabled" type="checkbox" />
          <span>
            <strong>Enable Voucher Approval</strong> for this company
            <span class="help block">{{ settings.enabled ? 'On — Optional vouchers in Tally are sent for approval automatically.' : 'Off — Tally is not scanned for this company.' }}</span>
          </span>
        </label>

        <fieldset class="group">
          <legend>Scanning</legend>
          <div class="cols">
            <label class="field">
              <span class="label">Scan Tally for new vouchers every</span>
              <span class="unit-row">
                <input v-model.number="settings.syncIntervalMin" type="number" min="1" max="1440" class="num" required />
                <span>minutes</span>
              </span>
              <span class="help">Default 5 minutes.</span>
            </label>
          </div>
          <p class="help">Approvals are sent from this company's WhatsApp number (one number per company). Message text and reminder are set in each approval rule below.</p>
        </fieldset>

        <div class="footer">
          <button type="submit" class="btn btn--primary" :disabled="savingSettings">
            {{ savingSettings ? 'Saving…' : 'Save settings' }}
          </button>
          <button type="button" class="btn" :disabled="scanning || !settings.enabled" :title="settings.enabled ? '' : 'Enable and save first'" @click="scanNow">
            {{ scanning ? 'Scanning Tally…' : 'Scan now' }}
          </button>
          <span class="muted small">
            Last scan: {{ time(syncState?.lastSyncAt) }} · Last AlterID: <span class="mono">{{ syncState?.lastAlterId ?? 0 }}</span>
          </span>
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
              </tr>
            </thead>
            <tbody>
              <tr v-for="t in typeSync" :key="t.voucherType">
                <td><strong>{{ t.voucherType }}</strong></td>
                <td class="mono">{{ t.lastAlterId }}</td>
                <td>{{ time(t.lastSyncAt) }}</td>
                <td>{{ t.lastSyncAt ? t.lastFound : '—' }}</td>
                <td>
                  <span v-if="t.lastError" class="bad">{{ t.lastError }}</span>
                  <span v-else-if="t.lastSyncAt" class="ok">OK</span>
                  <span v-else class="muted">Not scanned yet (first scan reads its Optional vouchers)</span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </form>
    </section>

    <!-- ============================== RULES ============================== -->
    <section class="card">
      <div class="head">
        <h2>Approval rules · {{ company?.name }}</h2>
        <button v-if="!editing" type="button" class="btn btn--primary" @click="newRule">+ Add rule</button>
      </div>
      <p class="muted small">
        A rule works when the voucher amount is <strong>between its Min and Max amount</strong> (both included).
        Example: Sales ₹0 – ₹1,000 → Checker Ramesh, Approver Accounts Group; Sales ₹1,000.01 – ₹1,00,000 → Checker Suresh,
        Approver Owner. A voucher that no rule covers is logged as "No rule" and not sent.
        If two rules cover the same amount, the one with the lower Max is used.
      </p>
      <p v-if="rulesMsg" class="alert" :class="`alert--${rulesMsg.tone}`">{{ rulesMsg.text }}</p>

      <!-- Add / edit form -->
      <form v-if="editing" class="rule-form" @submit.prevent="saveRule">
        <div class="grid">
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

          <div class="field">
            <span class="label">Amount range (₹)</span>
            <span class="unit-row">
              <input v-model="form.minAmount" inputmode="decimal" placeholder="Min, e.g. 0" aria-label="Min amount" />
              <span>to</span>
              <input v-model="form.amountLimit" inputmode="decimal" placeholder="Max, e.g. 100000" aria-label="Max amount" required />
            </span>
            <span class="help">Min – Max: vouchers with an amount in this range use this rule (Min and Max included).</span>
          </div>
        </div>

        <div class="grid">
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

        <div class="grid">
          <label class="field">
            <span class="label">Send approvals from</span>
            <input :value="companyNumber ? numberLabel(companyNumber) : 'No WhatsApp number'" readonly disabled />
            <span v-if="!companyNumber" class="help warn">
              No WhatsApp number linked to this company. <router-link to="/whatsapp">Connect WhatsApp</router-link>
            </span>
            <span class="help">Automatic: this company's WhatsApp number (one number per company). Replies come back to it.</span>
          </label>

          <label class="field">
            <span class="label">Reminder if no reply after</span>
            <span class="unit-row">
              <input v-model.number="form.reminderHours" type="number" min="0" max="168" step="0.5" class="num" />
              <span>hours</span>
            </span>
            <span class="help">0 = no reminders.</span>
          </label>

          <label class="field">
            <span class="label">Message text (optional)</span>
            <textarea
              v-model="form.messageTemplate"
              rows="3"
              maxlength="1000"
              :placeholder="DEFAULT_MESSAGE"
              :class="{ invalid: templateError }"
            ></textarea>
            <span v-if="templateError" class="help bad">{{ templateError }}</span>
            <span class="help">Empty = the standard message. Must contain {id}. Placeholders: {level} {id} {voucher_id} {type} {number} {date} {party} {amount}</span>
          </label>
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
