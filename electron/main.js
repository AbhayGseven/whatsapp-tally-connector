import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { app, BrowserWindow, Menu, nativeImage, powerMonitor, session, shell, safeStorage } from 'electron';
import {
  closeDatabase,
  deleteSetting,
  getAccount,
  getDeviceUuid,
  getSetting,
  listAccounts,
  openDatabase,
  setSetting,
} from './services/database.js';
import { appState } from './services/appState.js';
import { registerIpcHandlers } from './ipc/handlers.js';
import { applyDefaultStartup, launchedAtLogin, refreshStartupEntry } from './services/startupService.js';
import { initAutoUpdates, stopAutoUpdates } from './services/updateService.js';
import {
  TRAY_HIDES_WINDOW,
  destroyTray,
  hasTray,
  hideToTray,
  initTray,
  isQuitting,
  markQuitting,
  showWindow,
} from './services/trayService.js';
import { PUBLISHER } from './services/publisher.js';
import { SessionManager } from './services/sessionManager.js';
import { whatsappService } from './services/whatsappService.js';
import { tallyService } from './services/tallyService.js';
import { voucherApprovalService } from './services/voucherApproval/index.js';
import { vaTallyLog } from './services/voucherApproval/tallyLog.js';
import { TallyGuard } from './services/tallyGuard.js';
import { NetClock } from './services/netClock.js';
import { outstandingReminderService } from './services/outstanding/index.js';
import { voucherAiService } from './services/voucherAi/index.js';
import { masterAiService } from './services/masterAi/index.js';
import { maiTallyLog } from './services/masterAi/activity.js';
import { vaiTallyLog } from './services/voucherAi/activity.js';
import { orTallyLog } from './services/outstanding/activity.js';
import { customerRequestsService } from './services/customerRequests/index.js';
import { reportsAiService } from './services/reportsAi/index.js';
import { raiTallyLog } from './services/reportsAi/activity.js';
import { crTallyLog } from './services/customerRequests/activity.js';
import { assistantService } from './services/assistant/index.js';
import { asTallyLog } from './services/assistant/activity.js';
import { emailService } from './services/email/index.js';
import { FEATURES } from './services/features.js';
import { renderPdf as renderVoucherPdf } from './services/voucherApproval/pdf.js';
import { messageRouter } from './services/messageRouter.js';
import { createTallyClient, normalizeTallyConfig } from './services/tallyApi.js';
import { companySettingsService } from './services/companySettingsService.js';
import { actionQueue } from './services/queue/index.js';
import { licenseService } from './services/license/licenseService.js';
import { loadLicenseConfig } from './services/license/config.js';
import { readMachineId } from './services/license/machineId.js';
import { defaultTallyAddress } from './services/tallyDefaults.js';
import { UNINSTALL_RESET_FLAG, resetForUninstall } from './services/uninstallReset.js';
import { apiService } from './services/api/index.js';
import { cloudflaredPath } from './services/api/cloudflare.js';
import { DEFAULT_ACCOUNT_KEY } from './services/api/store.js';

// Must equal `appId` in electron-builder.config.js (taskbar grouping, shortcuts).
const APP_USER_MODEL_ID = 'com.whatsapp-tally-connector.desktop';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RENDERER_DIST = path.join(__dirname, '..', 'dist');
const RENDERER_INDEX = path.join(RENDERER_DIST, 'index.html');
const PRELOAD = path.join(__dirname, 'preload.cjs');

// Voucher with AI: a photo (order list / bill) is made smaller before it goes to the AI:
// longest side at most 1600 px, JPEG quality 80 (enough to read handwriting, fewer AI
// tokens, less disk). null = not a picture Electron can open.
const PHOTO_MAX_SIDE = 1600;
function smallerPhoto(buffer) {
  const image = nativeImage.createFromBuffer(buffer);
  if (image.isEmpty()) return null;
  const { width, height } = image.getSize();
  const resized =
    Math.max(width, height) > PHOTO_MAX_SIDE
      ? image.resize(width >= height ? { width: PHOTO_MAX_SIDE, quality: 'best' } : { height: PHOTO_MAX_SIDE, quality: 'best' })
      : image;
  return resized.toJPEG(80);
}

