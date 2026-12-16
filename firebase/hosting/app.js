// Admin page for the connector's licenses (Firestore serials/<Tally serial>).
// Sign-in with Google; the Firestore rules let only the admin account read the list
// and write. Plain JavaScript, Firebase SDK from Google's CDN, no build step.
import { initializeApp } from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-app.js';
import { getAuth, GoogleAuthProvider, onAuthStateChanged, signInWithPopup, signOut } from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-auth.js';
import {
  collection, deleteDoc, doc, getDoc, getDocs, getFirestore, onSnapshot, orderBy, query, setDoc,
} from 'https://www.gstatic.com/firebasejs/13.5.1/firebase-firestore.js';

const ADMIN = 'dev.gseven@gmail.com'; // must match firestore.rules
const app = initializeApp({
  apiKey: 'AIzaSyCQ9mUL70wl7QItuC1V8ycpJ8wpWmAPRS4',
  authDomain: 'gseventallysync.firebaseapp.com',
  projectId: 'gseventallysync',
  storageBucket: 'gseventallysync.firebasestorage.app',
  messagingSenderId: '1000235130948',
  appId: '1:1000235130948:web:20b259209e24bd33af5c11',
});
const auth = getAuth(app);
const db = getFirestore(app);

const $ = (id) => document.getElementById(id);
let serials = []; // [{ id, ...data }]
let trials = []; // [{ id, ...data }]
let trialDays = 7; // public/settings.trial_days
let stopList = null;
let stopTrials = null;
let editing = null; // serial id being edited, or null for a new one

// ------------------------------------------------------------------ dates (India)

