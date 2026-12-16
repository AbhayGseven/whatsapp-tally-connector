# WhatsApp ERP Connector

A small Windows desktop app that connects one computer's WhatsApp account(s) to a central ERPNext server. ERPNext owns all business logic. This app only maintains the WhatsApp connection, forwards incoming messages, and runs send commands that ERPNext has authorized.

Stack: Electron 45 · Vue 3 · Vite 8 · Pinia · vue-router · `node:sqlite` (built into Electron, so no native modules).

Published by **Gseven Computer Business Pvt Ltd**. Support: support@gseven.in

## Running in the background

The connector is meant to run all the time. **Closing or minimizing the window does not disconnect WhatsApp**: closing hides the window to the system tray (a notification says so the first time), and WhatsApp and ERPNext stay connected.

- **Tray icon:** click it to open the window. Right-click for the live WhatsApp/ERPNext status, the publisher and support details, and **Quit** (the only way to stop syncing).
- **Starting at Windows login** goes straight to the tray, with no window.
- **Launching the app again** while it's running just opens the existing window.
- **Windows shutdown/logoff and automatic updates** close the app normally.

## Requirements (Ubuntu 24.04 development machine)

- Node.js 22.12 or newer (Node 24 LTS also works)
- A desktop session with GNOME Keyring or KWallet (needed to encrypt credentials)

## Setup

```bash
cd whatsapp-erp-connector
npm install          # the postinstall step also downloads the Electron binary if npm skipped it
```

## Commands

| Command | Purpose |
| --- | --- |
| `npm run dev` | Vite dev server with hot reload, plus Electron. Restart after changing anything in `electron/`. |
| `npm run preview` | Production renderer build, run in Electron with no dev server |
| `npm run build:renderer` | Build the renderer into `dist/` |
| `npm run test:smoke` | End-to-end check: builds, launches Electron twice with a temporary data directory, and checks the UI, IPC, security boundary and persistence |
| `npm run test:messaging` | Phases 5–8 against a real ERPNext with a simulated WhatsApp socket (see below) |
| `npm run dist:win` | Build `release/WhatsApp-ERP-Connector-Setup.exe` (Windows 10/11 x64) on Ubuntu with Wine |
| `npm run dist:linux` | Build `release/whatsapp-erp-connector_<version>_amd64.deb` and `release/WhatsApp-ERP-Connector-<version>.AppImage` (Ubuntu x64) |
| `npm run test:installer` | Install, run, reinstall and uninstall that EXE in a throw-away Wine prefix, checking each step |
| `npm run icons` | Regenerate `build/icon.ico` / `build/icon.png` (requires Python + Pillow) |

To pass flags to Electron, put them after `--`, for example `npm run dev -- --remote-debugging-port=9222`.

To use a throw-away data directory during development (unpackaged builds only):
`CONNECTOR_USER_DATA_DIR=/tmp/wec-dev npm run dev`

### Linux development sandbox

Ubuntu 23.10+ uses AppArmor to restrict unprivileged user namespaces, and that breaks Chromium's sandbox for an Electron binary inside `node_modules`. The dev scripts detect this and start Electron with `--no-sandbox`, but only on Linux. The packaged Windows app is not affected.