// The dev server URL is honoured only for unpackaged builds, so a packaged app
// can never be pointed at a different page through an environment variable.
const DEV_SERVER_URL = !app.isPackaged ? process.env.VITE_DEV_SERVER_URL || null : null;
const RENDERER_DIST_URL = pathToFileURL(RENDERER_DIST + path.sep).href;

// Unpackaged builds may use a separate data directory (used by the smoke test
// and handy for development without touching the real session data).
if (!app.isPackaged && process.env.CONNECTOR_USER_DATA_DIR) {
  app.setPath('userData', path.resolve(process.env.CONNECTOR_USER_DATA_DIR));
}

// A packaged build must not be started with remote debugging or inspector
// switches, which would let another local process drive the UI or main process.
if (
  app.isPackaged &&
  ['remote-debugging-port', 'remote-debugging-pipe', 'inspect', 'inspect-brk'].some((s) =>
    app.commandLine.hasSwitch(s),
  )
) {
  app.exit(1);
}

let mainWindow = null;
let disposeIpc = null;
let shuttingDown = false;
// Feature services run only with a usable license: idle (never started),
// running, or stopped (license lost while running; a renewal restarts the app).
let servicesState = 'idle';

function isAppUrl(url) {
  if (typeof url !== 'string') return false;
  if (DEV_SERVER_URL) return url.startsWith(DEV_SERVER_URL);
  return url.startsWith(RENDERER_DIST_URL);
}

function isTrustedSender(frame) {
  // Only the top-level frame of our own page may call privileged APIs.
  return Boolean(frame) && frame.parent === null && isAppUrl(frame.url);
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1040,
    height: 700,
    minWidth: 860,
    minHeight: 580,
    show: false,
    title: 'WhatsApp Tally Connector',
    icon: path.join(__dirname, 'assets', process.platform === 'win32' ? 'icon.ico' : 'tray@2x.png'),
    backgroundColor: '#f5f7f6',
    autoHideMenuBar: true,
    webPreferences: {
      preload: PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      spellcheck: false,
      devTools: !app.isPackaged,
    },
  });

  // Set when the window is sent to the tray before it was first shown (closed
  // while still loading on a busy computer): the initial show must not undo it.
  let hiddenToTray = false;
  mainWindow.once('ready-to-show', () => {
    if (!mainWindow || hiddenToTray) return;
    // Started at login: run quietly in the tray (or minimized if no tray).
    if (launchedAtLogin) {
      if (!hasTray() || !TRAY_HIDES_WINDOW) mainWindow.minimize();
    } else {
      mainWindow.show();
    }
  });
  // Closing the window keeps the connector running in the background (tray).
  mainWindow.on('close', (event) => {
    if (!isQuitting() && hasTray()) {
      event.preventDefault();
      hiddenToTray = true;
      hideToTray(mainWindow);
    }
  });
  // Windows logoff/shutdown must not be blocked by hide-on-close.
  mainWindow.on('session-end', markQuitting);
  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  if (DEV_SERVER_URL) {
    mainWindow.loadURL(DEV_SERVER_URL);
  } else {
    mainWindow.loadFile(RENDERER_INDEX);
  }
}

function hardenWebContents() {
  app.on('web-contents-created', (_event, contents) => {
    // No popups, no external navigation, no <webview>. The support e-mail link
    // opens in the default mail program.
    const openMail = (url) => {
      if (url === `mailto:${PUBLISHER.supportEmail}`) shell.openExternal(url);
    };
    contents.setWindowOpenHandler(({ url }) => {
      openMail(url);
      return { action: 'deny' };
    });
    contents.on('will-navigate', (event, url) => {
      if (!isAppUrl(url)) {
        event.preventDefault();
        openMail(url);
      }
    });
    contents.on('will-redirect', (event, url) => {
      if (!isAppUrl(url)) event.preventDefault();
    });
    contents.on('will-attach-webview', (event) => event.preventDefault());
  });
}

function hardenSession() {
  // The UI needs no camera, microphone, notifications, geolocation, etc.
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
}

function focusMainWindow() {
  if (!mainWindow) createMainWindow();
  showWindow();
}

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    stopAutoUpdates();
    licenseService.stop();
    stopServices();
    disposeIpc?.();
    destroyTray();
  } finally {
    closeDatabase();
  }
}

