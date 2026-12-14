// System-tray presence: the connector keeps WhatsApp and Tally connected when
// its window is closed or minimized. Closing the window hides it to the tray;
// the app only stops via "Quit" in the tray menu (or Windows shutdown / update).
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Menu, Notification, Tray, app, nativeImage } from 'electron';
import { appState } from './appState.js';
import { getSetting, setSetting } from './database.js';
import { describeStatus } from './statusLabels.js';
import { PUBLISHER } from './publisher.js';

const ASSETS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets');

let tray = null;
let getWindow = () => null;
let quitting = false;
let lastMenuKey = '';

export function isQuitting() {
  return quitting;
}

export function markQuitting() {
  quitting = true;
}

function icon() {
  const file = process.platform === 'win32' ? 'icon.ico' : 'tray.png';
  const image = nativeImage.createFromPath(path.join(ASSETS, file));
  return process.platform === 'win32' ? image : image.resize({ width: 22, height: 22 });
}

export function showWindow() {
  const win = getWindow();
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function summary(snapshot) {
  const wa = describeStatus(snapshot.whatsapp?.status).label;
  const tally = describeStatus(snapshot.tally?.status).label;
  return { wa, tally };
}

function rebuild(snapshot = appState.snapshot()) {
  if (!tray) return;
  const { wa, tally } = summary(snapshot);
  const accounts = (snapshot.whatsapp?.accounts ?? []).map(
    (a) => `${a.label}${a.phoneNumber ? ` (${a.phoneNumber})` : ''}: ${describeStatus(a.status).label}`,
  );
  const key = JSON.stringify([wa, tally, accounts]);
  if (key === lastMenuKey) return;
  lastMenuKey = key;

  tray.setToolTip(`WhatsApp Tally Connector\nWhatsApp: ${wa}\nTally: ${tally}`.slice(0, 127));
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Open WhatsApp Tally Connector', click: showWindow },
      { type: 'separator' },
      { label: `WhatsApp: ${wa}`, enabled: false },
      ...accounts.map((label) => ({ label: `   ${label}`, enabled: false })),
      { label: `Tally: ${tally}`, enabled: false },
      { type: 'separator' },
      { label: `${PUBLISHER.name}`, enabled: false },
      { label: `Support: ${PUBLISHER.supportEmail}`, enabled: false },
      { type: 'separator' },
      {
        label: 'Quit (stop syncing WhatsApp)',
        click: () => {
          quitting = true;
          app.quit();
        },
      },
    ]),
  );
}

export function initTray({ getMainWindow }) {
  getWindow = getMainWindow;
  try {
    tray = new Tray(icon());
  } catch (error) {
    // No tray available (e.g. some Linux desktops): closing then quits as usual.
    console.error('[tray] unavailable:', error?.message ?? error);
    tray = null;
    return false;
  }
  tray.on('click', showWindow);
  tray.on('double-click', showWindow);
  rebuild();
  appState.on('change', (snapshot) => rebuild(snapshot));
  return true;
}

export function hasTray() {
  return Boolean(tray);
}

// Linux desktops often show no tray icon (GNOME without the AppIndicator extension), and on
// Wayland a hidden window may not come back when the app icon is clicked again. There the
// window is minimized instead, so it stays in the dock / task bar.
export const TRAY_HIDES_WINDOW = process.platform !== 'linux';

/** Called when the user closes the window: hide to the tray instead of quitting. */
export function hideToTray(win) {
  if (TRAY_HIDES_WINDOW) win.hide();
  else win.minimize();
  if (getSetting('ui.tray_notice_shown') || !Notification.isSupported()) return;
  setSetting('ui.tray_notice_shown', true);
  new Notification({
    title: 'WhatsApp Tally Connector is still running',
    body: 'WhatsApp stays connected in the background. Use the tray icon to open the app or quit.',
    icon: path.join(ASSETS, 'tray@2x.png'),
    silent: true,
  }).show();
}

export function destroyTray() {
  tray?.destroy();
  tray = null;
}
