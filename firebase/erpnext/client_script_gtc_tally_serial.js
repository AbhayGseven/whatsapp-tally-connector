// Client Script (Form) for the Single DocType "gtc-connector_tally_serial".
// Licences of WhatsApp Tally Connector from Firebase, in the HTML field "licences_html":
// cards, a table with View / Edit / Delete (and trial) icons, and pagination.
//   read  : Server Script API "gtc_licences"
//   change: Server Script API "gtc_licence_save" (System Manager; Firebase checks the token)
// Filters and pages work in the browser (no new call); Refresh reads Firebase again.
// The form itself is never saved.

const GTC = {
  rows: [],
  readAt: null,
  trialSettings: { days: 7, daily_limit: 0, max_whatsapp: 1, api: true },
  sort: { key: 'end', asc: true },
  page: 1,
  pageSize: 10,
  timer: null,
};

const GTC_STATES = {
  Active: ['#176b3a', '#dff3e6'],
  'Ending soon': ['#8a5a00', '#fdf1d7'],
  Expired: ['#a1251b', '#fbe2e0'],
  Blocked: ['#a1251b', '#fbe2e0'],
  'Not started': ['#1d4f91', '#e3edfb'],
  'No plan': ['#44514c', '#eef1f0'],
  'Trial running': ['#1d4f91', '#e3edfb'],
  Converted: ['#44514c', '#eef1f0'],
};

// Small line icons (24 x 24, current colour).
const GTC_ICON = {
  eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>',
  trash: '<path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6M14 11v6"/>',
  lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
  unlock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 7.5-2"/>',
  plus: '<circle cx="12" cy="12" r="9"/><path d="M12 8v8M8 12h8"/>',
  reset: '<path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v5h5"/>',
};
const gtcSvg = (name) =>
  `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${GTC_ICON[name]}</svg>`;

const GTC_CSS = `
.gtc { --gtc-line: var(--border-color, #e3e7ee); --gtc-head: var(--subtle-fg, #f6f7f9); --gtc-zebra: var(--subtle-accent, #fafbfc); }
.gtc-cards { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 10px; margin-bottom: 16px; }
.gtc-card { border: 1px solid var(--gtc-line); border-radius: 12px; padding: 12px 14px; background: var(--card-bg, #fff); cursor: pointer; transition: box-shadow .15s, border-color .15s; }
.gtc-card:hover { box-shadow: 0 2px 10px rgba(0,0,0,.06); }
.gtc-card.on { border-color: var(--primary, #2490ef); box-shadow: 0 0 0 1px var(--primary, #2490ef) inset; }
.gtc-card .l { font-size: 12px; color: var(--text-muted, #6c7680); }
.gtc-card .n { font-size: 24px; font-weight: 600; line-height: 1.3; }
.gtc-bar { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; font-size: 12px; color: var(--text-muted, #6c7680); }
.gtc-wrap { border: 1px solid var(--gtc-line); border-radius: 12px; overflow: auto; max-height: 70vh; background: var(--card-bg, #fff); }
table.gtc-t { width: 100%; border-collapse: separate; border-spacing: 0; font-size: 13px; }
.gtc-t th { position: sticky; top: 0; z-index: 1; background: var(--gtc-head); color: var(--text-muted, #6c7680); font-weight: 600; font-size: 12px;
  text-align: left; padding: 10px 12px; border-bottom: 1px solid var(--gtc-line); white-space: nowrap; cursor: pointer; user-select: none; }
.gtc-t th.nosort { cursor: default; }
.gtc-t td { padding: 9px 12px; border-bottom: 1px solid var(--gtc-line); white-space: nowrap; vertical-align: middle; }
.gtc-t tbody tr:nth-child(even) td { background: var(--gtc-zebra); }
.gtc-t tbody tr:hover td { background: var(--highlight-color, #f0f4ff); }
.gtc-t tbody tr:last-child td { border-bottom: 0; }
.gtc-t .num { text-align: right; font-variant-numeric: tabular-nums; }
.gtc-t .serial { font-family: var(--font-family-monospace, monospace); font-weight: 600; }
.gtc-t .sub { display: block; font-size: 11.5px; color: var(--text-muted, #6c7680); }
.gtc-badge { display: inline-block; padding: 2px 9px; border-radius: 999px; font-size: 11.5px; font-weight: 600; }
.gtc-type { display: inline-block; padding: 1px 7px; border-radius: 6px; font-size: 11px; font-weight: 600; border: 1px solid var(--gtc-line); }
.gtc-acts { display: flex; gap: 4px; justify-content: flex-end; }
.gtc-ib { display: inline-flex; align-items: center; justify-content: center; width: 30px; height: 30px; border-radius: 8px; border: 1px solid transparent;
  background: transparent; color: var(--text-muted, #6c7680); cursor: pointer; }
.gtc-ib:hover { background: var(--gtc-head); border-color: var(--gtc-line); color: var(--text-color, #1f272e); }
.gtc-ib.danger:hover { color: #c4321f; border-color: #f2c6c0; background: #fdeeec; }
.gtc-ib.primary:hover { color: var(--primary, #2490ef); }
.gtc-pager { display: flex; justify-content: space-between; align-items: center; margin-top: 10px; font-size: 12.5px; color: var(--text-muted, #6c7680); flex-wrap: wrap; gap: 8px; }
.gtc-pages { display: flex; gap: 4px; align-items: center; }
.gtc-pb { min-width: 32px; height: 30px; padding: 0 8px; border-radius: 8px; border: 1px solid var(--gtc-line); background: var(--card-bg, #fff); color: inherit; cursor: pointer; }
.gtc-pb.on { background: var(--primary, #2490ef); border-color: var(--primary, #2490ef); color: #fff; font-weight: 600; }
.gtc-pb:disabled { opacity: .45; cursor: default; }
.gtc-size { height: 30px; border-radius: 8px; border: 1px solid var(--gtc-line); background: var(--card-bg, #fff); color: inherit; padding: 0 6px; }
.gtc-empty { padding: 40px; text-align: center; color: var(--text-muted, #6c7680); }
@media (max-width: 900px) { .gtc-cards { grid-template-columns: repeat(3, minmax(0, 1fr)); } }
`;