// WhatsApp numbers on this PC with their live connection status (reported to the license server).
// isDefault: the number the Cloud API sends from when a request names none (Cloud API page).
function accountsWithStatus() {
  const live = new Map((appState.snapshot().whatsapp.accounts ?? []).map((a) => [a.id, a]));
  const defaultId = getSetting(DEFAULT_ACCOUNT_KEY);
  return listAccounts().map((a) => ({ ...a, status: live.get(a.id)?.status ?? 'disconnected', isDefault: a.id === defaultId }));
}

// Encrypted by Windows (DPAPI) for this user: device key, OpenAI keys, ngrok token, webhook secrets.
async function encryptText(text) {
  if (!(await safeStorage.isAsyncEncryptionAvailable())) throw new Error('Secure storage is not available.');
  return (await safeStorage.encryptStringAsync(text)).toString('base64');
}
async function decryptText(cipher) {
  return (await safeStorage.decryptStringAsync(Buffer.from(cipher, 'base64'))).result;
}

function stopServices() {
  if (servicesState !== 'running') return;
  servicesState = 'stopped';
  apiService.stop().catch(() => {});
  actionQueue.stop();
  tallyService.stop();
  voucherApprovalService.stop();
  outstandingReminderService.stop();
  voucherAiService.stop();
  masterAiService.stop();
  customerRequestsService.stop();
  reportsAiService.stop();
  assistantService.stop();
  whatsappService.shutdown();
}

// Starts or stops the feature services when the license becomes usable or not.
function applyLicense() {
  const usable = licenseService.isUsable();
  if (usable && servicesState === 'idle') {
    servicesState = 'running';
    startServices();
  } else if (!usable && servicesState === 'running') {
    stopServices();
  } else if (usable && servicesState === 'stopped') {
    // Renewed or activated again after a lock: a fresh start brings every service
    // back cleanly. A moment later, so the request that unlocked it (e.g. Activate)
    // can finish and the page can show it first.
    restartSoon();
  }
}

// Exit code that asks scripts/dev.js to start Electron again (development only).
const RESTART_EXIT_CODE = 75;
let restartTimer = null;

function restartSoon() {
  if (restartTimer) return;
  restartTimer = setTimeout(() => {
    markQuitting();
    if (app.isPackaged) {
      app.relaunch();
      app.quit();
    } else {
      // app.relaunch() would leave the dev runner (Vite, file watching) behind.
      shutdown();
      app.exit(RESTART_EXIT_CODE);
    }
  }, 1_500);
  restartTimer.unref?.();
}