To keep the sandbox on in development, run this (you'll need to repeat it after each `npm install`):

```bash
sudo chown root:root node_modules/electron/dist/chrome-sandbox
sudo chmod 4755 node_modules/electron/dist/chrome-sandbox
```

## Building the Windows installer on Ubuntu (Wine, no Docker)

### One-time setup

```bash
sudo dpkg --add-architecture i386
sudo apt update
sudo apt install -y wine wine64 wine32:i386
```

electron-builder needs `wine64` to write the icon, version info and asar integrity hash into the Windows `.exe`. NSIS itself runs natively on Linux. `wine32` is needed only by `npm run test:installer`, because the NSIS setup stub is a 32-bit program.

### Build

Licenses live in the Firebase project **gseventallysync** (Firestore, free Spark plan). Settings and secrets are in the project's **`.env`** (copy `.env.example`; never committed): `FIREBASE_PROJECT_ID` / `FIREBASE_API_KEY` are built into the app, the build stops without them. See [firebase/README.md](firebase/README.md).

```bash
npm run dist:win
```

The full release procedure (version, signing, testing, publishing updates) is in [RELEASE.md](RELEASE.md).

Output (about 2–3 minutes; the first run downloads Electron for Windows and NSIS):

```
release/WhatsApp-ERP-Connector-Setup.exe
release/WhatsApp-ERP-Connector-Setup.exe.blockmap
```

The build uses its own Wine prefix at `~/.cache/whatsapp-erp-connector/wine` and leaves `~/.wine` untouched.

### What the installer does

| Feature | How |
| --- | --- |
| Install | Setup wizard. Installs for the current user (default, no admin rights) into `%LOCALAPPDATA%\Programs\WhatsAppERPConnector`, or for all users. The folder can be changed. Silent install: `Setup.exe /S` |
| Shortcuts | Desktop and Start Menu shortcuts |
| Uninstall | Settings → Apps, or Control Panel → Programs & Features. Removes the program files, shortcuts and the startup entry |
| Start with Windows | Turned on at first launch (HKCU `Run` key, starts in the system tray). It can be toggled on the Connection Status screen |
| Publisher | Programs & Features shows *Gseven Computer Business Pvt Ltd* with a support link (mailto:support@gseven.in); the EXE's file properties carry the company name and copyright |
| Keeps WhatsApp sessions | `%APPDATA%\WhatsApp ERP Connector` (sessions, device UUID, queues) is never touched by updates or by uninstall (`deleteAppDataOnUninstall: false`) |
| Hardening | Electron fuses: no `ELECTRON_RUN_AS_NODE`, no `NODE_OPTIONS`, no `--inspect`, asar integrity checked, the app loads only from the asar archive |

### Automatic updates

Build with the HTTPS folder where you will publish releases:

```bash
UPDATE_URL=https://updates.example.com/whatsapp-erp-connector npm run dist:win
```

To release a new version, bump `"version"` in `package.json`, rebuild, and upload `latest.yml`, `WhatsApp-ERP-Connector-Setup.exe` and `.blockmap` from `release/` to that folder. Installed copies check every 6 hours and download in the background. The update is installed on the next app restart, or right away with **Restart and update** on the Connection Status screen. Only program files are replaced; WhatsApp sessions are kept.

A build made without `UPDATE_URL` has updates turned off, and the status screen says so.

### Licensing

The connector runs only for a Tally serial saved in Firestore (Firebase project `gseventallysync`) with a current plan. Sales adds and renews serials in the Firebase console (see [firebase/README.md](firebase/README.md)).

| | |
| --- | --- |
| First start | Only the **License** page opens. The serial is read from **Tally** (never typed); if Firestore has `serials/<serial>` with status Active and today within its plan dates, and a PC place is free (`max_pcs`), the PC is activated |
| Tally binding | The license belongs to that Tally serial. If the connector reaches a Tally with another serial it stops ("Other Tally"); a closed Tally never stops it |
| While running | The serial and this PC's place are read again every hour. Linking more WhatsApp numbers than `max_whatsapp_accounts` is refused |
| Expired / blocked | WhatsApp, Tally and all features stop, and the License page says why with the sales contact (`public/settings`). A new end date unlocks at the next check (or **Check now**) |
| Offline | Keeps working for 3 days after the last successful check, then asks for a connection |
| Tamper checks | The confirmed record is encrypted by the OS (DPAPI / `safeStorage`) and bound to this PC's machine id; a copied record, or a clock set back, locks the app. Times come from Google's servers. Firestore rules allow reading one serial, never listing, and creating a PC place only up to `max_pcs` |
| Development | `npm run dev` without `GWT_FIREBASE_PROJECT_ID` runs unlicensed. Set it (and optionally `GWT_FIREBASE_API_KEY`) to test against a Firebase project |

Changing PC: delete that PC's place (`serials/<serial>/pcs/<n>`) in the Firebase console, then activate on the new PC.

### WhatsApp API (served by the connector)

Your customers' software (website, ERP, CRM) uses the WhatsApp numbers linked in the connector through an
HTTP API that runs **inside the connector**. The license server only licenses it: the API answers only while
the subscription is active, includes the API (**WhatsApp API Enabled** on the plan) and was confirmed by the
license server within the last hour. Every request also needs an API key. Manage it all on the
**WhatsApp API** page: keys, webhooks, default number, port, public access, recent activity.

| Setting | Default | |
| --- | --- | --- |
| Port | 3000 | `http://127.0.0.1:3000/v1` on the PC |
| Office network | off | allow other computers on the LAN to call it |
| From the internet | ngrok | built-in ngrok tunnel (paste the authtoken from dashboard.ngrok.com; a reserved domain keeps the address), *My own tunnel* (Cloudflare Tunnel, port forwarding: enter its address), or off |

Authentication: `Authorization: Bearer gwt_…` (or `X-API-Key: gwt_…`). Replies are JSON: `{"ok": true, …}` or
`{"ok": false, "error": "<code>", "message": "…"}`.

| Method | Path | Body / purpose |
| --- | --- | --- |
| GET | `/v1/health` | no key: is the API ready |
| GET | `/v1/accounts` | linked WhatsApp numbers |
| POST | `/v1/messages/text` | `{from?, to, text}` |
| POST | `/v1/messages/media` | `{from?, to, caption?, filename?, mimetype?, url \| base64}` (image, video, audio, PDF, …) |
| POST | `/v1/numbers/check` | `{from?, phone}` is it on WhatsApp |
| GET | `/v1/jobs/{job_id}[?wait=10]` | queued → sent / failed, `delivery` (delivered / read), `result`, `error` |
| GET | `/v1/groups[?from=]`, `/v1/groups/{id}` | groups and members (live) |
| POST | `/v1/groups` | `{from?, name, members[], description?}` create |
| PATCH | `/v1/groups/{id}` | `{name?, description?, only_admins_send?, only_admins_edit?, only_admins_add?, join_approval?, disappearing_seconds?}` |
| POST | `/v1/groups/{id}/members`, `/admins`, `/invite`, `/requests`, `/leave` | `{add, remove}`, `{promote, demote}`, `{reset?}`, `{approve, reject}`, `{}` |
| POST | `/v1/groups/join` | `{from?, invite}` |
| GET / POST / DELETE | `/v1/webhooks`, `/v1/webhooks/{id}`, POST `/v1/webhooks/{id}/test` | events pushed to your URL |

```bash
curl -X POST http://127.0.0.1:3000/v1/messages/text \
  -H "Authorization: Bearer gwt_…" -H "Content-Type: application/json" \
  -d '{"to": "919876543210", "text": "Hello from my software"}'
```

- Changes are jobs (`202` + `job_id`; add `"wait": 10` to get the result in the same reply). They run through the
  **Action Queue** (speed limit per number, waiting while a number is disconnected, retries).
- `from` is a phone number, label or account id; without it the default number (set on the page) is used.
- `Idempotency-Key` header: the same key within 24 hours returns the first job instead of sending again.
- Limits: requests per minute per key (page setting), the plan's daily message limit, 16 MB per file, 5 new or joined
  groups per hour, 50 people per group request.
- Webhook events: `message.received`, `message.status`, `job.completed`, `account.status`, `group.members`,
  `group.updated`, `group.join_request`, `license.expiring`. Signed with `X-GWT-Signature: sha256=<HMAC of
  "<X-GWT-Timestamp>.<body>">`, retried for 24 hours.
- Data stays on the PC: keys as SHA-256, webhook secrets and the ngrok token encrypted with Windows DPAPI, jobs
  and deliveries deleted after 7 days.

### Code signing (recommended before distribution)

The EXE is unsigned, so Windows SmartScreen will warn "Unknown publisher" on first run. To sign it, set `CSC_LINK` (path to a `.pfx`) and `CSC_KEY_PASSWORD` before `npm run dist:win`. electron-builder signs through `osslsigncode`, so install that too: `sudo apt install osslsigncode`.

### Testing the installer without a Windows PC

```bash
npm run test:installer
```

This runs a silent install, first launch, upgrade-style reinstall and silent uninstall in a temporary Wine prefix, and checks files, shortcuts, registry entries, the device UUID and data preservation at each step. Wine can't verify the visual UI, so do a final check on a real Windows 10/11 machine before distributing.

## Ubuntu packages (.deb and AppImage)

`npm run dist:linux` builds both packages on Ubuntu. It needs no Docker and no Wine.

**.deb (recommended).** Install it like any Ubuntu app. It adds a menu entry and the `whatsapp-erp-connector` command:

```bash
sudo apt install ./release/whatsapp-erp-connector_<version>_amd64.deb
sudo apt remove whatsapp-erp-connector      # uninstall (your data in ~/.config is kept)
```

On Ubuntu 24.04 the package installs an AppArmor profile, so Chromium's sandbox stays on.

**AppImage.** A single file you can run without installing. On Ubuntu 22.04 and later, it needs FUSE 2 first:

```bash
sudo apt install libfuse2t64          # Ubuntu 24.04 (on 22.04: libfuse2)
chmod +x WhatsApp-ERP-Connector-<version>.AppImage
./WhatsApp-ERP-Connector-<version>.AppImage
```

If you move the AppImage, start it once from its new location so the login autostart entry follows it.

On both:
- **Start automatically.** The app adds `~/.config/autostart/whatsapp-erp-connector.desktop` on first launch. Turn it off in Connection Status.
- **Tray.** The window hides to the tray. Ubuntu's built-in "Ubuntu AppIndicators" extension shows the icon.
- **Device token storage.** The token is encrypted with GNOME Keyring (Secret Service). Without a keyring, the app refuses to store the token rather than keep it in plain text.

## Project structure

```
whatsapp-erp-connector/
├── electron/                      # Main process (Node.js, ES modules)
│   ├── main.js                    # App lifecycle, secure window, single-instance lock
│   ├── preload.cjs                # contextBridge API (CommonJS, as sandboxed preloads require)
│   ├── ipc/handlers.js            # Validated IPC handlers
│   └── services/
│       ├── database.js            # SQLite (node:sqlite), migrations, settings, device UUID
│       ├── erpnextService.js      # Login/logout, heartbeat, realtime + polling coordination
│       ├── erpnextApi.js          # HTTP client for the whatsapp_connector API (Electron-free)
│       ├── websocketService.js    # Frappe Socket.IO wake-up channel
│       ├── syncQueue.js           # Durable upload queue: incoming messages, media, receipts
│       ├── messageHandler.js      # Normalise incoming messages; validate + execute send jobs
│       ├── credentialService.js   # Server URL + device token, encrypted with OS safeStorage
│       ├── whatsappService.js     # Baileys connections: QR, reconnect, multi-account
│       ├── sessionManager.js      # Per-account auth directories (%APPDATA%\…\sessions\<id>)
│       ├── startupService.js      # Start with Windows (HKCU Run key)
│       ├── trayService.js         # System tray: run in background, status menu, Quit
│       ├── publisher.js           # Publisher + support details
│       ├── updateService.js       # electron-updater auto-updates
│       └── appState.js            # Status snapshot pushed to the UI
├── build/                         # Installer resources: icon.ico, icon.png, installer.nsh
├── electron-builder.config.js     # NSIS installer, fuses, update feed
├── src/                           # Renderer (Vue 3)
│   ├── App.vue                    # Shell + sidebar navigation
│   ├── router.js                  # Hash routes for the three screens
│   ├── pages/
│   │   ├── WhatsAppConnection.vue
│   │   ├── ERPNextSettings.vue
│   │   └── ConnectionStatus.vue
│   ├── components/                # StatusBadge, InfoRow
│   ├── stores/                    # Pinia: status, erpnext
│   └── utils/format.js
├── scripts/                       # dev, preview, smoke test, build-win, test-installer, make-icon
├── index.html                     # Contains the strict Content-Security-Policy
├── vite.config.js
└── package.json
```


## Connecting to ERPNext

The ERPNext side is the `whatsapp_connector` Frappe app (see its README).

1. Open **ERPNext Login** and enter the **ERPNext URL**, your **email** and **password**. Your ERPNext user needs the WhatsApp User role. **Test connection** checks that the server can be reached first.
2. Open **WhatsApp Connection** and link **one** WhatsApp number by scanning the QR code. One WhatsApp per computer.

The password is sent to ERPNext once and never saved. ERPNext returns an access token for this computer, and the app stores it encrypted (DPAPI on Windows, GNOME Keyring on Linux). ERPNext shows your number and the token on your **WhatsApp Connection User** row.

**Logging out** ends both connections on this computer: the ERPNext login, and the linked WhatsApp. The chats stay in ERPNext with their owner, and linking the same number again continues them. The same happens automatically when:
- a manager removes your access token,
- your ERPNext user is disabled,
- you log in on another computer.

The app then shows the login screen again.

While logged in, the app sends a heartbeat every 30 seconds (the server can change this), reports WhatsApp changes within 2 seconds, and retries with backoff (up to 5 minutes) when ERPNext can't be reached.

Copies upgraded from the enrollment-code version keep their linked WhatsApp, but ask the user to log in once.

For a live test against a local bench:

```bash
WEC_ERP_URL=http://127.0.0.1:8000 WEC_LOGIN_EMAIL=user@example.com WEC_LOGIN_PASSWORD=... npm run test:smoke
```

## Message flow

**Incoming:** WhatsApp → Baileys → normalise → durable queue (`incoming_queue` in SQLite, media in `media-queue/`) → ERPNext `push_incoming` → `upload_incoming_media`.
- Forwarded: text, images, video, audio/voice notes, documents, stickers, locations, contacts, reactions, polls, replies (quoted message ID), and messages typed on the phone itself (stored as Outgoing/Sent).
- Skipped: status updates, broadcasts, newsletters, protocol/system messages, and this app's own sends.
- Media is downloaded straight away (WhatsApp media links expire) and uploaded after the message. Files over the server's size limit are flagged rather than uploaded.
- Each queue row is deleted once ERPNext acknowledges it. A duplicate WhatsApp event is queued only once, and ERPNext also de-duplicates on device + account + message ID.

**Outgoing:** ERPNext queues a WhatsApp Message → real-time wake-up (or the 15 s poll, or the heartbeat's `pending_jobs`) → `claim_jobs` → validate → Baileys `sendMessage` → `report_job_result`.
- Every command is validated: a known command, an account on this computer, a target that is either a 7–15 digit number or a WhatsApp chat (`…@s.whatsapp.net`, group `…@g.us`, privacy-ID `…@lid`), and media only from the logged-in server's own download endpoint.
- `SEND_REACTION` (from the ERPNext WhatsApp Chat page) reacts to a message by its WhatsApp key; an empty emoji removes the reaction.
- **Exactly once:** each job ID and idempotency key is recorded in `outgoing_jobs`. A job delivered again is never resent; the stored result is reported instead. If the app stops in the middle of a send, the job is reported as failed (not retryable) instead of being guessed at.
- `success` means WhatsApp accepted the message. Delivered, read and played receipts are reported separately for messages this app sent.
- Failures: "not on WhatsApp" is permanent (Failed). "Account not connected" and network errors are retryable, so ERPNext puts the job back in the queue until it reaches the attempt limit.

**History & contacts:** right after a QR link, WhatsApp's history sync is processed. Messages from the last N days (set in ERPNext) are imported as history, and contacts, group names and privacy-ID ↔ phone mappings go through a durable `contact_queue` to ERPNext's *WhatsApp Contact* list (ERPNext's Contact DocType is never written to). Live messages from privacy-ID senders get their phone number from Baileys' LID map when it's known.

**Real-time:** the app connects to the site's Socket.IO with its device token. Events only wake it up; all data moves over HTTPS, so a missed event can't lose a message.

Version 0.4.0 or later is required for replies to privacy-ID contacts, group chats and reactions from ERPNext's WhatsApp Chat page. Behind nginx (production) nothing needs configuring. On a development bench, set **Realtime URL** in WhatsApp Connector Settings (e.g. `http://<bench-ip>:9000`).

### Testing phases 5–8 without a phone

```bash
WEC_ERP_URL=http://127.0.0.1:8000 \
WEC_ADMIN_TOKEN=<api_key>:<api_secret of a WhatsApp Manager> \
WEC_LOGIN_EMAIL=<WhatsApp User email> WEC_LOGIN_PASSWORD=<password> \
WEC_REALTIME_URL=http://127.0.0.1:9000 \
npm run test:messaging
```

This logs a test computer in with email and password, connects real-time, forwards incoming messages (including while offline and across a restart), and sends text, PDF and image jobs through a simulated WhatsApp socket. It also checks exactly-once delivery, failure handling, receipts and crash recovery, then logs out: 68 checks in total. It leaves one test device ("WEC messaging test") in ERPNext.

## WhatsApp on this computer

One WhatsApp number per computer, linked after logging in to ERPNext. The **WhatsApp Connection** tab has these actions:

- **Connect to WhatsApp**: shows a QR code. On the phone: WhatsApp → Linked devices → Link a device. Once linked, Connect restores the saved session without a QR code.
- **Cancel** (while a QR code is shown): drops a link that was not scanned.
- **Log out**: ends the link completely.
  - WhatsApp removes this computer from **Linked devices** on the phone. If the app is disconnected, it briefly reconnects with the saved session to do this.
  - The local session is deleted.
  - The chats stay in ERPNext, and the number is shown as *not linked*.
  - The next Connect starts fresh, with a QR code.

Other behaviour:
- **Reconnecting:** a connected WhatsApp reconnects automatically after an app restart, a Windows restart, a network drop or sleep. Retries back off exponentially from 1 s up to 60 s.
- **QR codes:** a QR code that isn't scanned expires after a few refreshes. Click Connect for a new one.
- **Logout from the phone:** if the phone logs this computer out, the link is dropped the same way as **Log out**.
- **Logout from ERPNext:** logging out of ERPNext also logs WhatsApp out.

## Data locations

Everything lives in Electron's per-user `userData` directory:

- Windows: `%APPDATA%\WhatsApp ERP Connector\`
- Linux (.deb, AppImage, dev): `~/.config/WhatsApp ERP Connector/`

`connector.db` holds the device UUID, settings and (later) the durable queues. App updates don't touch this directory, so the device identity and WhatsApp sessions survive an upgrade.

## Security model

- Renderer: `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, `webSecurity: true`, no `<webview>`, and all permission requests denied.
- Navigation, redirects and popups to anything other than the app's own page are blocked.
- IPC: every handler checks that the call comes from the app's own top-level frame. The preload exposes a fixed, frozen API (`window.connector`) and never `ipcRenderer` itself.
- ERPNext access: no API keys. The user logs in with their email and password, which are never stored, and the computer receives its own access token. The token is encrypted with Electron `safeStorage` (DPAPI on Windows), only ciphertext goes into SQLite, and it never reaches the renderer. If only a weak `basic_text` backend is available, the app refuses to log in. HTTP goes through Electron `net.fetch`, so Windows proxy settings and company CA certificates work.
- The ERPNext URL must be `https://` (`http://` is allowed for localhost only).
- A packaged build refuses to start with `--remote-debugging-port` or `--inspect`, and its Electron fuses disable run-as-Node, `NODE_OPTIONS` and inspector arguments, and enforce asar integrity.
- A single-instance lock stops two processes from sharing one WhatsApp session or queue.
- There is no local HTTP server.

## Phases

- [x] **Phase 1:** Electron + Vue desktop app, secure IPC, SQLite, device UUID, encrypted ERPNext config, the three screens
- [x] **Phase 2:** WhatsApp QR authentication (Baileys 7), multiple accounts, connect / disconnect / remove
- [x] **Phase 3:** Persistent sessions (restored on start), automatic reconnection with exponential backoff, immediate retry after sleep/resume
- [x] **Phase 4:** ERPNext login (URL + email + password, no API keys), per-computer access token in DPAPI, heartbeat with account sync, one WhatsApp per computer
- [x] **Phase 5:** Real-time wake-up over Frappe's own Socket.IO (device-token auth), with polling as a fallback
- [x] **Phase 6:** Incoming message forwarding (durable SQLite queue, de-duplication, survives offline periods and restarts)
- [x] **Phase 7:** Outgoing jobs: SEND_TEXT / SEND_IMAGE / SEND_DOCUMENT / SEND_PDF, exactly-once, Sent kept separate from Delivered/Read
- [x] **Phase 8:** Media both ways: incoming media uploaded as private files, outgoing attachments streamed from ERPNext, image preview thumbnails
- [x] **Phase 9:** Windows NSIS installer built on Ubuntu with native Wine (no Docker), auto-updates, start with Windows