const gtcEsc = (v) => frappe.utils.escape_html(v === null || v === undefined || v === '' ? '—' : String(v));
const gtcDate = (d) => (d ? frappe.datetime.str_to_user(d) : '—');

function gtcBadge(state) {
  const [fg, bg] = GTC_STATES[state] || ['#44514c', '#eef1f0'];
  return `<span class="gtc-badge" style="color:${fg};background:${bg}">${gtcEsc(state)}</span>`;
}

function gtcDays(r) {
  if (r.days_left === null || r.days_left === undefined) return '—';
  if (r.days_left < 1) return '<span style="color:#a1251b">ended</span>';
  const color = r.days_left <= 7 ? '#a1251b' : r.days_left <= 30 ? '#8a5a00' : 'inherit';
  return `<span style="color:${color};font-weight:${r.days_left <= 30 ? 600 : 400}">${r.days_left}</span>`;
}

// ------------------------------------------------------------------ filters, sort, page

function gtcFiltered(frm) {
  const q = (frm.doc.search || '').trim().toLowerCase();
  const type = frm.doc.licence_type || 'All';
  const status = frm.doc.status || 'All';
  const from = frm.doc.end_from;
  const to = frm.doc.end_to;
  return GTC.rows.filter((r) => {
    if (q && !`${r.serial} ${r.customer} ${r.plan} ${r.pc_name || ''}`.toLowerCase().includes(q)) return false;
    const trial = r.type === 'Trial' || r.given_trial;
    if (type === 'Paid' && trial) return false;
    if (type === 'Free trial' && !trial) return false;
    if (status === 'Active' && !['Active', 'Ending soon', 'Trial running'].includes(r.state)) return false;
    if (status === 'Ending in 30 days' && r.state !== 'Ending soon') return false;
    if (status === 'Expired' && r.state !== 'Expired') return false;
    if (status === 'Blocked' && r.state !== 'Blocked') return false;
    if (from && (!r.end || r.end < from)) return false;
    if (to && (!r.end || r.end > to)) return false;
    return true;
  });
}

function gtcSorted(rows) {
  const { key, asc } = GTC.sort;
  const val = (r) => (r[key] === null || r[key] === undefined ? '' : r[key]);
  return [...rows].sort((a, b) => {
    const x = val(a);
    const y = val(b);
    const c = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true });
    return asc ? c : -c;
  });
}