function startServices() {
  // Restores linked WhatsApp sessions from the previous run.
  whatsappService.init(new SessionManager(app.getPath('userData')));
  // Tally address + connected companies; checks Tally in the background.
  tallyService.init({
    removeCompanyAccounts: (companyId) => whatsappService.removeCompanyAccounts(companyId),
    dataDir: app.getPath('userData'),
  });
  // Action queue: every WhatsApp message and Tally action of the features runs through it
  // (speed limits, waiting while WhatsApp / Tally is not available, retries, log).
  actionQueue.init({
    whatsappReady: (accountId) => {
      try {
        if (whatsappService.getSocket(accountId)) return null;
      } catch {
        return null; // number removed: the job itself reports it
      }
      const phone = getAccount(accountId)?.phoneNumber;
      return `Waiting for WhatsApp: ${phone ? `+${String(phone).replace(/^\+/, '')}` : 'the number'} is not connected.`;
    },
    tallyReady: (companyId) => tallyService.companyReady(companyId),
  });
  {
    let version = 0;
    let pending = null;
    actionQueue.on('changed', () => {
      pending ??= setTimeout(() => {
        pending = null;
        version += 1;
        appState.update('queue', { version });
      }, 500);
    });
  }
  // WhatsApp API served by this app (keys, webhooks, ngrok tunnel); the license server
  // only checks that the subscription includes it. Managed on the WhatsApp API page.
  apiService.init({
    license: licenseService,
    queue: actionQueue,
    whatsapp: whatsappService,
    router: messageRouter, // incoming messages for webhooks
    getAccount,
    getAccounts: accountsWithStatus,
    encrypt: encryptText,
    decrypt: decryptText,
    dataDir: app.getPath('userData'),
    // the customer's own Cloudflare tunnel runs the cloudflared bundled with the app
    cloudflaredBinary: () =>
      cloudflaredPath({ isPackaged: app.isPackaged, resourcesPath: process.resourcesPath, appPath: app.getAppPath() }),
  });
  apiService.start().catch((error) => appState.reportError('api', `WhatsApp API did not start: ${error?.message ?? error}`));
  // 2.4 Settings: each company's OpenAI API key, encrypted by Windows (DPAPI) for this user.
  companySettingsService.init({ encrypt: encryptText, decrypt: decryptText });
  // E-mail: one sender account for the app; its password encrypted like the other secrets.
  if (FEATURES.email) emailService.init({ encrypt: encryptText, decrypt: decryptText });
  companySettingsService.pruneCompanies();
  tallyService.on('companies-changed', () => companySettingsService.pruneCompanies());
  // Shared router for incoming WhatsApp messages (features register handlers).
  messageRouter.attach(whatsappService);
  // Feature 11: AI Assistant - the people listed on its screen chat with an AI (Claude or
  // ChatGPT, its own key) that reads Tally, sends messages and makes vouchers after OK.
  // Registered FIRST on the router: it takes only messages of its own listed people while it
  // is ON (approval replies are passed on); every other message goes on unchanged.
  assistantService.init({
    tallyClient: createTallyClient({ timeoutMs: 60_000, fetch: asTallyLog.wrapFetch() }),
    getTallyConfig: () => tallyService.getConfig(),
    whatsapp: whatsappService,
    router: messageRouter,
    queue: actionQueue,
    renderPdf: renderVoucherPdf,
    dataDir: app.getPath('userData'),
    encrypt: encryptText,
    decrypt: decryptText,
    processImage: smallerPhoto, // a photo (a bill) is made smaller before the AI reads it
  });
  assistantService.pruneCompanies();
  tallyService.on('companies-changed', () => assistantService.pruneCompanies());
  // Feature 3: Voucher with AI - vouchers from WhatsApp messages of configured senders.
  // Registered on the router BEFORE Voucher Approval: it takes only messages of its own
  // senders and leaves approval replies to Voucher Approval.
  voucherAiService.init({
    tallyClient: createTallyClient({ timeoutMs: 30_000, fetch: vaiTallyLog.wrapFetch() }),
    getTallyConfig: () => tallyService.getConfig(),
    whatsapp: whatsappService,
    router: messageRouter,
    ai: companySettingsService,
    queue: actionQueue,
    renderPdf: renderVoucherPdf, // the created voucher's Tally print goes back as PDF
    dataDir: app.getPath('userData'),
    processImage: smallerPhoto, // a photo sent by the sender: made smaller before the AI reads it
  });
  voucherAiService.pruneCompanies();
  tallyService.on('companies-changed', () => voucherAiService.pruneCompanies());
  // Feature 4: Master with AI - new Tally masters from WhatsApp messages of its senders.
  // Registered AFTER Voucher with AI (its senders' messages stay there) and BEFORE Voucher
  // Approval (approval replies are passed on).
  masterAiService.init({
    // Every request of this feature to Tally is logged (its Activity log, kept in memory).
    tallyClient: createTallyClient({ timeoutMs: 30_000, fetch: maiTallyLog.wrapFetch() }),
    getTallyConfig: () => tallyService.getConfig(),
    whatsapp: whatsappService,
    router: messageRouter,
    ai: companySettingsService,
    queue: actionQueue,
  });
  masterAiService.pruneCompanies();
  tallyService.on('companies-changed', () => masterAiService.pruneCompanies());
  // Feature 1: Voucher Approval - scans Tally per company, sends PDFs, reads replies.
  voucherApprovalService.init({
    // Every request of this feature to Tally is logged (shown on its screen, kept in memory),
    // and goes through a TallyGuard: one request at a time, and after a request timed out
    // nothing more is sent until Tally answers a light check - requests never pile up in Tally.
    // 120 s: a large company may need time; a request left behind keeps Tally busy anyway.
    // (The log is inside the guard: it shows Tally's own time, and the guard's checks too.)
    // The guard's speed limit is the Action Queue setting "Tally requests" (N every M min) (read
    // before every request, so a change applies at once).
    tallyClient: createTallyClient({
      timeoutMs: 120_000,
      fetch: new TallyGuard({
        requestsPerMinute: () => actionQueue.getSettings().tallyRequestsPerMinute,
        requestWindowMinutes: () => actionQueue.getSettings().tallyRequestsEveryMin,
        requestTimeoutMs: 120_000,
      }).wrapFetch(vaTallyLog.wrapFetch()),
    }),
    getTallyConfig: () => tallyService.getConfig(),
    whatsapp: whatsappService,
    router: messageRouter,
    renderPdf: renderVoucherPdf,
    dataDir: app.getPath('userData'),
    queue: actionQueue,
    // Today's date from the internet (a wrong date on this computer would pick the wrong
    // financial year); this computer's date when there is no internet.
    clock: new NetClock(),
  });
  voucherApprovalService.pruneCompanies();
  tallyService.on('companies-changed', () => voucherApprovalService.pruneCompanies());
  // Feature 6: Reports with AI - owners / salespeople listed on its screen ask for a preset
  // report (P&L, Balance Sheet, Stock level, a bill by number). Registered BEFORE Customer
  // Requests (a listed number is answered here) and AFTER the other features.
  reportsAiService.init({
    tallyClient: createTallyClient({ timeoutMs: 60_000, fetch: raiTallyLog.wrapFetch() }),
    getTallyConfig: () => tallyService.getConfig(),
    whatsapp: whatsappService,
    router: messageRouter,
    renderPdf: renderVoucherPdf,
    dataDir: app.getPath('userData'),
    queue: actionQueue,
    ai: companySettingsService, // reads the message (company's OpenAI key / model)
  });
  reportsAiService.pruneCompanies();
  tallyService.on('companies-changed', () => reportsAiService.pruneCompanies());
  // Feature 5: Customer Requests - a customer asks for its ledger statement / bill / sales
  // order; only numbers written in its Tally ledger are answered. Registered AFTER every
  // other feature on the router: their senders and approval replies stay with them.
  customerRequestsService.init({
    tallyClient: createTallyClient({ timeoutMs: 60_000, fetch: crTallyLog.wrapFetch() }),
    getTallyConfig: () => tallyService.getConfig(),
    whatsapp: whatsappService,
    router: messageRouter,
    renderPdf: renderVoucherPdf,
    dataDir: app.getPath('userData'),
    queue: actionQueue,
    ai: companySettingsService, // reads the customer's message (company's OpenAI key / model)
  });
  customerRequestsService.pruneCompanies();
  tallyService.on('companies-changed', () => customerRequestsService.pruneCompanies());
  // Feature 2: Outstanding Reminders - syncs customers' pending bills, sends reminders.
  outstandingReminderService.init({
    // Its OWN TallyGuard (nothing shared with Voucher Approval): one request at a time, within
    // the Action Queue "Tally requests" limit (N every M min), and after a timeout nothing more
    // until Tally answers - a big sync cannot flood Tally. 120 s: each request gets its full
    // time once it is sent (waiting for its turn does not count).
    tallyClient: createTallyClient({
      timeoutMs: 120_000,
      fetch: new TallyGuard({
        requestsPerMinute: () => actionQueue.getSettings().tallyRequestsPerMinute,
        requestWindowMinutes: () => actionQueue.getSettings().tallyRequestsEveryMin,
        requestTimeoutMs: 120_000,
      }).wrapFetch(orTallyLog.wrapFetch()),
    }),
    getTallyConfig: () => tallyService.getConfig(),
    whatsapp: whatsappService,
    renderPdf: renderVoucherPdf, // bill-wise reminders: each bill's Tally invoice print
    dataDir: app.getPath('userData'),
    queue: actionQueue,
    // Today's date from the internet (its own clock, as Voucher Approval has): every Tally request
    // is for the current financial year, which moves on by itself on 1 April.
    clock: new NetClock(),
  });
  outstandingReminderService.pruneCompanies();
  tallyService.on('companies-changed', () => outstandingReminderService.pruneCompanies());
}

