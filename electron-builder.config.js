// electron-builder configuration.
//   Windows NSIS installer:      npm run dist:win    (scripts/build-win.js, needs Wine)
//   Ubuntu .deb + AppImage:      npm run dist:linux  (scripts/build-linux.js)
//
// Required environment variables at build time (licensing, ERPNext app gwt_connector):
//   LICENSE_SERVER_URL  HTTPS address of the ERPNext site, e.g. https://erp.gseven.in
//   LICENSE_PUBLIC_KEY  "Public Key" from GWT Settings on that site
//
// Optional environment variables at build time:
//   UPDATE_URL  HTTPS folder where you upload new releases (latest.yml + Setup.exe).
//               When set, installed copies update themselves automatically.

const updateUrl = process.env.UPDATE_URL?.trim() || null;
if (updateUrl && !updateUrl.startsWith('https://')) {
  throw new Error('UPDATE_URL must start with https://');
}

// Baked into the packaged package.json (inside app.asar, protected by the asar
// integrity fuse). The app never reads these from the environment once packaged.
const licenseServerUrl = process.env.LICENSE_SERVER_URL?.trim().replace(/\/+$/, '') || null;
const licensePublicKey = process.env.LICENSE_PUBLIC_KEY?.trim() || null;
// Plain http only for a license server on the same computer (testing): that traffic never
// leaves the PC. Every other address must be https.
const loopbackHttp = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/[^?#@\s]*)?$/.test(licenseServerUrl ?? '');
if (!licenseServerUrl || (!loopbackHttp && !/^https:\/\/[^/?#@\s]+(\/[^?#@\s]*)?$/.test(licenseServerUrl))) {
  throw new Error(
    'LICENSE_SERVER_URL must be set to the https:// address of the ERPNext license site, e.g.\n' +
      '  LICENSE_SERVER_URL=https://erp.gseven.in LICENSE_PUBLIC_KEY=<GWT Settings public key> npm run dist:win',
  );
}
if (!licensePublicKey || !/^[A-Za-z0-9_-]{43}$/.test(licensePublicKey)) {
  throw new Error('LICENSE_PUBLIC_KEY must be the 43-character "Public Key" from GWT Settings on the license site.');
}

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
    gwtLicense: { serverUrl: licenseServerUrl, publicKey: licensePublicKey },
  },

  files: [
    'electron/**/*',
    'dist/**/*',
    'package.json',
  ],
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
    files: ['!node_modules/@img/sharp-win32*/**', '!node_modules/@ngrok/ngrok-win32*/**'],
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