// ------------------------------------------------------------------ drawing

function gtcRender(frm) {
  const wrap = frm.fields_dict.licences_html.$wrapper;
  const all = GTC.rows;
  const count = (fn) => all.filter(fn).length;
  const type = frm.doc.licence_type || 'All';
  const status = frm.doc.status || 'All';
  const cards = [
    ['Total', all.length, 'All', type === 'All' && status === 'All'],
    ['Active', count((r) => ['Active', 'Ending soon', 'Trial running'].includes(r.state)), 'Active', type === 'All' && status === 'Active'],
    ['Ending in 30 days', count((r) => r.state === 'Ending soon'), 'Ending in 30 days', status === 'Ending in 30 days'],
    ['Expired', count((r) => r.state === 'Expired'), 'Expired', status === 'Expired'],
    ['Blocked', count((r) => r.state === 'Blocked'), 'Blocked', status === 'Blocked'],
    ['Free trials', count((r) => r.type === 'Trial' || r.given_trial), 'trial', type === 'Free trial'],
  ];

  const rows = gtcSorted(gtcFiltered(frm));
  const pages = Math.max(1, Math.ceil(rows.length / GTC.pageSize));
  GTC.page = Math.min(Math.max(1, GTC.page), pages);
  const first = (GTC.page - 1) * GTC.pageSize;
  const shown = rows.slice(first, first + GTC.pageSize);

  const cols = [
    ['_n', '#', 'num nosort'], ['serial', 'Tally serial'], ['type', 'Type'], ['customer', 'Customer / plan'], ['state', 'Status'],
    ['start', 'Start'], ['end', 'End'], ['days_left', 'Days left', 'num'], ['max_pcs', 'PCs', 'num'],
    ['daily_limit', 'Daily limit', 'num'], ['api', 'API'], ['_a', 'Actions', 'nosort'],
  ];
  const arrow = (k) => (GTC.sort.key === k ? (GTC.sort.asc ? ' ▲' : ' ▼') : '');
  const head = cols.map(([k, l, cls = '']) => `<th class="${cls}" ${cls.includes('nosort') ? '' : `data-sort="${k}"`}>${l}${cls.includes('nosort') ? '' : arrow(k)}</th>`).join('');

  const act = (a, icon, title, cls = '') => `<button class="gtc-ib ${cls}" data-act="${a}" title="${title}">${gtcSvg(icon)}</button>`;
  const body = shown.map((r, i) => {
    const key = `${gtcEsc(r.serial)}|${r.type}`;
    const actions = r.type === 'Trial'
      ? act('view', 'eye', __('View')) + act('edit', 'edit', __('Edit trial'), 'primary') +
        (r.state === 'Converted' ? '' : act('convert', 'plus', __('Convert to paid'), 'primary')) +
        act('trial_status', r.status === 'Blocked' ? 'unlock' : 'lock', r.status === 'Blocked' ? __('Unblock') : __('Block')) +
        act('trial_delete', 'trash', __('Delete trial'), 'danger')
      : act('view', 'eye', __('View')) + act('edit', 'edit', __('Edit'), 'primary') +
        (r.given_trial ? act('convert', 'plus', __('Convert to paid'), 'primary') : '') +
        act('serial_delete', 'trash', __('Delete'), 'danger');
    const who = r.type === 'Trial'
      ? `${gtcEsc(r.pc_name ? `PC: ${r.pc_name}` : '')}<span class="sub">${gtcEsc(r.plan)}</span>`
      : `${gtcEsc(r.customer)}<span class="sub">${gtcEsc(r.plan)}</span>`;
    return `<tr data-key="${key}">
      <td class="num">${first + i + 1}</td>
      <td class="serial">${gtcEsc(r.serial)}</td>
      <td><span class="gtc-type">${r.type === 'Trial' ? __('Trial') : r.given_trial ? __('Trial · given') : __('Paid')}</span></td>
      <td>${who}</td>
      <td>${gtcBadge(r.state)}</td>
      <td>${gtcDate(r.start)}</td>
      <td>${gtcDate(r.end)}</td>
      <td class="num">${gtcDays(r)}</td>
      <td class="num">${gtcEsc(r.max_pcs)}</td>
      <td class="num">${r.type === 'Trial' ? '—' : r.daily_limit ? r.daily_limit : __('no limit')}</td>
      <td>${r.type === 'Trial' ? '—' : r.api ? __('On') : __('Off')}</td>
      <td><div class="gtc-acts">${actions}</div></td>
    </tr>`;
  }).join('');

  // page buttons: first, last, current +- 2, with gaps
  const nums = [];
  for (let p = 1; p <= pages; p += 1) {
    if (p === 1 || p === pages || Math.abs(p - GTC.page) <= 2) nums.push(p);
    else if (nums[nums.length - 1] !== '…') nums.push('…');
  }
  const pager = `
    <div class="gtc-pager">
      <div>${rows.length ? __('Showing {0}–{1} of {2}', [first + 1, first + shown.length, rows.length]) : __('Nothing to show')}
        ${rows.length !== all.length ? ` · ${__('filtered from {0}', [all.length])}` : ''}</div>
      <div class="gtc-pages">
        <select class="gtc-size" title="${__('Rows per page')}">
          ${[10, 25, 50, 100].map((n) => `<option value="${n}" ${n === GTC.pageSize ? 'selected' : ''}>${n} / ${__('page')}</option>`).join('')}
        </select>
        <button class="gtc-pb" data-page="${GTC.page - 1}" ${GTC.page <= 1 ? 'disabled' : ''} title="${__('Previous')}">‹</button>
        ${nums.map((p) => (p === '…' ? '<span style="padding:0 4px">…</span>' : `<button class="gtc-pb ${p === GTC.page ? 'on' : ''}" data-page="${p}">${p}</button>`)).join('')}
        <button class="gtc-pb" data-page="${GTC.page + 1}" ${GTC.page >= pages ? 'disabled' : ''} title="${__('Next')}">›</button>
      </div>
    </div>`;

  wrap.html(`
    <style>${GTC_CSS}</style>
    <div class="gtc">
      <div class="gtc-cards">
        ${cards.map(([label, n, f, on]) => `<div class="gtc-card ${on ? 'on' : ''}" data-filter="${f}"><div class="l">${label}</div><div class="n">${n}</div></div>`).join('')}
      </div>
      <div class="gtc-bar">
        <span>${__('Licences in Firebase')}</span>
        <span>${__('read')} ${GTC.readAt ? frappe.datetime.prettyDate(GTC.readAt) : '—'}</span>
      </div>
      <div class="gtc-wrap">
        <table class="gtc-t">
          <thead><tr>${head}</tr></thead>
          <tbody>${body || `<tr><td colspan="${cols.length}" class="gtc-empty">${__('No licences match the filters.')}</td></tr>`}</tbody>
        </table>
      </div>
      ${pager}
    </div>`);

  wrap.find('th[data-sort]').on('click', function () {
    const k = $(this).data('sort');
    GTC.sort = { key: k, asc: GTC.sort.key === k ? !GTC.sort.asc : true };
    gtcRender(frm);
  });
  wrap.find('.gtc-ib').on('click', function () {
    const [serial, rtype] = String($(this).closest('tr').data('key')).split('|');
    const row = GTC.rows.find((x) => x.serial === serial && x.type === rtype);
    if (row) gtcAction(frm, $(this).data('act'), row);
  });
  wrap.find('.gtc-pb').on('click', function () {
    GTC.page = Number($(this).data('page'));
    gtcRender(frm);
  });
  wrap.find('.gtc-size').on('change', function () {
    GTC.pageSize = Number(this.value);
    GTC.page = 1;
    gtcRender(frm);
  });
  wrap.find('.gtc-card').on('click', function () {
    const f = $(this).data('filter');
    if (f === 'trial') gtcSet(frm, { licence_type: 'Free trial', status: 'All' });
    else gtcSet(frm, { licence_type: 'All', status: f });
  });
}

