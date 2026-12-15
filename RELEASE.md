# Releasing WhatsApp Tally Connector

## Build settings

| Variable | Required | Value |
|---|---|---|
| `FIREBASE_PROJECT_ID` | no | Firebase project with the licenses (default `gseventallysync`) |
| `FIREBASE_API_KEY` | no | its web API key (default: the gseventallysync web app's key) |
| `UPDATE_URL` | for auto-updates | `https://` folder where releases are uploaded |
| `CSC_LINK`, `CSC_KEY_PASSWORD` | for signing | the code-signing certificate (`.pfx`) and its password |

Before releasing, the Firestore rules in `firebase/firestore.rules` must be published in that project (see firebase/README.md).

## Steps

1. Bump `"version"` in `package.json` (e.g. `1.0.0`). Auto-update only installs a higher version.
2. Run the tests (Node 22+): `npm test`.
3. Build the Windows installer on Ubuntu:
   ```bash
   sudo apt install -y osslsigncode            # once, for signing
   UPDATE_URL=https://updates.example.com/whatsapp-tally-connector \
   CSC_LINK=/secure/gseven-codesign.pfx CSC_KEY_PASSWORD=… \
   npm run dist:win
   ```
   The build fetches the Windows part of the ngrok tunnel module by itself.
4. Test the installer: `npm run test:installer` (Wine), then on a real Windows 10/11 PC:
   - install; the License page opens; activate with a Tally whose serial is saved in Firestore;
   - Configure Tally, connect a company, scan the WhatsApp QR;
   - WhatsApp API page: create a key, send a test message with curl; open `<address>/v1/docs`;
   - SmartScreen shows the publisher (signed build) instead of "Unknown publisher".
5. Publish: upload `latest.yml`, `WhatsApp-Tally-Connector-Setup.exe` and `.blockmap` from `release/` to
   `UPDATE_URL`. Installed connectors update themselves within 6 hours (or *Restart and update*).
6. Tag the release in git (`v1.0.0`).

## Code signing

Buy an OV or EV code-signing certificate in the name of Gseven Computer Business Pvt Ltd. With a `.pfx`, set
`CSC_LINK` / `CSC_KEY_PASSWORD` as above. EV certificates usually live on a hardware token or a cloud signing
service: sign `release/WhatsApp-Tally-Connector-Setup.exe` with that tool after the build instead (and rebuild
`latest.yml` with `npx electron-builder --prepackaged` if auto-update is used, so its checksum matches).

## What is in a build

- The license server address and its public key, inside `app.asar` (protected by the asar integrity fuse; the
  packaged app never reads them from the environment).
- No secrets: each PC makes its own device key at activation; API keys, webhook secrets and the ngrok token are
  created by the customer and stored encrypted on their PC.