const TZ = 'Asia/Kolkata';
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const dayNumber = (d) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) / 86_400_000;
const daysLeft = (end) => (end ? dayNumber(end) - dayNumber(today()) + 1 : null); // end date counts
function addMonths(date, months) {
  const [y, m, d] = date.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1 + months, d));
  return t.toISOString().slice(0, 10);
}
const asText = (v) => (v && typeof v.toDate === 'function' ? new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(v.toDate()) : typeof v === 'string' ? v : '');
const pretty = (d) => (d ? new Date(`${d}T00:00:00Z`).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' }) : '—');

// What the connector does with this serial today.
function stateOf(s) {
  if (s.status !== 'Active') return s.status === 'Blocked' ? 'Blocked' : 'Not active';
  const start = asText(s.plan_start_date);
  const end = asText(s.plan_end_date);
  if (!end) return 'No plan';
  if (end < today()) return 'Expired';
  if (start && start > today()) return 'Not started';
  return daysLeft(end) <= 30 ? 'Expiring' : 'Active';
}

// ------------------------------------------------------------------ sign-in

$('sign-in').onclick = () => signInWithPopup(auth, new GoogleAuthProvider().setCustomParameters({ prompt: 'select_account' })).catch((e) => toast(e.message, true));
$('sign-out').onclick = () => signOut(auth);

onAuthStateChanged(auth, (user) => {
  stopList?.();
  stopList = null;
  stopTrials?.();
  stopTrials = null;
  $('who-email').textContent = user?.email ?? '';
  $('sign-out').hidden = !user;
  $('signed-out').hidden = Boolean(user);
  const admin = user && user.email === ADMIN && user.emailVerified;
  $('no-access').hidden = !user || admin;
  $('app').hidden = !admin;
  if (admin) listen();
});

function listen() {
  stopList = onSnapshot(
    query(collection(db, 'serials'), orderBy('plan_end_date')),
    (snap) => {
      serials = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      render();
    },
    (e) => toast(`Cannot read serials: ${e.message}`, true),
  );
  stopTrials = onSnapshot(
    collection(db, 'trials'),
    (snap) => {
      trials = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      renderTrials();
    },
    (e) => toast(`Cannot read trials: ${e.message}`, true),
  );
  getDoc(doc(db, 'public', 'settings'))
    .then((d) => {
      trialDays = Math.min(90, Math.max(1, Math.trunc(Number(d.data()?.trial_days)) || 7));
      renderTrials();
    })
    .catch(() => {});
}

// ------------------------------------------------------------------ free trials

function renderTrials() {
  const rows = [...trials].sort((a, b) => (b.started_at?.toMillis?.() ?? 0) - (a.started_at?.toMillis?.() ?? 0));
  $('trial-rows').replaceChildren(
    ...rows.map((t) => {
      const start = t.started_at?.toDate ? asText(t.started_at) : '';
      const end = start ? addDays(start, trialDays - 1) : '';
      const left = daysLeft(end);
      const paid = serials.some((s) => s.id === t.id);
      const state = paid ? 'Converted' : t.status === 'Blocked' ? 'Blocked' : left !== null && left < 1 ? 'Expired' : 'Active';
      const actions = el('td', { class: 'actions-cell' });
      if (!paid) {
        const convert = el('button', { type: 'button', class: 'small primary' }, 'Convert to paid');
        convert.onclick = () => openSerial(null, t.id);
        const block = el('button', { type: 'button', class: 'small ghost' }, t.status === 'Blocked' ? 'Unblock' : 'Block');
        block.onclick = () => setTrialStatus(t.id, t.status === 'Blocked' ? 'Active' : 'Blocked');
        actions.append(convert, block);
      }
      const remove = el('button', { type: 'button', class: 'small ghost danger' }, 'Delete');
      remove.onclick = () => deleteTrial(t.id);
      actions.append(remove);
      return el('tr', {},
        el('td', { class: 'mono' }, t.id),
        el('td', {}, t.pc_name || '—'),
        el('td', {}, pretty(start)),
        el('td', {}, pretty(end)),
        el('td', { class: 'num' }, left === null ? '—' : left < 1 ? 'ended' : String(left)),
        el('td', {}, el('span', { class: `badge ${state.toLowerCase()}` }, state)),
        actions,
      );
    }),
  );
  $('trials-empty').hidden = trials.length > 0;
}

async function setTrialStatus(id, status) {
  try {
    await setDoc(doc(db, 'trials', id), { status }, { merge: true });
    toast(status === 'Blocked' ? `Trial ${id} blocked: its PC stops within an hour.` : `Trial ${id} unblocked.`);
  } catch (e) {
    toast(e.message, true);
  }
}

async function deleteTrial(id) {
  if (!confirm(`Delete the trial of ${id}?\n\nIts PC stops within an hour, and this Tally serial can start a NEW free trial. To stop it for good, use Block instead.`)) return;
  try {
    await deleteDoc(doc(db, 'trials', id));
    toast(`Trial ${id} deleted.`);
  } catch (e) {
    toast(e.message, true);
  }
}

// ------------------------------------------------------------------ list

$('search').oninput = render;
$('filter').onchange = render;

function render() {
  const q = $('search').value.trim().toLowerCase();
  const f = $('filter').value;
  const rows = serials.filter((s) => {
    const st = stateOf(s);
    if (f !== 'all' && !(f === st || (f === 'Active' && st === 'Expiring'))) return false;
    return !q || [s.id, s.customer_name, s.plan].some((v) => String(v ?? '').toLowerCase().includes(q));
  });

  const counts = serials.reduce((c, s) => ((c[stateOf(s)] = (c[stateOf(s)] ?? 0) + 1), c), {});
  $('stats').replaceChildren(
    ...[['Total', serials.length], ['Active', (counts.Active ?? 0) + (counts.Expiring ?? 0)], ['Ending in 30 days', counts.Expiring ?? 0], ['Expired', counts.Expired ?? 0], ['Blocked', counts.Blocked ?? 0]]
      .map(([label, n]) => el('div', { class: 'stat' }, el('span', { class: 'muted small' }, label), el('strong', {}, String(n)))),
  );

  $('rows').replaceChildren(
    ...rows.map((s) => {
      const st = stateOf(s);
      const end = asText(s.plan_end_date);
      const left = daysLeft(end);
      const tr = el('tr', { tabindex: '0', title: 'Open' },
        el('td', { class: 'mono' }, s.id),
        el('td', {}, s.customer_name || '—'),
        el('td', {}, s.plan || '—'),
        el('td', {}, el('span', { class: `badge ${st.replace(' ', '-').toLowerCase()}` }, st)),
        el('td', {}, pretty(asText(s.plan_start_date))),
        el('td', {}, pretty(end)),
        el('td', { class: 'num' }, left === null ? '—' : left < 0 ? 'ended' : String(left)),
        el('td', { class: 'num' }, String(s.max_pcs ?? 1)),
        el('td', { class: 'num' }, String(s.max_whatsapp_accounts ?? 1)),
        el('td', { class: 'num' }, s.daily_message_limit ? String(s.daily_message_limit) : 'no limit'),
        el('td', {}, s.api_enabled === false ? 'Off' : 'On'),
      );
      tr.onclick = () => openSerial(s.id);
      tr.onkeydown = (e) => e.key === 'Enter' && openSerial(s.id);
      return tr;
    }),
  );
  $('empty').hidden = serials.length > 0;
  renderTrials();
}

// ------------------------------------------------------------------ add / edit

const form = $('serial-form');
$('new-serial').onclick = () => openSerial(null);
for (const b of document.querySelectorAll('[data-add]')) {
  b.onclick = () => {
    const base = form.plan_end_date.value || form.plan_start_date.value || today();
    form.plan_end_date.value = addMonths(base, Number(b.dataset.add));
  };
}
for (const b of document.querySelectorAll('[data-close]')) b.onclick = () => b.closest('dialog').close();

// id: an existing serial to edit; newSerial: a new one with this number (Convert to paid)
async function openSerial(id, newSerial = null) {
  editing = id;
  form.reset();
  $('serial-error').hidden = true;
  $('serial-title').textContent = id ? `Serial ${id}` : 'New serial';
  form.serial.readOnly = Boolean(id);
  $('delete-serial').hidden = !id;
  $('pcs-box').hidden = !id;
  if (id) {
    const s = serials.find((x) => x.id === id) ?? {};
    form.serial.value = id;
    form.status.value = s.status === 'Blocked' ? 'Blocked' : 'Active';
    form.daily_message_limit.value = s.daily_message_limit ?? 0;
    form.plan_start_date.value = asText(s.plan_start_date);
    form.plan_end_date.value = asText(s.plan_end_date);
    form.customer_name.value = s.customer_name ?? '';
    form.plan.value = s.plan ?? '';
    form.max_pcs.value = s.max_pcs ?? '';
    form.max_whatsapp_accounts.value = s.max_whatsapp_accounts ?? '';
    form.api_enabled.checked = s.api_enabled !== false;
    loadPcs(id);
  } else {
    if (newSerial) form.serial.value = newSerial;
    form.plan_start_date.value = today();
    form.plan_end_date.value = addDays(addMonths(today(), 12), -1); // one year, end date included
  }
  $('serial-dialog').showModal();
  (id ? form.plan_end_date : form.serial).focus();
}

function addDays(date, days) {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

form.onsubmit = async (e) => {
  e.preventDefault();
  const err = $('serial-error');
  err.hidden = true;
  const id = (editing ?? form.serial.value).replace(/[\s-]/g, '');
  const start = form.plan_start_date.value;
  const end = form.plan_end_date.value;
  const fail = (m) => ((err.textContent = m), (err.hidden = false));
  if (!/^\d{6,20}$/.test(id)) return fail('The Tally serial must be 6 to 20 digits.');
  if (!start || !end) return fail('Enter the plan start and end dates.');
  if (end < start) return fail('The plan end must be on or after the start.');
  const data = {
    status: form.status.value,
    plan_start_date: start,
    plan_end_date: end,
    daily_message_limit: Math.max(0, Math.trunc(Number(form.daily_message_limit.value) || 0)),
  };
  const text = (v) => v.trim();
  if (text(form.customer_name.value)) data.customer_name = text(form.customer_name.value);
  if (text(form.plan.value)) data.plan = text(form.plan.value);
  if (form.max_pcs.value) data.max_pcs = Math.min(50, Math.max(1, Math.trunc(Number(form.max_pcs.value))));
  if (form.max_whatsapp_accounts.value) data.max_whatsapp_accounts = Math.max(1, Math.trunc(Number(form.max_whatsapp_accounts.value)));
  if (!form.api_enabled.checked) data.api_enabled = false;

  $('save-serial').disabled = true;
  try {
    if (!editing && (await getDoc(doc(db, 'serials', id))).exists()) return fail(`Serial ${id} already exists. Open it from the list to change it.`);
    await setDoc(doc(db, 'serials', id), data); // the whole record (fields left empty use the defaults)
    $('serial-dialog').close();
    toast(editing ? `Serial ${id} saved.` : `Serial ${id} added. The customer can activate now.`);
  } catch (e2) {
    fail(e2.code === 'permission-denied' ? 'Not allowed: check that you are signed in with the admin account.' : e2.message);
  } finally {
    $('save-serial').disabled = false;
  }
};

$('delete-serial').onclick = async () => {
  const id = editing;
  if (!confirm(`Delete serial ${id}?\n\nIts PCs stop working at their next check (within an hour). This cannot be undone.`)) return;
  try {
    const pcs = await getDocs(collection(db, 'serials', id, 'pcs'));
    await Promise.all(pcs.docs.map((d) => deleteDoc(d.ref)));
    await deleteDoc(doc(db, 'serials', id));
    $('serial-dialog').close();
    toast(`Serial ${id} deleted.`);
  } catch (e) {
    toast(e.message, true);
  }
};

async function loadPcs(id) {
  const list = $('pcs');
  list.replaceChildren(el('li', { class: 'muted' }, 'Loading…'));
  try {
    const snap = await getDocs(collection(db, 'serials', id, 'pcs'));
    if (editing !== id) return;
    if (snap.empty) return list.replaceChildren(el('li', { class: 'muted' }, 'No PC has activated yet.'));
    list.replaceChildren(
      ...snap.docs.map((d) => {
        const p = d.data();
        const when = p.activated_at?.toDate ? p.activated_at.toDate().toLocaleString('en-IN', { timeZone: TZ }) : '';
        const reset = el('button', { type: 'button', class: 'ghost small' }, 'Reset');
        reset.onclick = async () => {
          if (!confirm(`Reset PC "${p.pc_name || 'unknown'}"?\n\nIt stops working at its next check, and another PC can activate in its place.`)) return;
          try {
            await deleteDoc(d.ref);
            toast('PC reset.');
            loadPcs(id);
          } catch (e) {
            toast(e.message, true);
          }
        };
        return el('li', {},
          el('span', { class: 'slot' }, `#${d.id}`),
          el('span', {}, el('strong', {}, p.pc_name || 'Unknown PC'), el('small', { class: 'muted' }, ` · app ${p.app_version || '?'} · activated ${when}`)),
          reset,
        );
      }),
    );
  } catch (e) {
    list.replaceChildren(el('li', { class: 'error' }, e.message));
  }
}

// ------------------------------------------------------------------ sales contact

const settingsForm = $('settings-form');
$('open-settings').onclick = async () => {
  settingsForm.reset();
  $('settings-error').hidden = true;
  try {
    const s = (await getDoc(doc(db, 'public', 'settings'))).data() ?? {};
    for (const k of ['sales_phone', 'sales_whatsapp', 'sales_email', 'sales_message']) settingsForm[k].value = s[k] ?? '';
    settingsForm.trials_enabled.checked = s.trials_enabled !== false;
    settingsForm.trial_api_enabled.checked = s.trial_api_enabled !== false;
    for (const k of ['trial_days', 'trial_daily_message_limit', 'trial_max_whatsapp_accounts']) settingsForm[k].value = s[k] ?? '';
  } catch (e) {
    toast(e.message, true);
  }
  $('settings-dialog').showModal();
};
settingsForm.onsubmit = async (e) => {
  e.preventDefault();
  const data = {};
  for (const k of ['sales_phone', 'sales_whatsapp', 'sales_email', 'sales_message']) {
    const v = settingsForm[k].value.trim();
    if (v) data[k] = v;
  }
  data.trials_enabled = settingsForm.trials_enabled.checked;
  data.trial_api_enabled = settingsForm.trial_api_enabled.checked;
  for (const [k, min, max] of [['trial_days', 1, 90], ['trial_daily_message_limit', 0, 1e9], ['trial_max_whatsapp_accounts', 1, 1000]]) {
    const raw = settingsForm[k].value.trim();
    if (raw === '') continue;
    const n = Math.trunc(Number(raw));
    if (!Number.isFinite(n) || n < min || n > max) {
      $('settings-error').textContent = `${k.replaceAll('_', ' ')} must be from ${min} to ${max}.`;
      $('settings-error').hidden = false;
      return;
    }
    data[k] = n;
  }
  try {
    await setDoc(doc(db, 'public', 'settings'), data);
    $('settings-dialog').close();
    trialDays = data.trial_days ?? 7;
    renderTrials();
    toast('Sales contact and trial settings saved.');
  } catch (e2) {
    $('settings-error').textContent = e2.message;
    $('settings-error').hidden = false;
  }
};

// ------------------------------------------------------------------ helpers

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  node.append(...children);
  return node;
}

let toastTimer;
function toast(message, bad = false) {
  const t = $('toast');
  t.textContent = message;
  t.className = `toast${bad ? ' bad' : ''}`;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), bad ? 8000 : 4000);
}