// Sets filter fields without making the form "Not Saved" (it is never saved).
function gtcSet(frm, values) {
  Object.assign(frm.doc, values);
  Object.keys(values).forEach((k) => frm.refresh_field(k));
  gtcClean(frm);
  GTC.page = 1;
  gtcRender(frm);
}

function gtcClean(frm) {
  frm.doc.__unsaved = 0;
  frm.page.clear_indicator();
}

// ------------------------------------------------------------------ view / edit

function gtcView(frm, r) {
  const line = (label, value) => `<tr><td class="text-muted" style="width:42%;padding:6px 10px">${label}</td><td style="padding:6px 10px">${value}</td></tr>`;
  const rows = r.type === 'Trial'
    ? [
      line(__('Tally serial'), `<b>${gtcEsc(r.serial)}</b>`), line(__('Type'), __('Free trial')), line(__('Status'), gtcBadge(r.state)),
      line(__('PC'), gtcEsc(r.pc_name)), line(__('App version'), gtcEsc(r.app_version)),
      line(__('Started (Google time)'), gtcEsc(r.started_at)),
      line(__('Trial length'), `${r.trial_days} ${__('days')} ${r.own_days ? __('(set for this trial)') : __('(general setting)')}`),
      line(__('Ends'), gtcDate(r.end)), line(__('Days left'), gtcDays(r)), line(__('Notes'), gtcEsc(r.notes)),
    ]
    : [
      line(__('Tally serial'), `<b>${gtcEsc(r.serial)}</b>`), line(__('Type'), __('Paid')), line(__('Status'), gtcBadge(r.state)),
      line(__('Customer'), gtcEsc(r.customer)), line(__('Plan'), gtcEsc(r.plan)),
      line(__('Plan start'), gtcDate(r.start)), line(__('Plan end'), gtcDate(r.end)), line(__('Days left'), gtcDays(r)),
      line(__('PCs allowed'), gtcEsc(r.max_pcs)), line(__('WhatsApp numbers allowed'), gtcEsc(r.max_whatsapp)),
      line(__('Daily message limit'), r.daily_limit ? r.daily_limit : __('no limit')), line(__('WhatsApp API'), r.api ? __('On') : __('Off')),
      line(__('Notes'), gtcEsc(r.notes)),
    ];
  const d = new frappe.ui.Dialog({
    title: __('Licence {0}', [r.serial]),
    fields: [{ fieldtype: 'HTML', fieldname: 'info' }],
  });
  d.fields_dict.info.$wrapper.html(`<table style="width:100%;font-size:13px">${rows.join('')}</table>`);
  if (r.type === 'Paid') {
    d.set_primary_action(__('Edit'), () => { d.hide(); gtcEdit(frm, r); });
    d.add_custom_action(__('Reset PCs'), () => { d.hide(); gtcAction(frm, 'reset_pcs', r); });
    if (r.given_trial) d.add_custom_action(__('Convert to paid'), () => { d.hide(); gtcConvertGiven(frm, r); });
  } else {
    d.set_primary_action(__('Edit'), () => { d.hide(); gtcTrialEdit(frm, r); });
    if (r.state !== 'Converted') d.add_custom_action(__('Convert to paid'), () => { d.hide(); gtcAction(frm, 'convert', r); });
  }
  d.show();
}

