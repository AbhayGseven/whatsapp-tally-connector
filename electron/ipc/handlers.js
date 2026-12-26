// IPC surface between the renderer and the main process.
//
// Every handler:
//  - rejects calls that do not come from the application's own page,
//  - returns an envelope { ok, data } / { ok: false, error } so error messages
//    reach the UI cleanly (preload unwraps it),
//  - never returns secrets.
import { app, clipboard, ipcMain, shell } from 'electron';
import { appState } from '../services/appState.js';
import { getCompany, getDeviceUuid, listAccounts } from '../services/database.js';
import { TallyError, tallyService } from '../services/tallyService.js';
import { getStartupInfo, setStartupEnabled } from '../services/startupService.js';
import { installDownloadedUpdate } from '../services/updateService.js';
import { UserError, whatsappService } from '../services/whatsappService.js';
import { SettingsError, companySettingsService } from '../services/companySettingsService.js';
import { VaError, voucherApprovalService } from '../services/voucherApproval/index.js';
import { vaTallyLog } from '../services/voucherApproval/tallyLog.js';
import { OrError, outstandingReminderService } from '../services/outstanding/index.js';
import { VaiError, voucherAiService } from '../services/voucherAi/index.js';
import { MaiError, masterAiService } from '../services/masterAi/index.js';
import { CrError, customerRequestsService } from '../services/customerRequests/index.js';
import { RaiError, reportsAiService } from '../services/reportsAi/index.js';
import { AsError, assistantService } from '../services/assistant/index.js';
import { EmailError, emailService } from '../services/email/index.js';
import { FEATURES } from '../services/features.js';
import { PUBLISHER } from '../services/publisher.js';
import { defaultTallyAddress } from '../services/tallyDefaults.js';
import { QueueError, actionQueue } from '../services/queue/index.js';
import { LicenseError, licenseService } from '../services/license/licenseService.js';
import { ApiPageError, apiService } from '../services/api/index.js';

const registeredChannels = [];

// These work without a license; every other channel needs the feature services,
// which run only with a usable license.
const ALWAYS_OPEN = ['app:', 'status:', 'license:'];
let servicesRunning = () => true;
const LICENSE_REQUIRED = 'A valid license is required. Open the License page.';

export class ValidationError extends Error {}

function handle(channel, isTrustedSender, fn) {
  ipcMain.handle(channel, async (event, payload) => {
    if (!isTrustedSender(event.senderFrame)) {
      return { ok: false, error: 'Untrusted IPC sender.' };
    }
    if (!ALWAYS_OPEN.some((prefix) => channel.startsWith(prefix)) && !servicesRunning()) {
      return { ok: false, error: LICENSE_REQUIRED };
    }
    try {
      return { ok: true, data: await fn(payload) };
    } catch (error) {
      // These messages are written for the user (Tally errors describe the address or Tally's reply).
      if (error instanceof ValidationError ||
        error instanceof UserError ||
        error instanceof TallyError ||
        error instanceof SettingsError ||
        error instanceof VaError ||
        error instanceof OrError ||
        error instanceof VaiError ||
        error instanceof MaiError ||
        error instanceof CrError ||
        error instanceof RaiError ||
        error instanceof AsError ||
        error instanceof EmailError ||
        error instanceof QueueError ||
        error instanceof LicenseError ||
        error instanceof ApiPageError ||
        error?.name === 'WebhookError') {
        return { ok: false, error: error.message };
      }
      console.error(`[ipc] ${channel} failed:`, error?.message ?? error);
      return { ok: false, error: 'Internal error. Check the application log for details.' };
    }
  });
  registeredChannels.push(channel);
}

function requireObject(payload) {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new ValidationError('Invalid request.');
  }
  return payload;
}