// Run by the Windows uninstaller (build/installer.nsh): clear the app's data - except the
// Voucher Approval scan position and the license - and quit, without a window.
if (process.argv.includes(UNINSTALL_RESET_FLAG)) {
  try {
    const done = resetForUninstall(app.getPath('userData'));
    console.log(`[uninstall] cleared: ${done.companies} companies, ${done.tables} tables, ${done.files.length} files/folders`);
  } catch (error) {
    console.error('[uninstall] clearing the data failed:', error);
  }
  app.exit(0);
} else if (!app.requestSingleInstanceLock()) {
// Only one instance may run per Windows user: two processes would fight over
// the same WhatsApp session files and SQLite queues.
  app.quit();
} else {
  app.on('second-instance', focusMainWindow);

  hardenWebContents();
  if (process.platform === 'win32') app.setAppUserModelId(APP_USER_MODEL_ID);

  app.whenReady().then(async () => {
    if (app.isPackaged) Menu.setApplicationMenu(null);
    hardenSession();

    openDatabase(app.getPath('userData'));
    appState.set('deviceUuid', getDeviceUuid());

    disposeIpc = registerIpcHandlers({
      getMainWindow: () => mainWindow,
      isTrustedSender,
      servicesRunning: () => servicesState === 'running',
    });

    try {
      applyDefaultStartup();
      refreshStartupEntry();
    } catch (error) {
      appState.reportError('startup', `Could not set up automatic start: ${error?.message ?? error}`);
    }

    createMainWindow();
    initTray({ getMainWindow: () => mainWindow });

    // Licensing: the feature services start only once the license is usable.
    appState.set('license', { state: 'checking', usable: false });
    licenseService.init({
      config: loadLicenseConfig(app),
      store: { get: (k) => getSetting(k), set: (k, v) => setSetting(k, v), delete: (k) => deleteSetting(k) },
      encrypt: async (text) => {
        if (!(await safeStorage.isAsyncEncryptionAvailable())) throw new Error('Secure storage is not available.');
        return (await safeStorage.encryptStringAsync(text)).toString('base64');
      },
      decrypt: async (cipher) => (await safeStorage.decryptStringAsync(Buffer.from(cipher, 'base64'))).result,
      readMachineId,
      // The license is bound to a Tally serial: read it from the saved Tally address
      // (or this PC's default Tally) - also before activation, when nothing else runs.
      // address (License page): { host, port } typed there; else the saved / default Tally.
      readTallySerial: async (address = null) => {
        const config = address
          ? normalizeTallyConfig(address)
          : tallyService.getConfig() ?? normalizeTallyConfig(defaultTallyAddress({ isPackaged: app.isPackaged }));
        const { serial } = await createTallyClient({ timeoutMs: 8_000 }).readLicense(config);
        if (address && serial) tallyService.adoptConfig(config);
        return serial;
      },
      appInfo: { version: app.getVersion(), pcName: os.hostname(), os: `${os.type()} ${os.release()} ${os.arch()}` },
      getAccounts: accountsWithStatus,
    });
    licenseService.on('change', (view) => {
      appState.set('license', view);
      applyLicense();
    });
    await licenseService.start();

    // After sleep/hibernate, reconnect immediately instead of waiting for backoff.
    // The clock may have jumped while asleep: check the license again too.
    powerMonitor.on('resume', () => {
      licenseService.checkNow().catch(() => {});
      if (servicesState !== 'running') return;
      whatsappService.retryAll();
      tallyService.check().catch(() => {});
    });
    powerMonitor.on('unlock-screen', () => {
      if (servicesState === 'running') whatsappService.retryAll();
    });

    initAutoUpdates();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
    });
  }).catch((error) => {
    console.error('[main] startup failed:', error);
    app.exit(1);
  });

  // With a tray icon the connector keeps running when no window is open.
  app.on('window-all-closed', () => {
    if (!hasTray() && process.platform !== 'darwin') app.quit();
  });

  powerMonitor.on('shutdown', markQuitting);
  app.on('before-quit', () => {
    markQuitting();
    shutdown();
  });
  app.on('will-quit', shutdown);
}

process.on('uncaughtException', (error) => {
  console.error('[main] uncaught exception:', error?.message ?? error);
});
process.on('unhandledRejection', (reason) => {
  console.error('[main] unhandled rejection:', reason?.message ?? reason);
});