function gtcSave(frm, action, serial, data, then) {
  return frappe.call({ method: 'gtc_licence_save', args: { action, serial, data: JSON.stringify(data || {}) }, freeze: true, freeze_message: __('Saving in Firebase…') })
    .then((r) => {
      const res = (r.message && r.message.result) || {};
      frappe.show_alert({ message: res.message || __('Done.'), indicator: 'green' });
      if (then) then();
      gtcLoad(frm);
    });
}

// The paid serial dialog: new (row null; prefill: e.g. from a trial) or edit.
function gtcEdit(frm, row, prefill = {}, title = null) {
  const isNew = !row;
  const v = { ...(row || {}), ...prefill };
  const d = new frappe.ui.Dialog({
    title: title || (isNew ? __('New paid serial') : __('Edit {0}', [row.serial])),
    size: 'large',
    fields: [
      { fieldname: 'serial', fieldtype: 'Data', label: 'Tally serial', reqd: 1, read_only: !isNew, default: v.serial || '', description: '6-20 digits, as in TallyPrime' },
      { fieldname: 'status', fieldtype: 'Select', label: 'Status', options: 'Active\nBlocked', reqd: 1, default: v.status === 'Blocked' ? 'Blocked' : 'Active' },
      { fieldname: 'customer_name', fieldtype: 'Data', label: 'Customer', default: v.customer || '' },
      { fieldname: 'plan', fieldtype: 'Data', label: 'Plan', default: v.plan && v.type !== 'Trial' ? v.plan : 'Yearly' },
      { fieldtype: 'Column Break' },
      { fieldname: 'plan_start_date', fieldtype: 'Date', label: 'Plan start', reqd: 1, default: v.start || frappe.datetime.get_today() },
      { fieldname: 'plan_end_date', fieldtype: 'Date', label: 'Plan end', reqd: 1, default: v.end && v.type !== 'Trial' ? v.end : frappe.datetime.add_days(frappe.datetime.add_months(frappe.datetime.get_today(), 12), -1) },
      { fieldname: 'daily_message_limit', fieldtype: 'Int', label: 'Daily message limit (0 = no limit)', default: v.daily_limit || 0 },
      { fieldtype: 'Section Break' },
      { fieldname: 'max_pcs', fieldtype: 'Int', label: 'PCs allowed (1-50)', default: v.max_pcs || 1 },
      { fieldname: 'max_whatsapp_accounts', fieldtype: 'Int', label: 'WhatsApp numbers allowed', default: v.max_whatsapp || 1 },
      { fieldtype: 'Column Break' },
      { fieldname: 'api_enabled', fieldtype: 'Check', label: 'WhatsApp API allowed', default: v.api === false ? 0 : 1 },
      { fieldname: 'notes', fieldtype: 'Small Text', label: 'Notes', default: v.notes || '' },
    ],
    primary_action_label: isNew ? __('Add') : __('Save'),
    primary_action(values) {
      const data = { ...values };
      const serial = String(data.serial || '').replace(/[\s-]/g, '');
      delete data.serial;
      data.api_enabled = values.api_enabled ? 1 : 0;
      if (!isNew) {
        // empty optional fields are removed in Firebase
        for (const k of ['customer_name', 'plan', 'notes']) if (!data[k]) data[k] = null;
      }
      gtcSave(frm, isNew ? 'serial_create' : 'serial_update', serial, data, () => d.hide());
    },
  });
  d.show();
}