export function registerIpcHandlers({ getMainWindow, isTrustedSender, servicesRunning: running }) {
  if (typeof running === 'function') servicesRunning = running;

  // Copies text (an API key or webhook secret shown once) - the page itself may not.
  handle('app:copy-text', isTrustedSender, (text) => {
    if (typeof text !== 'string' || text.length > 10_000) throw new ValidationError('Nothing to copy.');
    clipboard.writeText(text);
    return true;
  });

  // ---- WhatsApp API page (server, public access, keys, webhooks, activity).
  const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  handle('api:overview', isTrustedSender, () => apiService.overview());
  handle('api:save-settings', isTrustedSender, (payload) => {
    const p = requireObject(payload);
    const allowed = ['enabled', 'allowLan', 'port', 'requestsPerMinute', 'publicMode', 'ngrokDomain', 'customUrl', 'cloudflareHostname'];
    return apiService.saveSettings(Object.fromEntries(Object.entries(p).filter(([k]) => allowed.includes(k))));
  });
  handle('api:set-ngrok-token', isTrustedSender, (token) => apiService.setNgrokToken(str(token, 300)));
  handle('api:set-cloudflare-token', isTrustedSender, (token) => apiService.setCloudflareToken(str(token, 2000)));
  handle('api:create-key', isTrustedSender, (payload) => {
    const { label, account } = requireObject(payload);
    return apiService.createKey({ label: str(label, 140), account: str(account, 140) });
  });
  handle('api:delete-key', isTrustedSender, (id) => apiService.deleteKey(str(id, 64)));
  handle('api:set-default', isTrustedSender, (accountId) => apiService.setDefaultAccount(str(accountId, 64) || null));
  handle('api:add-webhook', isTrustedSender, (payload) => {
    const { url, events } = requireObject(payload);
    const list = Array.isArray(events) ? events.filter((e) => typeof e === 'string').slice(0, 20) : [];
    return apiService.webhooks.add({ url: str(url, 1000), events: list });
  });
  handle('api:remove-webhook', isTrustedSender, (id) => apiService.webhooks.remove(str(id, 64)));
  handle('api:test-webhook', isTrustedSender, (id) => apiService.webhooks.test(str(id, 64)));

  // ---- License (subscription: Tally serial saved in Firestore).
  handle('license:get', isTrustedSender, () => licenseService.view());
  handle('license:check-now', isTrustedSender, () => licenseService.checkNow());
  // Activation: the serial is read from Tally here (never taken from the page), then checked
  // by the license server. address: the Tally address on the License page.
  handle('license:activate-from-tally', isTrustedSender, (address) => {
    if (address === null || address === undefined) return licenseService.activateFromTally(null);
    const { host, port } = requireObject(address);
    if (typeof host !== 'string' || host.length > 300) throw new ValidationError('Enter the Tally address.');
    return licenseService.activateFromTally({ host, port: typeof port === 'string' ? port.slice(0, 6) : '' });
  });
  handle('license:detect-serial', isTrustedSender, (address) => {
    if (address === null || address === undefined) return licenseService.detectTallySerial(null);
    const { host, port } = requireObject(address);
    if (typeof host !== 'string' || host.length > 300) throw new ValidationError('Enter the Tally address.');
    return licenseService.detectTallySerial({ host, port: typeof port === 'string' ? port.slice(0, 6) : '' });
  });
  // The saved Tally address (the License page starts with it).
  handle('license:tally-address', isTrustedSender, () => tallyService.getConfig());

  handle('app:get-info', isTrustedSender, () => ({
    name: app.getName(),
    version: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    electron: process.versions.electron,
    deviceUuid: getDeviceUuid(),
    startup: getStartupInfo(),
    publisher: PUBLISHER,
    defaultTally: defaultTallyAddress({ isPackaged: app.isPackaged }),
  }));

  handle('app:set-startup', isTrustedSender, (enabled) => {
    if (typeof enabled !== 'boolean') throw new ValidationError('Invalid startup setting.');
    try {
      setStartupEnabled(enabled);
    } catch (error) {
      throw new ValidationError(error.message);
    }
    return getStartupInfo();
  });

  handle('app:install-update', isTrustedSender, () => {
    try {
      return installDownloadedUpdate();
    } catch (error) {
      throw new ValidationError(error.message);
    }
  });

  handle('status:get', isTrustedSender, () => appState.snapshot());

  handle('status:clear-errors', isTrustedSender, () => {
    appState.clearErrors();
    return appState.snapshot();
  });

  // ---- WhatsApp (2.3): each number belongs to a connected company.
  handle('whatsapp:add-account', isTrustedSender, (payload) => {
    const { companyId, label } = requireObject(payload);
    const max = licenseService.maxWhatsappAccounts();
    if (max > 0 && listAccounts().length >= max) {
      throw new ValidationError(
        `Your plan allows ${max} WhatsApp number${max === 1 ? '' : 's'}. Remove one, or contact sales to upgrade.`,
      );
    }
    return whatsappService.addAccount({ companyId, label });
  });
  handle('whatsapp:connect', isTrustedSender, (id) => whatsappService.connect(id));
  handle('whatsapp:remove-account', isTrustedSender, (id) => whatsappService.removeAccount(id));

  // ---- Tally (2.1 configure, 2.2 companies).
  handle('tally:get-config', isTrustedSender, () => tallyService.getConfig());
  handle('tally:test-connection', isTrustedSender, (payload) => tallyService.testConnection(requireObject(payload)));
  handle('tally:save-config', isTrustedSender, (payload) => tallyService.saveConfig(requireObject(payload)));
  handle('tally:list-open-companies', isTrustedSender, () => tallyService.listOpenCompanies());
  handle('tally:get-saved-open-companies', isTrustedSender, () => tallyService.getSavedOpenCompanies());
  handle('tally:add-company', isTrustedSender, (payload) => {
    const { guid, name } = requireObject(payload);
    if ((guid != null && typeof guid !== 'string') || typeof name !== 'string' || !name) {
      throw new ValidationError('Invalid company.');
    }
    return tallyService.addCompany({ guid: guid || null, name });
  });
  handle('tally:remove-company', isTrustedSender, (id) => {
    if (typeof id !== 'string') throw new ValidationError('Invalid company.');
    return tallyService.removeCompany(id);
  });

  // ---- 2.4 Settings: one OpenAI API key + AI model per company (keys go in, never come back out).
  const companyIdOf = (id) => {
    if (typeof id !== 'string' || !id) throw new ValidationError('Choose a company.');
    return id;
  };
  handle('settings:get', isTrustedSender, (companyId) => companySettingsService.get(companyIdOf(companyId)));
  handle('settings:set-api-key', isTrustedSender, (payload) => {
    const { companyId, apiKey } = requireObject(payload);
    return companySettingsService.setApiKey(companyIdOf(companyId), apiKey);
  });
  handle('settings:clear-api-key', isTrustedSender, (companyId) => companySettingsService.clearApiKey(companyIdOf(companyId)));
  handle('settings:test-api-key', isTrustedSender, (payload) => {
    const { companyId, apiKey } = requireObject(payload);
    return companySettingsService.testApiKey(companyIdOf(companyId), typeof apiKey === 'string' && apiKey ? apiKey : null);
  });
  handle('settings:set-model', isTrustedSender, (payload) => {
    const { companyId, model } = requireObject(payload);
    return companySettingsService.setModel(companyIdOf(companyId), typeof model === 'string' ? model : '');
  });
  handle('settings:test-model', isTrustedSender, (payload) => {
    const { companyId, model, apiKey } = requireObject(payload);
    return companySettingsService.testModel(
      companyIdOf(companyId),
      typeof model === 'string' ? model : '',
      typeof apiKey === 'string' && apiKey ? apiKey : null,
    );
  });

  // ---- Feature 3: Voucher with AI (settings and senders per company, entries).
  const vaiCompany = (id) => {
    if (typeof id !== 'string' || !id) throw new ValidationError('Choose a company.');
    return id;
  };
  handle('vai:get-config', isTrustedSender, (companyId) => voucherAiService.getConfig(vaiCompany(companyId)));
  handle('vai:save-settings', isTrustedSender, (payload) => {
    const { companyId, settings } = requireObject(payload);
    return voucherAiService.saveSettings(vaiCompany(companyId), requireObject(settings));
  });
  handle('vai:save-sender', isTrustedSender, (payload) => {
    const { companyId, sender } = requireObject(payload);
    return voucherAiService.saveSender(vaiCompany(companyId), requireObject(sender));
  });
  handle('vai:delete-sender', isTrustedSender, (payload) => {
    const { companyId, senderId } = requireObject(payload);
    return voucherAiService.deleteSender(vaiCompany(companyId), senderId);
  });
  handle('vai:voucher-types', isTrustedSender, (companyId) => voucherAiService.listVoucherTypes(vaiCompany(companyId)));
  handle('vai:ledgers', isTrustedSender, (companyId) => voucherAiService.listLedgers(vaiCompany(companyId)));
  handle('vai:groups', isTrustedSender, (payload) => {
    const { companyId, accountId } = requireObject(payload);
    return voucherAiService.listGroups(vaiCompany(companyId), typeof accountId === 'string' ? accountId : null);
  });
  handle('vai:list-entries', isTrustedSender, (payload) => {
    const { companyId, page, pageSize, status } = requireObject(payload);
    return voucherAiService.listEntries(vaiCompany(companyId), { page, pageSize, status });
  });
  handle('vai:get-entry', isTrustedSender, (payload) => {
    const { companyId, entryId } = requireObject(payload);
    return voucherAiService.getEntry(vaiCompany(companyId), entryId);
  });
  handle('vai:cancel-entry', isTrustedSender, (payload) => {
    const { companyId, entryId } = requireObject(payload);
    return voucherAiService.cancelEntry(vaiCompany(companyId), entryId);
  });
  handle('vai:activity-log', isTrustedSender, (companyId) => voucherAiService.activityLog(vaiCompany(companyId)));
  handle('vai:activity-entry', isTrustedSender, (payload) => {
    const { kind, id } = requireObject(payload);
    return voucherAiService.activityEntry({ kind: kind === 'tally' ? 'tally' : 'event', id: Number(id) });
  });
  handle('vai:activity-clear', isTrustedSender, (companyId) => {
    voucherAiService.clearActivity(vaiCompany(companyId));
    return true;
  });

  // ---- Feature 4: Master with AI (settings and senders per company, entries).
  const maiCompany = (id) => {
    if (typeof id !== 'string' || !id) throw new ValidationError('Choose a company.');
    return id;
  };
  handle('mai:get-config', isTrustedSender, (companyId) => masterAiService.getConfig(maiCompany(companyId)));
  handle('mai:save-settings', isTrustedSender, (payload) => {
    const { companyId, settings } = requireObject(payload);
    return masterAiService.saveSettings(maiCompany(companyId), requireObject(settings));
  });
  handle('mai:save-sender', isTrustedSender, (payload) => {
    const { companyId, sender } = requireObject(payload);
    return masterAiService.saveSender(maiCompany(companyId), requireObject(sender));
  });
  handle('mai:delete-sender', isTrustedSender, (payload) => {
    const { companyId, senderId } = requireObject(payload);
    return masterAiService.deleteSender(maiCompany(companyId), senderId);
  });
  handle('mai:groups', isTrustedSender, (payload) => {
    const { companyId, accountId } = requireObject(payload);
    return masterAiService.listGroups(maiCompany(companyId), typeof accountId === 'string' ? accountId : null);
  });
  handle('mai:list-entries', isTrustedSender, (payload) => {
    const { companyId, page, pageSize, status } = requireObject(payload);
    return masterAiService.listEntries(maiCompany(companyId), { page, pageSize, status });
  });
  handle('mai:get-entry', isTrustedSender, (payload) => {
    const { companyId, entryId } = requireObject(payload);
    return masterAiService.getEntry(maiCompany(companyId), entryId);
  });
  handle('mai:cancel-entry', isTrustedSender, (payload) => {
    const { companyId, entryId } = requireObject(payload);
    return masterAiService.cancelEntry(maiCompany(companyId), entryId);
  });
  handle('mai:activity-log', isTrustedSender, (companyId) => masterAiService.activityLog(maiCompany(companyId)));
  handle('mai:activity-entry', isTrustedSender, (payload) => {
    const { kind, id } = requireObject(payload);
    return masterAiService.activityEntry({ kind: kind === 'tally' ? 'tally' : 'event', id: Number(id) });
  });
  handle('mai:activity-clear', isTrustedSender, (companyId) => {
    masterAiService.clearActivity(maiCompany(companyId));
    return true;
  });

  // ---- Feature 5: Customer Requests (settings, synced numbers, requests per company).
  const crCompany = (id) => {
    if (typeof id !== 'string' || !id) throw new ValidationError('Choose a company.');
    return id;
  };
  handle('cr:get-config', isTrustedSender, (companyId) => customerRequestsService.getConfig(crCompany(companyId)));
  handle('cr:save-settings', isTrustedSender, (payload) => {
    const { companyId, settings } = requireObject(payload);
    return customerRequestsService.saveSettings(crCompany(companyId), requireObject(settings));
  });
  handle('cr:sync-now', isTrustedSender, (companyId) => customerRequestsService.syncNow(crCompany(companyId)));
  handle('cr:groups', isTrustedSender, (companyId) => customerRequestsService.listGroups(crCompany(companyId)));
  handle('cr:link-group', isTrustedSender, (payload) => {
    const { companyId, link } = requireObject(payload);
    return customerRequestsService.linkGroup(crCompany(companyId), requireObject(link));
  });
  handle('cr:set-group-members', isTrustedSender, (payload) => {
    const { companyId, groupId, members } = requireObject(payload);
    return customerRequestsService.setGroupMembers(crCompany(companyId), typeof groupId === 'string' ? groupId : '', members);
  });
  handle('cr:unlink-group', isTrustedSender, (payload) => {
    const { companyId, groupId } = requireObject(payload);
    return customerRequestsService.unlinkGroup(crCompany(companyId), typeof groupId === 'string' ? groupId : '');
  });
  handle('cr:list-requests', isTrustedSender, (payload) => {
    const { companyId, page, pageSize, status } = requireObject(payload);
    return customerRequestsService.listRequests(crCompany(companyId), { page, pageSize, status });
  });

  handle('cr:activity-log', isTrustedSender, (companyId) => customerRequestsService.activityLog(crCompany(companyId)));
  handle('cr:activity-entry', isTrustedSender, (payload) => {
    const { kind, id } = requireObject(payload);
    return customerRequestsService.activityEntry({ kind: kind === 'tally' ? 'tally' : 'event', id: Number(id) });
  });
  handle('cr:activity-clear', isTrustedSender, (companyId) => {
    customerRequestsService.clearActivity(crCompany(companyId));
    return true;
  });

  // ---- Feature 6: Reports with AI (settings, authorised people, requests per company).
  const raiCompany = (id) => {
    if (typeof id !== 'string' || !id) throw new ValidationError('Choose a company.');
    return id;
  };
  handle('rai:get-config', isTrustedSender, (companyId) => reportsAiService.getConfig(raiCompany(companyId)));
  handle('rai:save-settings', isTrustedSender, (payload) => {
    const { companyId, settings } = requireObject(payload);
    return reportsAiService.saveSettings(raiCompany(companyId), requireObject(settings));
  });
  handle('rai:save-user', isTrustedSender, (payload) => {
    const { companyId, user } = requireObject(payload);
    return reportsAiService.saveUser(raiCompany(companyId), requireObject(user));
  });
  handle('rai:delete-user', isTrustedSender, (payload) => {
    const { companyId, userId } = requireObject(payload);
    if (!Number.isInteger(userId) || userId <= 0) throw new ValidationError('Invalid person.');
    return reportsAiService.deleteUser(raiCompany(companyId), userId);
  });
  handle('rai:list-requests', isTrustedSender, (payload) => {
    const { companyId, page, pageSize, status } = requireObject(payload);
    return reportsAiService.listRequests(raiCompany(companyId), { page, pageSize, status });
  });
  handle('rai:activity-log', isTrustedSender, (companyId) => reportsAiService.activityLog(raiCompany(companyId)));
  handle('rai:activity-entry', isTrustedSender, (payload) => {
    const { kind, id } = requireObject(payload);
    return reportsAiService.activityEntry({ kind: kind === 'tally' ? 'tally' : 'event', id: Number(id) });
  });
  handle('rai:activity-clear', isTrustedSender, (companyId) => {
    reportsAiService.clearActivity(raiCompany(companyId));
    return true;
  });

  // ---- Feature 11: AI Assistant (settings, API keys, people, chats, log per company).
  const asCompany = (id) => {
    if (typeof id !== 'string' || !id) throw new ValidationError('Choose a company.');
    return id;
  };
  const asProvider = (p) => (p === 'openai' ? 'openai' : 'claude');
  handle('as:get-config', isTrustedSender, (companyId) => assistantService.getConfig(asCompany(companyId)));
  handle('as:save-settings', isTrustedSender, (payload) => {
    const { companyId, settings } = requireObject(payload);
    return assistantService.saveSettings(asCompany(companyId), requireObject(settings));
  });
  handle('as:set-api-key', isTrustedSender, (payload) => {
    const { companyId, provider, apiKey } = requireObject(payload);
    return assistantService.setApiKey(asCompany(companyId), asProvider(provider), typeof apiKey === 'string' ? apiKey : '');
  });
  handle('as:clear-api-key', isTrustedSender, (payload) => {
    const { companyId, provider } = requireObject(payload);
    return assistantService.clearApiKey(asCompany(companyId), asProvider(provider));
  });
  handle('as:test-api-key', isTrustedSender, (payload) => {
    const { companyId, provider, apiKey, model } = requireObject(payload);
    return assistantService.testApiKey(asCompany(companyId), asProvider(provider), typeof apiKey === 'string' ? apiKey : '', typeof model === 'string' ? model : '');
  });
  handle('as:save-person', isTrustedSender, (payload) => {
    const { companyId, person } = requireObject(payload);
    return assistantService.savePerson(asCompany(companyId), requireObject(person));
  });
  handle('as:delete-person', isTrustedSender, (payload) => {
    const { companyId, personId } = requireObject(payload);
    if (!Number.isInteger(personId) || personId <= 0) throw new ValidationError('Invalid person.');
    return assistantService.deletePerson(asCompany(companyId), personId);
  });
  handle('as:list-messages', isTrustedSender, (payload) => {
    const { companyId, number, page, pageSize } = requireObject(payload);
    return assistantService.listMessages(asCompany(companyId), typeof number === 'string' ? number : '', { page, pageSize });
  });
  handle('as:reset-chat', isTrustedSender, (payload) => {
    const { companyId, number } = requireObject(payload);
    return assistantService.resetChat(asCompany(companyId), typeof number === 'string' ? number : '');
  });
  handle('as:activity-log', isTrustedSender, (companyId) => assistantService.activityLog(asCompany(companyId)));
  handle('as:activity-entry', isTrustedSender, (payload) => {
    const { kind, id } = requireObject(payload);
    return assistantService.activityEntry({ kind: kind === 'tally' ? 'tally' : 'event', id: Number(id) });
  });
  handle('as:activity-clear', isTrustedSender, (companyId) => {
    assistantService.clearActivity(asCompany(companyId));
    return true;
  });
  handle('as:list-log', isTrustedSender, (payload) => {
    const { companyId, page, pageSize, number } = requireObject(payload);
    return assistantService.listLog(asCompany(companyId), { page, pageSize, number: typeof number === 'string' ? number : '' });
  });

  // ---- Feature 1: Voucher Approval (settings and rules per company).
  const vaCompany = (id) => {
    if (typeof id !== 'string' || !id) throw new ValidationError('Choose a company.');
    return id;
  };
  handle('va:get-settings', isTrustedSender, (companyId) => voucherApprovalService.getSettings(vaCompany(companyId)));
  handle('va:save-settings', isTrustedSender, (payload) => {
    const { companyId, settings } = requireObject(payload);
    return voucherApprovalService.saveSettings(vaCompany(companyId), requireObject(settings));
  });
  handle('va:list-rules', isTrustedSender, (companyId) => voucherApprovalService.listRules(vaCompany(companyId)));
  handle('va:save-rule', isTrustedSender, (payload) => {
    const { companyId, rule } = requireObject(payload);
    return voucherApprovalService.saveRule(vaCompany(companyId), requireObject(rule));
  });
  handle('va:delete-rule', isTrustedSender, (payload) => {
    const { companyId, ruleId } = requireObject(payload);
    if (typeof ruleId !== 'string' || !ruleId) throw new ValidationError('Invalid rule.');
    return voucherApprovalService.deleteRule(vaCompany(companyId), ruleId);
  });
  handle('va:list-contacts', isTrustedSender, (companyId) => voucherApprovalService.listContacts(vaCompany(companyId)));
  handle('va:list-voucher-types', isTrustedSender, (companyId) => voucherApprovalService.listVoucherTypes(vaCompany(companyId)));
  handle('va:list-groups', isTrustedSender, (payload) => {
    const { companyId, senderSessionId } = requireObject(payload);
    const sender = typeof senderSessionId === 'string' && senderSessionId ? senderSessionId : null;
    return voucherApprovalService.listGroups(vaCompany(companyId), sender);
  });
  handle('va:scan-now', isTrustedSender, (companyId) => voucherApprovalService.scanNow(vaCompany(companyId)));
  // Add-on: edit one voucher type's "Scanned up to AlterID".
  handle('va:set-scan-from', isTrustedSender, (payload) => {
    const { companyId, voucherType, alterId } = requireObject(payload);
    if (typeof voucherType !== 'string' || !voucherType) throw new ValidationError('Invalid voucher type.');
    return voucherApprovalService.setScanFrom(vaCompany(companyId), voucherType, Number(alterId));
  });
  handle('va:resume-posting', isTrustedSender, (companyId) => voucherApprovalService.resumePosting(vaCompany(companyId)));
  // Log of the requests Voucher Approval sent to Tally (this company's and those without one).
  handle('va:tally-log', isTrustedSender, (companyId) => vaTallyLog.list({ company: getCompany(vaCompany(companyId))?.name ?? null }));
  handle('va:tally-log-entry', isTrustedSender, (id) => vaTallyLog.get(Number(id)));
  // The approvals' activity (WhatsApp sent / replies / posted ...), saved in the database.
  handle('va:activity-log', isTrustedSender, (companyId) => voucherApprovalService.activityLog(vaCompany(companyId)));
  handle('va:tally-log-clear', isTrustedSender, () => {
    vaTallyLog.clear();
    return true;
  });
  handle('va:recheck', isTrustedSender, (companyId) => voucherApprovalService.recheckNoRule(vaCompany(companyId)));
  handle('va:list-approvals', isTrustedSender, (payload) => {
    const { companyId, filters } = requireObject(payload);
    const f = filters && typeof filters === 'object' ? filters : {};
    const str = (v) => (typeof v === 'string' && v ? v : undefined);
    const num = (v) => (Number.isFinite(v) && v > 0 ? v : undefined);
    return voucherApprovalService.listApprovals(vaCompany(companyId), {
      status: str(f.status),
      voucherType: str(f.voucherType),
      search: str(f.search),
      from: num(f.from),
      to: num(f.to),
    });
  });
  const vaApproval = (payload) => {
    const { companyId, approvalId } = requireObject(payload);
    if (!Number.isInteger(approvalId)) throw new ValidationError('Invalid approval.');
    return [vaCompany(companyId), approvalId];
  };
  handle('va:get-approval', isTrustedSender, (p) => voucherApprovalService.getApproval(...vaApproval(p)));
  handle('va:resend', isTrustedSender, (p) => voucherApprovalService.resend(...vaApproval(p)));
  handle('va:retry-post', isTrustedSender, (p) => voucherApprovalService.retryPost(...vaApproval(p)));
  handle('va:cancel', isTrustedSender, (p) => voucherApprovalService.cancel(...vaApproval(p)));
  handle('va:send-again', isTrustedSender, (p) => voucherApprovalService.sendAgain(...vaApproval(p)));
  handle('va:open-pdf', isTrustedSender, async (p) => {
    const error = await shell.openPath(voucherApprovalService.pdfPath(...vaApproval(p)));
    if (error) throw new ValidationError(`Could not open the PDF: ${error}`);
    return true;
  });

  // ---- Feature 2: Outstanding Reminders (settings per company, preview, log).
  const orLedger = (v) => {
    if (typeof v !== 'string' || !v) throw new ValidationError('Choose a customer.');
    return v;
  };
  handle('or:get-settings', isTrustedSender, (companyId) => outstandingReminderService.getSettings(vaCompany(companyId)));
  handle('or:save-settings', isTrustedSender, (payload) => {
    const { companyId, settings } = requireObject(payload);
    return outstandingReminderService.saveSettings(vaCompany(companyId), requireObject(settings));
  });
  handle('or:preview', isTrustedSender, (companyId) => outstandingReminderService.preview(vaCompany(companyId)));
  handle('or:sync-now', isTrustedSender, (companyId) => outstandingReminderService.syncNow(vaCompany(companyId)));
  // Only the customer groups from Tally (no sync, no reminder; also when the company is OFF).
  handle('or:load-groups', isTrustedSender, (companyId) => outstandingReminderService.loadGroups(vaCompany(companyId)));
  handle('or:send-now', isTrustedSender, (payload) => {
    const { companyId, ledger } = requireObject(payload);
    return outstandingReminderService.sendNow(vaCompany(companyId), orLedger(ledger));
  });
  handle('or:activity-log', isTrustedSender, (companyId) => outstandingReminderService.activityLog(vaCompany(companyId)));
  handle('or:activity-entry', isTrustedSender, (payload) => {
    const { kind, id } = requireObject(payload);
    return outstandingReminderService.activityEntry({ kind: kind === 'tally' || kind === 'reminder' ? kind : 'event', id: Number(id) });
  });
  handle('or:activity-clear', isTrustedSender, (companyId) => {
    outstandingReminderService.clearActivity(vaCompany(companyId));
    return true;
  });
  handle('or:set-skip', isTrustedSender, (payload) => {
    const { companyId, ledger, skip } = requireObject(payload);
    return outstandingReminderService.setSkip(vaCompany(companyId), orLedger(ledger), skip === true);
  });
  handle('or:list-reminders', isTrustedSender, (payload) => {
    const { companyId, filters } = requireObject(payload);
    const f = filters && typeof filters === 'object' ? filters : {};
    const str = (v) => (typeof v === 'string' && v ? v : undefined);
    const num = (v) => (Number.isFinite(v) && v > 0 ? v : undefined);
    return outstandingReminderService.listReminders(vaCompany(companyId), {
      status: str(f.status),
      search: str(f.search),
      from: num(f.from),
      to: num(f.to),
    });
  });

  // ---- Action queue (every WhatsApp message / Tally action of the features).
  const jobId = (v) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1) throw new ValidationError('Invalid job.');
    return n;
  };
  // ---- E-mail sender account (one for the app). The password goes in, never out.
  // Switched off for now (services/features.js): every e-mail request is refused.
  const emailOn = () => {
    if (!FEATURES.email) throw new EmailError('Email is turned off in this version.');
    return emailService;
  };
  const emailText = (v, max) => (typeof v === 'string' ? v.slice(0, max) : undefined);
  handle('email:get', isTrustedSender, () => emailOn().get());
  handle('email:save', isTrustedSender, (payload) => {
    const p = requireObject(payload);
    return emailOn().saveSettings({
      provider: emailText(p.provider, 20),
      fromName: emailText(p.fromName, 200),
      fromEmail: emailText(p.fromEmail, 300),
      replyTo: emailText(p.replyTo, 300),
      host: emailText(p.host, 300),
      port: p.port === undefined ? undefined : Number(p.port),
      security: emailText(p.security, 20),
    });
  });
  handle('email:set-password', isTrustedSender, (password) => emailOn().setPassword(emailText(password, 500) ?? ''));
  handle('email:clear', isTrustedSender, () => emailOn().clear());
  handle('email:test', isTrustedSender, (password) => emailOn().testConnection({ password: emailText(password, 500) || null }));
  handle('email:send-test', isTrustedSender, (payload) => {
    const p = requireObject(payload);
    return emailOn().sendTest(emailText(p.to, 300) ?? '', { password: emailText(p.password, 500) || null });
  });

  handle('queue:overview', isTrustedSender, () => actionQueue.overview());
  handle('queue:save-settings', isTrustedSender, (payload) => actionQueue.saveSettings(requireObject(payload)));
  handle('queue:list', isTrustedSender, (payload) => {
    const f = payload && typeof payload === 'object' ? payload : {};
    const str = (v) => (typeof v === 'string' && v ? v : undefined);
    const STATUSES = ['pending', 'waiting', 'running', 'done', 'failed', 'cancelled'];
    return actionQueue.page({
      status: STATUSES.includes(f.status) ? f.status : undefined,
      feature: str(f.feature),
      companyId: str(f.companyId),
      search: str(f.search),
      priority: [1, 2, 3].includes(Number(f.priority)) ? Number(f.priority) : undefined,
      page: Number.isInteger(f.page) && f.page > 0 ? f.page : 1,
      pageSize: Number.isInteger(f.pageSize) && f.pageSize > 0 ? f.pageSize : 10,
    });
  });
  handle('queue:get', isTrustedSender, (id) => actionQueue.get(jobId(id)));
  handle('queue:retry', isTrustedSender, (id) => actionQueue.retry(jobId(id)));
  handle('queue:cancel', isTrustedSender, (id) => actionQueue.cancel(jobId(id)));
  handle('queue:retry-failed', isTrustedSender, () => actionQueue.retryFailed());
  handle('queue:run-waiting', isTrustedSender, () => actionQueue.runWaitingNow());

  const pushStatus = (snapshot) => {
    const win = getMainWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send('status:changed', snapshot);
    }
  };
  appState.on('change', pushStatus);

  return () => {
    appState.off('change', pushStatus);
    for (const channel of registeredChannels.splice(0)) {
      ipcMain.removeHandler(channel);
    }
  };
}
