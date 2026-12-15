import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { app, BrowserWindow, Menu, nativeImage, powerMonitor, session, shell, safeStorage } from 'electron';
import { closeDatabase, getAccount, getDeviceUuid, openDatabase } from './services/database.js';
import { appState } from './services/appState.js';
import { registerIpcHandlers } from './ipc/handlers.js';
import { applyDefaultStartup, launchedAtLogin, refreshStartupEntry } from './services/startupService.js';
import { initAutoUpdates, stopAutoUpdates } from './services/updateService.js';
import { destroyTray, hasTray, hideToTray, initTray, isQuitting, markQuitting, showWindow } from './services/trayService.js';
import { PUBLISHER } from './services/publisher.js';
import { SessionManager } from './services/sessionManager.js';
import { whatsappService } from './services/whatsappService.js';
import { tallyService } from './services/tallyService.js';
import { voucherApprovalService } from './services/voucherApproval/index.js';
import { outstandingReminderService } from './services/outstanding/index.js';
import { voucherAiService } from './services/voucherAi/index.js';
import { masterAiService } from './services/masterAi/index.js';
import { customerRequestsService } from './services/customerRequests/index.js';
import { reportsAiService } from './services/reportsAi/index.js';
import { assistantService } from './services/assistant/index.js';
import { renderPdf as renderVoucherPdf } from './services/voucherApproval/pdf.js';
import { messageRouter } from './services/messageRouter.js';
import { createTallyClient } from './services/tallyApi.js';
import { companySettingsService } from './services/companySettingsService.js';
import { actionQueue } from './services/queue/index.js';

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
      if (!hasTray()) mainWindow.minimize();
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
    disposeIpc?.();
    destroyTray();
  } finally {
    closeDatabase();
  }
}

// Only one instance may run per Windows user: two processes would fight over
// the same WhatsApp session files and SQLite queues.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', focusMainWindow);

  hardenWebContents();
  if (process.platform === 'win32') app.setAppUserModelId(APP_USER_MODEL_ID);

  app.whenReady().then(() => {
    if (app.isPackaged) Menu.setApplicationMenu(null);
    hardenSession();

    openDatabase(app.getPath('userData'));
    appState.set('deviceUuid', getDeviceUuid());

    disposeIpc = registerIpcHandlers({
      getMainWindow: () => mainWindow,
      isTrustedSender,
    });

    try {
      applyDefaultStartup();
      refreshStartupEntry();
    } catch (error) {
      appState.reportError('startup', `Could not set up automatic start: ${error?.message ?? error}`);
    }

    createMainWindow();
    initTray({ getMainWindow: () => mainWindow });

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
    // 2.4 Settings: each company's OpenAI API key, encrypted by Windows (DPAPI) for this user.
    const encryptSecret = async (text) => {
      if (!(await safeStorage.isAsyncEncryptionAvailable())) throw new Error('Secure storage is not available.');
      return (await safeStorage.encryptStringAsync(text)).toString('base64');
    };
    const decryptSecret = async (cipher) => (await safeStorage.decryptStringAsync(Buffer.from(cipher, 'base64'))).result;
    companySettingsService.init({ encrypt: encryptSecret, decrypt: decryptSecret });
    companySettingsService.pruneCompanies();
    tallyService.on('companies-changed', () => companySettingsService.pruneCompanies());
    // Shared router for incoming WhatsApp messages (features register handlers).
    messageRouter.attach(whatsappService);
    // Feature 11: AI Assistant - the people listed on its screen chat with an AI (Claude or
    // ChatGPT, its own key) that reads Tally, sends messages and makes vouchers after OK.
    // Registered FIRST on the router: it takes only messages of its own listed people while it
    // is ON (approval replies are passed on); every other message goes on unchanged.
    assistantService.init({
      tallyClient: createTallyClient({ timeoutMs: 60_000 }),
      getTallyConfig: () => tallyService.getConfig(),
      whatsapp: whatsappService,
      router: messageRouter,
      queue: actionQueue,
      renderPdf: renderVoucherPdf,
      dataDir: app.getPath('userData'),
      encrypt: encryptSecret,
      decrypt: decryptSecret,
      processImage: smallerPhoto, // a photo (a bill) is made smaller before the AI reads it
    });
    assistantService.pruneCompanies();
    tallyService.on('companies-changed', () => assistantService.pruneCompanies());
    // Feature 3: Voucher with AI - vouchers from WhatsApp messages of configured senders.
    // Registered on the router BEFORE Voucher Approval: it takes only messages of its own
    // senders and leaves approval replies to Voucher Approval.
    voucherAiService.init({
      tallyClient: createTallyClient({ timeoutMs: 30_000 }),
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
      tallyClient: createTallyClient({ timeoutMs: 30_000 }),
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
      tallyClient: createTallyClient({ timeoutMs: 30_000 }),
      getTallyConfig: () => tallyService.getConfig(),
      whatsapp: whatsappService,
      router: messageRouter,
      renderPdf: renderVoucherPdf,
      dataDir: app.getPath('userData'),
      queue: actionQueue,
    });
    voucherApprovalService.pruneCompanies();
    tallyService.on('companies-changed', () => voucherApprovalService.pruneCompanies());
    // Feature 6: Reports with AI - owners / salespeople listed on its screen ask for a preset
    // report (P&L, Balance Sheet, Stock level, a bill by number). Registered BEFORE Customer
    // Requests (a listed number is answered here) and AFTER the other features.
    reportsAiService.init({
      tallyClient: createTallyClient({ timeoutMs: 60_000 }),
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
      tallyClient: createTallyClient({ timeoutMs: 60_000 }),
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
      tallyClient: createTallyClient({ timeoutMs: 30_000 }),
      getTallyConfig: () => tallyService.getConfig(),
      whatsapp: whatsappService,
      renderPdf: renderVoucherPdf, // bill-wise reminders: each bill's Tally invoice print
      dataDir: app.getPath('userData'),
      queue: actionQueue,
    });
    outstandingReminderService.pruneCompanies();
    tallyService.on('companies-changed', () => outstandingReminderService.pruneCompanies());
    // After sleep/hibernate, reconnect immediately instead of waiting for backoff.
    powerMonitor.on('resume', () => {
      whatsappService.retryAll();
      tallyService.check().catch(() => {});
    });
    powerMonitor.on('unlock-screen', () => whatsappService.retryAll());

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