// Edit a free trial: block / unblock, its own length (extend it), notes.
function gtcTrialEdit(frm, row) {
  const d = new frappe.ui.Dialog({
    title: __('Edit trial {0}', [row.serial]),
    fields: [
      { fieldname: 'info', fieldtype: 'HTML', options: `<div class="text-muted small" style="margin-bottom:8px">${__('Started {0} on PC {1}. The start and the PC cannot change.', [gtcDate(row.start), gtcEsc(row.pc_name)])}</div>` },
      { fieldname: 'status', fieldtype: 'Select', label: 'Status', options: 'Active\nBlocked', reqd: 1, default: row.status === 'Blocked' ? 'Blocked' : 'Active' },
      { fieldname: 'trial_days', fieldtype: 'Int', label: 'Trial length in days (1-90)', reqd: 1, default: row.trial_days,
        description: __('Counted from the start day. Ends on: {0}', [gtcDate(row.end)]) },
      { fieldname: 'notes', fieldtype: 'Small Text', label: 'Notes', default: row.notes || '' },
    ],
    primary_action_label: __('Save'),
    primary_action(values) {
      const days = Number(values.trial_days);
      if (!(days >= 1 && days <= 90)) return frappe.msgprint(__('Trial length must be 1 to 90 days.'));
      const data = { status: values.status, notes: values.notes || '' };
      if (days !== row.trial_days || row.own_days) data.trial_days = days; // keep following the general length if unchanged
      gtcSave(frm, 'trial_update', row.serial, data, () => d.hide());
    },
  });
  d.fields_dict.trial_days.$input.on('input', function () {
    const n = Number(this.value);
    const end = n >= 1 && row.start ? frappe.datetime.add_days(row.start, n - 1) : null;
    d.set_df_property('trial_days', 'description', __('Counted from the start day. Ends on: {0}', [gtcDate(end)]));
  });
  d.show();
}

// + New trial: a registered serial with a short "free trial" plan. Works with every connector
// build; any number of PCs you allow; convert it later by editing the plan and dates.
function gtcNewTrial(frm) {
  const t = GTC.trialSettings;
  const today = frappe.datetime.get_today();
  gtcEdit(frm, null, {
    status: 'Active',
    plan: `${t.days}-day free trial`,
    start: today,
    end: frappe.datetime.add_days(today, t.days - 1),
    daily_limit: t.daily_limit,
    max_pcs: 1,
    max_whatsapp: t.max_whatsapp,
    api: t.api,
  }, __('New free trial'));
}

