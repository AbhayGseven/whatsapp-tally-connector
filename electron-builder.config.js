import { loadEnv, requireEnv } from './scripts/env.js';
// electron-builder configuration.
//   Windows NSIS installer:      npm run dist:win    (scripts/build-win.js, needs Wine)
//   Ubuntu .deb + AppImage:      npm run dist:linux  (scripts/build-linux.js)
//
// Licensing (Firebase / Firestore, see firebase/README.md), required - from .env
// (see .env.example) or the environment:
//   FIREBASE_PROJECT_ID  Firebase project with the licenses
//   FIREBASE_API_KEY     its web API key
//
// Optional environment variables at build time:
//   UPDATE_URL  HTTPS folder where you upload new releases (latest.yml + Setup.exe).
//               When set, installed copies update themselves automatically.

// What goes into the app: only the main process, the built renderer and package.json
// (production dependencies are added by electron-builder). Repeated in the win / linux
// sections, because a platform "files" list replaces this one: a list of exclusions alone
// would package the whole project folder (dev data with a WhatsApp session, sources, tests).
const APP_FILES = [
  'electron/**/*',
  'dist/**/*',
  'package.json',
  // never, whatever the patterns above match
  '!**/.dev-data/**',
  '!**/.env*',
  '!**/*.pem',
  '!**/*.pfx',
];

const updateUrl = process.env.UPDATE_URL?.trim() || null;
if (updateUrl && !updateUrl.startsWith('https://')) {
  throw new Error('UPDATE_URL must start with https://');
}

// Baked into the packaged package.json (inside app.asar, protected by the asar
// integrity fuse). The app never reads these from the environment once packaged.
// The Firebase project that holds the licenses (Firestore: serials/<Tally serial>).
// Both values are public identifiers (the Firestore rules protect the data).
loadEnv();
const firebaseProjectId = requireEnv('FIREBASE_PROJECT_ID', 'the Firebase project with the licenses');
const firebaseApiKey = requireEnv('FIREBASE_API_KEY', "Firebase console -> Project settings -> Your apps -> apiKey");
if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(firebaseProjectId)) throw new Error('FIREBASE_PROJECT_ID is not a valid Firebase project id.');
if (!/^[A-Za-z0-9_-]{20,60}$/.test(firebaseApiKey)) throw new Error('FIREBASE_API_KEY is not a valid Firebase web API key.');

export default {
  // Never change appId after the first release: Windows uses it to recognise
  // the installed application for upgrades and uninstall.
  appId: 'com.whatsapp-tally-connector.desktop',
  productName: 'WhatsApp Tally Connector',
  copyright: `Copyright © ${new Date().getFullYear()} Gseven Computer Business Pvt Ltd`,

  directories: {
    output: 'release',
    buildResources: 'build',
  },

  // The renderer is bundled by Vite into dist/, so only the main process,
  // the built renderer and production dependencies are packaged.
  extraMetadata: {
    gwtLicense: { projectId: firebaseProjectId, apiKey: firebaseApiKey },
  },

  files: APP_FILES,
  asar: true,
  // Native modules (the ngrok tunnel of the WhatsApp API) load from outside the archive.
  asarUnpack: ['**/*.node'],

  // Electron fuses are flipped inside the binary at build time and cannot be
  // re-enabled by command-line flags or environment variables.
  electronFuses: {
    runAsNode: false,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
    enableCookieEncryption: true,
    enableEmbeddedAsarIntegrityValidation: true,
    onlyLoadAppFromAsar: true,
  },

  win: {
    // sharp's Linux binaries come from the Ubuntu dev install and are useless on
    // Windows; sharp falls back to its portable WebAssembly build (@img/sharp-wasm32).
    files: [
      ...APP_FILES,
      '!node_modules/@img/sharp-linux*/**',
      '!node_modules/@img/sharp-libvips-linux*/**',
      // the ngrok tunnel's Linux part comes from the Ubuntu build machine; Windows uses ngrok-win32-x64-msvc
      '!node_modules/@ngrok/ngrok-linux*/**',
    ],
    target: [{ target: 'nsis', arch: ['x64'] }],
    // cloudflared for each customer's own Cloudflare tunnel (scripts/fetch-cloudflared.js)
    extraResources: [{ from: 'build/vendor/cloudflared/win', to: 'cloudflared' }],
    icon: 'build/icon.ico',
    executableName: 'WhatsAppTallyConnector',
    requestedExecutionLevel: 'asInvoker',
  },

  nsis: {
    artifactName: 'WhatsApp-Tally-Connector-Setup.exe',
    oneClick: false,
    perMachine: false,
    allowToChangeInstallationDirectory: true,
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
    shortcutName: 'WhatsApp Tally Connector',
    uninstallDisplayName: 'WhatsApp Tally Connector',
    // Programs & Features: Publisher comes from package.json author; support link:
    uninstallUrlHelp: 'mailto:support@gseven.in',
    installerIcon: 'build/icon.ico',
    uninstallerIcon: 'build/icon.ico',
    installerHeaderIcon: 'build/icon.ico',
    runAfterFinish: true,
    // Keep %APPDATA%\WhatsApp Tally Connector (device UUID, WhatsApp sessions,
    // queues) on uninstall and on every update.
    deleteAppDataOnUninstall: false,
    include: 'build/installer.nsh',
  },

  linux: {
    target: [
      { target: 'deb', arch: ['x64'] },
      { target: 'AppImage', arch: ['x64'] },
    ],
    icon: 'build/icon.png',
    executableName: 'whatsapp-tally-connector',
    extraResources: [{ from: 'build/vendor/cloudflared/linux', to: 'cloudflared' }],
    category: 'Office',
    synopsis: 'Connects WhatsApp to Tally',
    description: 'Connects Tally companies with one or more WhatsApp numbers.',
    maintainer: 'Gseven Computer Business Pvt Ltd <support@gseven.in>',
    vendor: 'Gseven Computer Business Pvt Ltd',
    // Window <-> menu entry association in the dock / taskbar.
    syncDesktopName: true,
    desktop: {
      entry: {
        Name: 'WhatsApp Tally Connector',
        Keywords: 'whatsapp;tally;chat;',
      },
    },
    // Linux build: drop the Windows sharp binaries instead.
    files: [...APP_FILES, '!node_modules/@img/sharp-win32*/**', '!node_modules/@ngrok/ngrok-win32*/**'],
  },

  deb: {
    artifactName: 'whatsapp-tally-connector_${version}_amd64.${ext}',
    // libsecret: the device token is encrypted with the desktop keyring.
    depends: ['libgtk-3-0', 'libnotify4', 'libnss3', 'libxss1', 'libxtst6', 'xdg-utils', 'libatspi2.0-0', 'libuuid1', 'libsecret-1-0'],
    recommends: ['gnome-keyring', 'libappindicator3-1'],
  },

  appImage: {
    artifactName: 'WhatsApp-Tally-Connector-${version}.AppImage',
  },

  publish: updateUrl ? [{ provider: 'generic', url: updateUrl }] : null,
};
