// Preload runs in an isolated, sandboxed context. Sandboxed preload scripts
// must be CommonJS, which is why this file is .cjs while the rest of the main
// process uses ES modules.
//
// Only a fixed, minimal API is exposed. The renderer never gets ipcRenderer,
// Node.js, or arbitrary channel access.
const { contextBridge, ipcRenderer } = require('electron');

async function invoke(channel, payload) {
  const response = await ipcRenderer.invoke(channel, payload);
  if (!response || response.ok !== true) {
    throw new Error(response?.error || 'Request failed.');
  }
  return response.data;
}

function subscribe(channel, callback) {
  if (typeof callback !== 'function') throw new TypeError('callback must be a function');
  const listener = (_event, data) => callback(data);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

const asString = (value) => (typeof value === 'string' ? value : '');

contextBridge.exposeInMainWorld(
  'connector',
  Object.freeze({
    app: Object.freeze({
      getInfo: () => invoke('app:get-info'),
      setStartup: (enabled) => invoke('app:set-startup', enabled === true),
      installUpdate: () => invoke('app:install-update'),
      copyText: (text) => invoke('app:copy-text', asString(text)),
    }),
    api: Object.freeze({
      overview: () => invoke('api:overview'),
      saveSettings: (settings) => invoke('api:save-settings', settings && typeof settings === 'object' ? { ...settings } : {}),
      setNgrokToken: (token) => invoke('api:set-ngrok-token', asString(token)),
      setCloudflareToken: (token) => invoke('api:set-cloudflare-token', asString(token)),
      createKey: (label, account) => invoke('api:create-key', { label: asString(label), account: asString(account) }),
      deleteKey: (id) => invoke('api:delete-key', asString(id)),
      setDefault: (accountId) => invoke('api:set-default', asString(accountId)),
      addWebhook: (url, events) =>
        invoke('api:add-webhook', { url: asString(url), events: Array.isArray(events) ? events.map(asString) : [] }),
      removeWebhook: (id) => invoke('api:remove-webhook', asString(id)),
      testWebhook: (id) => invoke('api:test-webhook', asString(id)),
    }),
    license: Object.freeze({
      get: () => invoke('license:get'),
      activateFromTally: (address) =>
        invoke('license:activate-from-tally', address ? { host: asString(address.host), port: asString(String(address.port ?? '')) } : null),
      checkNow: () => invoke('license:check-now'),
      detectSerial: (address) =>
        invoke('license:detect-serial', address ? { host: asString(address.host), port: asString(String(address.port ?? '')) } : null),
      tallyAddress: () => invoke('license:tally-address'),
    }),
    status: Object.freeze({
      get: () => invoke('status:get'),
      clearErrors: () => invoke('status:clear-errors'),
      onChange: (callback) => subscribe('status:changed', callback),
    }),
    whatsapp: Object.freeze({
      addAccount: (companyId, label) =>
        invoke('whatsapp:add-account', { companyId: asString(companyId), label: asString(label) }),
      connect: (accountId) => invoke('whatsapp:connect', asString(accountId)),
      removeAccount: (accountId) => invoke('whatsapp:remove-account', asString(accountId)),
    }),
    tally: Object.freeze({
      getConfig: () => invoke('tally:get-config'),
      testConnection: (form) =>
        invoke('tally:test-connection', { host: asString(form?.host), port: asString(String(form?.port ?? '')) }),
      saveConfig: (form) =>
        invoke('tally:save-config', { host: asString(form?.host), port: asString(String(form?.port ?? '')) }),
      listOpenCompanies: () => invoke('tally:list-open-companies'),
      getSavedOpenCompanies: () => invoke('tally:get-saved-open-companies'),
      addCompany: (company) =>
        invoke('tally:add-company', { guid: asString(company?.guid) || null, name: asString(company?.name) }),
      removeCompany: (companyId) => invoke('tally:remove-company', asString(companyId)),
    }),
    va: Object.freeze({
      getSettings: (companyId) => invoke('va:get-settings', asString(companyId)),
      saveSettings: (companyId, s) =>
        invoke('va:save-settings', {
          companyId: asString(companyId),
          settings: {
            enabled: s?.enabled === true,
            syncIntervalMin: Number(s?.syncIntervalMin),
            // Date range of the vouchers asked from Tally ("YYYY-MM-DD"; both "" = the current
            // financial year).
            dateFrom: asString(s?.dateFrom ?? ''),
            dateTo: asString(s?.dateTo ?? ''),
            // Sender, message text and reminder are set per approval rule.
          },
        }),
      listRules: (companyId) => invoke('va:list-rules', asString(companyId)),
      saveRule: (companyId, r) =>
        invoke('va:save-rule', {
          companyId: asString(companyId),
          rule: {
            id: asString(r?.id),
            voucherType: asString(r?.voucherType),
            minAmount: asString(String(r?.minAmount ?? '')),
            amountLimit: asString(String(r?.amountLimit ?? '')),
            checkerType: asString(r?.checkerType),
            checkerValue: asString(r?.checkerValue),
            checkerName: asString(r?.checkerName),
            approverType: asString(r?.approverType),
            approverValue: asString(r?.approverValue),
            approverName: asString(r?.approverName),
            senderSessionId: asString(r?.senderSessionId),
            messageTemplate: asString(r?.messageTemplate),
            reminderHours: Number(r?.reminderHours ?? 0),
            active: r?.active !== false,
          },
        }),
      deleteRule: (companyId, ruleId) => invoke('va:delete-rule', { companyId: asString(companyId), ruleId: asString(ruleId) }),
      listVoucherTypes: (companyId) => invoke('va:list-voucher-types', asString(companyId)),
      listContacts: (companyId) => invoke('va:list-contacts', asString(companyId)),
      listGroups: (companyId, senderSessionId) =>
        invoke('va:list-groups', { companyId: asString(companyId), senderSessionId: asString(senderSessionId) }),
      scanNow: (companyId) => invoke('va:scan-now', asString(companyId)),
      // Add-on: edit one voucher type's "Scanned up to AlterID".
      setScanFrom: (companyId, voucherType, alterId) =>
        invoke('va:set-scan-from', { companyId: asString(companyId), voucherType: asString(voucherType), alterId: Number(alterId) }),
      recheckNoRule: (companyId) => invoke('va:recheck', asString(companyId)),
      resumePosting: (companyId) => invoke('va:resume-posting', asString(companyId)),
      // Requests sent to Tally by Voucher Approval (newest first) / one with its XML / clear.
      tallyLog: (companyId) => invoke('va:tally-log', asString(companyId)),
      tallyLogEntry: (id) => invoke('va:tally-log-entry', Number(id)),
      clearTallyLog: () => invoke('va:tally-log-clear'),
      // WhatsApp / approval / posting activity of the company's approvals (newest first).
      activityLog: (companyId) => invoke('va:activity-log', asString(companyId)),
      listApprovals: (companyId, f) =>
        invoke('va:list-approvals', {
          companyId: asString(companyId),
          filters: {
            status: asString(f?.status),
            voucherType: asString(f?.voucherType),
            search: asString(f?.search),
            from: Number(f?.from) || 0,
            to: Number(f?.to) || 0,
          },
        }),
      getApproval: (companyId, approvalId) => invoke('va:get-approval', { companyId: asString(companyId), approvalId: Number(approvalId) }),
      resend: (companyId, approvalId) => invoke('va:resend', { companyId: asString(companyId), approvalId: Number(approvalId) }),
      retryPost: (companyId, approvalId) => invoke('va:retry-post', { companyId: asString(companyId), approvalId: Number(approvalId) }),
      cancel: (companyId, approvalId) => invoke('va:cancel', { companyId: asString(companyId), approvalId: Number(approvalId) }),
      sendAgain: (companyId, approvalId) => invoke('va:send-again', { companyId: asString(companyId), approvalId: Number(approvalId) }),
      openPdf: (companyId, approvalId) => invoke('va:open-pdf', { companyId: asString(companyId), approvalId: Number(approvalId) }),
    }),
    or: Object.freeze({
      getSettings: (companyId) => invoke('or:get-settings', asString(companyId)),
      saveSettings: (companyId, s) =>
        invoke('or:save-settings', {
          companyId: asString(companyId),
          settings: {
            enabled: s?.enabled === true,
            syncIntervalMin: Number(s?.syncIntervalMin),
            sendIntervalHours: Number(s?.sendIntervalHours),
            minAmount: Number(s?.minAmount || 0), // empty = no minimum
            maxAmount: Number(s?.maxAmount || 0),
            minOverdueDays: Number(s?.minOverdueDays),
            mode: asString(s?.mode),
            senderSessionId: asString(s?.senderSessionId),
            messageTemplate: asString(s?.messageTemplate),
            testMode: s?.testMode === true,
            testNumber: asString(s?.testNumber),
            sendFromHour: Number(s?.sendFromHour),
            sendToHour: Number(s?.sendToHour),
            attachPdf: s?.attachPdf !== false,
            // Tally groups whose customers get reminders (empty / null = all groups).
            ledgerGroups: Array.isArray(s?.ledgerGroups) ? s.ledgerGroups.map((g) => asString(g)).filter(Boolean) : null,
          },
        }),
      preview: (companyId) => invoke('or:preview', asString(companyId)),
      syncNow: (companyId) => invoke('or:sync-now', asString(companyId)),
      loadGroups: (companyId) => invoke('or:load-groups', asString(companyId)),
      sendNow: (companyId, ledger) => invoke('or:send-now', { companyId: asString(companyId), ledger: asString(ledger) }),
      activityLog: (companyId) => invoke('or:activity-log', asString(companyId)),
      activityEntry: (ref) => invoke('or:activity-entry', { kind: asString(ref?.kind), id: Number(ref?.id) }),
      clearActivity: (companyId) => invoke('or:activity-clear', asString(companyId)),
      setSkip: (companyId, ledger, skip) =>
        invoke('or:set-skip', { companyId: asString(companyId), ledger: asString(ledger), skip: skip === true }),
      listReminders: (companyId, f) =>
        invoke('or:list-reminders', {
          companyId: asString(companyId),
          filters: { status: asString(f?.status), search: asString(f?.search), from: Number(f?.from) || 0, to: Number(f?.to) || 0 },
        }),
    }),
    queue: Object.freeze({
      overview: () => invoke('queue:overview'),
      saveSettings: (s) =>
        invoke('queue:save-settings', {
          whatsappPerMinute: Number(s?.whatsappPerMinute),
          tallyPerMinute: Number(s?.tallyPerMinute),
          whatsappEveryMin: Number(s?.whatsappEveryMin),
          tallyEveryMin: Number(s?.tallyEveryMin),
          tallyRequestsPerMinute: Number(s?.tallyRequestsPerMinute),
          tallyRequestsEveryMin: Number(s?.tallyRequestsEveryMin),
          maxAttempts: Number(s?.maxAttempts),
          waitRetryMinutes: Number(s?.waitRetryMinutes),
          keepDays: Number(s?.keepDays),
          paused: s?.paused === true,
        }),
      list: (f) =>
        invoke('queue:list', {
          status: asString(f?.status),
          feature: asString(f?.feature),
          companyId: asString(f?.companyId),
          search: asString(f?.search),
          page: Number(f?.page) || 1,
          pageSize: Number(f?.pageSize) || 10,
        }),
      get: (id) => invoke('queue:get', Number(id)),
      retry: (id) => invoke('queue:retry', Number(id)),
      cancel: (id) => invoke('queue:cancel', Number(id)),
      retryFailed: () => invoke('queue:retry-failed'),
      runWaiting: () => invoke('queue:run-waiting'),
    }),
    vai: Object.freeze({
      getConfig: (companyId) => invoke('vai:get-config', asString(companyId)),
      saveSettings: (companyId, s) =>
        invoke('vai:save-settings', {
          companyId: asString(companyId),
          settings: { enabled: s?.enabled === true },
        }),
      saveSender: (companyId, r) =>
        invoke('vai:save-sender', {
          companyId: asString(companyId),
          sender: {
            id: Number(r?.id) || null,
            kind: asString(r?.kind),
            target: asString(r?.target),
            name: asString(r?.name),
            accountId: asString(r?.accountId),
            enabled: r?.enabled !== false,
            voucherType: asString(r?.voucherType),
            voucherBase: asString(r?.voucherBase),
            prompt: asString(r?.prompt),
            history: Number.isFinite(Number(r?.history)) && r?.history !== '' ? Number(r.history) : null,
            confirm: r?.confirm !== false,
            createAs: r?.createAs === 'regular' ? 'regular' : 'optional',
          },
        }),
      deleteSender: (companyId, senderId) => invoke('vai:delete-sender', { companyId: asString(companyId), senderId: Number(senderId) }),
      voucherTypes: (companyId) => invoke('vai:voucher-types', asString(companyId)),
      ledgers: (companyId) => invoke('vai:ledgers', asString(companyId)),
      groups: (companyId, accountId) => invoke('vai:groups', { companyId: asString(companyId), accountId: asString(accountId) }),
      listEntries: (companyId, o) =>
        invoke('vai:list-entries', { companyId: asString(companyId), page: Number(o?.page) || 1, pageSize: Number(o?.pageSize) || 10, status: asString(o?.status) }),
      getEntry: (companyId, entryId) => invoke('vai:get-entry', { companyId: asString(companyId), entryId: Number(entryId) }),
      cancelEntry: (companyId, entryId) => invoke('vai:cancel-entry', { companyId: asString(companyId), entryId: Number(entryId) }),
      activityLog: (companyId) => invoke('vai:activity-log', asString(companyId)),
      activityEntry: (ref) => invoke('vai:activity-entry', { kind: asString(ref?.kind), id: Number(ref?.id) }),
      clearActivity: (companyId) => invoke('vai:activity-clear', asString(companyId)),
    }),
    mai: Object.freeze({
      getConfig: (companyId) => invoke('mai:get-config', asString(companyId)),
      activityLog: (companyId) => invoke('mai:activity-log', asString(companyId)),
      activityEntry: (ref) => invoke('mai:activity-entry', { kind: asString(ref?.kind), id: Number(ref?.id) }),
      clearActivity: (companyId) => invoke('mai:activity-clear', asString(companyId)),
      saveSettings: (companyId, s) => invoke('mai:save-settings', { companyId: asString(companyId), settings: { enabled: s?.enabled === true } }),
      saveSender: (companyId, r) =>
        invoke('mai:save-sender', {
          companyId: asString(companyId),
          sender: {
            id: Number(r?.id) || null,
            kind: asString(r?.kind),
            target: asString(r?.target),
            name: asString(r?.name),
            enabled: r?.enabled !== false,
            types: Array.isArray(r?.types) ? r.types.filter((t) => typeof t === 'string') : [],
            canEdit: r?.canEdit === true,
            prompt: asString(r?.prompt),
            history: Number.isFinite(Number(r?.history)) && r?.history !== '' ? Number(r.history) : null,
            confirm: r?.confirm !== false,
          },
        }),
      deleteSender: (companyId, senderId) => invoke('mai:delete-sender', { companyId: asString(companyId), senderId: Number(senderId) }),
      groups: (companyId, accountId) => invoke('mai:groups', { companyId: asString(companyId), accountId: asString(accountId) }),
      listEntries: (companyId, o) =>
        invoke('mai:list-entries', { companyId: asString(companyId), page: Number(o?.page) || 1, pageSize: Number(o?.pageSize) || 10, status: asString(o?.status) }),
      getEntry: (companyId, entryId) => invoke('mai:get-entry', { companyId: asString(companyId), entryId: Number(entryId) }),
      cancelEntry: (companyId, entryId) => invoke('mai:cancel-entry', { companyId: asString(companyId), entryId: Number(entryId) }),
    }),
    cr: Object.freeze({
      getConfig: (companyId) => invoke('cr:get-config', asString(companyId)),
      saveSettings: (companyId, s) => {
        const settings = {};
        for (const key of ['enabled', 'groupsEnabled', 'allowLedger', 'allowInvoice', 'useAi']) {
          if (s && key in s) settings[key] = s[key] === true;
        }
        for (const key of ['ledgerMonths', 'invoiceMonths']) {
          if (s && key in s) settings[key] = Number(s[key]);
        }
        if (s && 'syncHours' in s && Number.isFinite(Number(s.syncHours))) settings.syncHours = Number(s.syncHours);
        return invoke('cr:save-settings', { companyId: asString(companyId), settings });
      },
      syncNow: (companyId) => invoke('cr:sync-now', asString(companyId)),
      groups: (companyId) => invoke('cr:groups', asString(companyId)),
      linkGroup: (companyId, l) =>
        invoke('cr:link-group', {
          companyId: asString(companyId),
          link: { groupId: asString(l?.groupId), groupName: asString(l?.groupName), ledger: asString(l?.ledger), members: l?.members === 'all' ? 'all' : 'ledger' },
        }),
      setGroupMembers: (companyId, groupId, members) =>
        invoke('cr:set-group-members', { companyId: asString(companyId), groupId: asString(groupId), members: members === 'all' ? 'all' : 'ledger' }),
      unlinkGroup: (companyId, groupId) => invoke('cr:unlink-group', { companyId: asString(companyId), groupId: asString(groupId) }),
      listRequests: (companyId, o) =>
        invoke('cr:list-requests', { companyId: asString(companyId), page: Number(o?.page) || 1, pageSize: Number(o?.pageSize) || 20, status: asString(o?.status) }),
      // Activity log: customer messages / answers, AI and Tally requests, syncs (newest first).
      activityLog: (companyId) => invoke('cr:activity-log', asString(companyId)),
      activityEntry: (ref) => invoke('cr:activity-entry', { kind: asString(ref?.kind), id: Number(ref?.id) }),
      clearActivity: (companyId) => invoke('cr:activity-clear', asString(companyId)),
    }),
    rai: Object.freeze({
      getConfig: (companyId) => invoke('rai:get-config', asString(companyId)),
      saveSettings: (companyId, s) => {
        const settings = {};
        for (const key of ['enabled', 'useAi']) {
          if (s && key in s) settings[key] = s[key] === true;
        }
        for (const key of ['plMonths', 'stockMonths', 'billMonths', 'ledgerMonths']) {
          if (s && key in s) settings[key] = Number(s[key]);
        }
        return invoke('rai:save-settings', { companyId: asString(companyId), settings });
      },
      saveUser: (companyId, u) =>
        invoke('rai:save-user', {
          companyId: asString(companyId),
          user: {
            id: Number.isInteger(Number(u?.id)) && Number(u?.id) > 0 ? Number(u.id) : null,
            name: asString(u?.name),
            number: asString(u?.number),
            role: u?.role === 'owner' ? 'owner' : 'sales',
            reports: Array.isArray(u?.reports) ? u.reports.filter((k) => ['pl', 'bs', 'stock', 'bill', 'ledger'].includes(k)) : [],
            showValue: u?.showValue === true,
            enabled: u?.enabled !== false,
          },
        }),
      deleteUser: (companyId, userId) => invoke('rai:delete-user', { companyId: asString(companyId), userId: Number(userId) }),
      listRequests: (companyId, o) =>
        invoke('rai:list-requests', { companyId: asString(companyId), page: Number(o?.page) || 1, pageSize: Number(o?.pageSize) || 20, status: asString(o?.status) }),
      // Activity log: WhatsApp messages / answers, AI and Tally requests (newest first).
      activityLog: (companyId) => invoke('rai:activity-log', asString(companyId)),
      activityEntry: (ref) => invoke('rai:activity-entry', { kind: asString(ref?.kind), id: Number(ref?.id) }),
      clearActivity: (companyId) => invoke('rai:activity-clear', asString(companyId)),
    }),
    assistant: Object.freeze({
      getConfig: (companyId) => invoke('as:get-config', asString(companyId)),
      // Activity log: WhatsApp messages / answers, AI requests, tools and Tally requests (newest first).
      activityLog: (companyId) => invoke('as:activity-log', asString(companyId)),
      activityEntry: (ref) => invoke('as:activity-entry', { kind: asString(ref?.kind), id: Number(ref?.id) }),
      clearActivity: (companyId) => invoke('as:activity-clear', asString(companyId)),
      saveSettings: (companyId, s) => {
        const settings = {};
        for (const key of ['enabled', 'allowEdit']) if (s && key in s) settings[key] = s[key] === true;
        if (s && 'provider' in s) settings.provider = s.provider === 'openai' ? 'openai' : 'claude';
        if (s && 'createAs' in s) settings.createAs = s.createAs === 'regular' ? 'regular' : 'optional';
        for (const key of ['claudeModel', 'openaiModel', 'instructions']) if (s && key in s) settings[key] = asString(s[key]);
        for (const key of ['dailyLimit', 'memoryHours']) if (s && key in s) settings[key] = Number(s[key]);
        return invoke('as:save-settings', { companyId: asString(companyId), settings });
      },
      setApiKey: (companyId, provider, apiKey) => invoke('as:set-api-key', { companyId: asString(companyId), provider: provider === 'openai' ? 'openai' : 'claude', apiKey: asString(apiKey) }),
      clearApiKey: (companyId, provider) => invoke('as:clear-api-key', { companyId: asString(companyId), provider: provider === 'openai' ? 'openai' : 'claude' }),
      testApiKey: (companyId, provider, apiKey, model) =>
        invoke('as:test-api-key', { companyId: asString(companyId), provider: provider === 'openai' ? 'openai' : 'claude', apiKey: asString(apiKey), model: asString(model) }),
      savePerson: (companyId, p) =>
        invoke('as:save-person', {
          companyId: asString(companyId),
          person: {
            id: Number.isInteger(Number(p?.id)) && Number(p?.id) > 0 ? Number(p.id) : null,
            name: asString(p?.name),
            number: asString(p?.number),
            tools: Array.isArray(p?.tools) ? p.tools.filter((k) => typeof k === 'string' && /^[a-z]{1,20}$/.test(k)) : [],
            enabled: p?.enabled !== false,
          },
        }),
      deletePerson: (companyId, personId) => invoke('as:delete-person', { companyId: asString(companyId), personId: Number(personId) }),
      listMessages: (companyId, number, o) =>
        invoke('as:list-messages', { companyId: asString(companyId), number: asString(number), page: Number(o?.page) || 1, pageSize: Number(o?.pageSize) || 50 }),
      resetChat: (companyId, number) => invoke('as:reset-chat', { companyId: asString(companyId), number: asString(number) }),
      listLog: (companyId, o) =>
        invoke('as:list-log', { companyId: asString(companyId), page: Number(o?.page) || 1, pageSize: Number(o?.pageSize) || 50, number: asString(o?.number) }),
    }),
    email: Object.freeze({
      get: () => invoke('email:get'),
      save: (settings) => invoke('email:save', settings && typeof settings === 'object' ? { ...settings } : {}),
      setPassword: (password) => invoke('email:set-password', asString(password)),
      clear: () => invoke('email:clear'),
      test: (password) => invoke('email:test', asString(password)),
      sendTest: (to, password) => invoke('email:send-test', { to: asString(to), password: asString(password) }),
    }),
    settings: Object.freeze({
      get: (companyId) => invoke('settings:get', asString(companyId)),
      setApiKey: (companyId, apiKey) => invoke('settings:set-api-key', { companyId: asString(companyId), apiKey: asString(apiKey) }),
      clearApiKey: (companyId) => invoke('settings:clear-api-key', asString(companyId)),
      testApiKey: (companyId, apiKey) => invoke('settings:test-api-key', { companyId: asString(companyId), apiKey: asString(apiKey) }),
      setModel: (companyId, model) => invoke('settings:set-model', { companyId: asString(companyId), model: asString(model) }),
      testModel: (companyId, model, apiKey) =>
        invoke('settings:test-model', { companyId: asString(companyId), model: asString(model), apiKey: asString(apiKey) }),
    }),
  }),
);