// A given trial becomes paid: same serial, a yearly plan from today (edit before saving).
function gtcConvertGiven(frm, row) {
  const today = frappe.datetime.get_today();
  gtcEdit(frm, row, {
    status: 'Active',
    plan: 'Yearly',
    start: today,
    end: frappe.datetime.add_days(frappe.datetime.add_months(today, 12), -1),
  }, __('Convert {0} to paid', [row.serial]));
}

function gtcAction(frm, act, row) {
  if (act === 'view') return gtcView(frm, row);
  if (act === 'edit') return row.type === 'Trial' ? gtcTrialEdit(frm, row) : gtcEdit(frm, row);
  if (act === 'convert') return row.type === 'Trial' ? gtcEdit(frm, null, { serial: row.serial, status: 'Active' }) : gtcConvertGiven(frm, row);
  if (act === 'reset_pcs') {
    return frappe.confirm(__('Reset the PCs of {0}? They stop within an hour and can activate again.', [row.serial]),
      () => gtcSave(frm, 'serial_reset_pcs', row.serial));
  }
  if (act === 'serial_delete') {
    return frappe.confirm(__('Delete Tally serial {0} ({1})? Its PCs stop within an hour. This cannot be undone.', [row.serial, row.customer || '—']),
      () => gtcSave(frm, 'serial_delete', row.serial));
  }
  if (act === 'trial_status') {
    const status = row.status === 'Blocked' ? 'Active' : 'Blocked';
    return frappe.confirm(__('{0} the free trial of {1}?', [status === 'Blocked' ? __('Block') : __('Unblock'), row.serial]),
      () => gtcSave(frm, 'trial_status', row.serial, { status }));
  }
  if (act === 'trial_delete') {
    return frappe.confirm(__('Delete the free trial of {0}? This serial may then start a new trial (Block stops it for good).', [row.serial]),
      () => gtcSave(frm, 'trial_delete', row.serial));
  }
}

// ------------------------------------------------------------------ data

function gtcLoad(frm) {
  frm.fields_dict.licences_html.$wrapper.html(`<div class="text-muted" style="padding:40px;text-align:center">${__('Reading licences from Firebase…')}</div>`);
  frappe.call({ method: 'gtc_licences' }).then((r) => {
    const m = (r.message && r.message.licences) || {};
    GTC.rows = m.rows || [];
    GTC.readAt = m.read_at;
    if (m.trial_settings) GTC.trialSettings = m.trial_settings;
    gtcRender(frm);
  }).catch(() => {
    frm.fields_dict.licences_html.$wrapper.html(`<div class="text-danger" style="padding:20px">${__('Could not read the licences from Firebase. Try Refresh.')}</div>`);
  });
}

// A filter field changed: back to page 1 (search waits for the typing to pause).
function gtcFilterChanged(frm, wait = 0) {
  gtcClean(frm);
  clearTimeout(GTC.timer);
  GTC.timer = setTimeout(() => {
    GTC.page = 1;
    gtcRender(frm);
  }, wait);
}

frappe.ui.form.on('gtc-connector_tally_serial', {
  refresh(frm) {
    frm.disable_save(); // the form is never saved
    gtcClean(frm);
    frm.add_custom_button(__('Refresh'), () => gtcLoad(frm));
    frm.add_custom_button(__('Clear filters'), () => gtcSet(frm, { search: '', licence_type: 'All', status: 'All', end_from: null, end_to: null }));
    frm.add_custom_button(__('+ New trial'), () => gtcNewTrial(frm));
    frm.add_custom_button(__('+ New serial'), () => gtcEdit(frm, null)).addClass('btn-primary');
    if (GTC.rows.length) gtcRender(frm);
    else gtcLoad(frm);
  },
  search(frm) { gtcFilterChanged(frm, 250); },
  licence_type(frm) { gtcFilterChanged(frm); },
  status(frm) { gtcFilterChanged(frm); },
  end_from(frm) { gtcFilterChanged(frm); },
  end_to(frm) { gtcFilterChanged(frm); },
});
