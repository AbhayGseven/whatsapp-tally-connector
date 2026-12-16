# Licenses in Firebase (Firestore, free Spark plan)

No server: the connector app reads Firestore itself. The rules in `firestore.rules`
are what protect the data, so they must be published exactly as they are.

## One-time setup (Firebase console, project gseventallysync)

1. **Build → Firestore Database → Create database**: production mode, location
   `asia-south1 (Mumbai)`.
2. **Firestore Database → Rules**: replace everything with the contents of
   `firestore.rules`, then **Publish**.
3. **Data**: add the documents below (example values in `seed/example.json`).

## Admin page: https://gseventallysync.web.app

`hosting/` is a small page for adding and renewing serials, resetting PCs and editing the
sales contact. Sign in with Google; only **dev.gseven@gmail.com** can read the list or
write (set in `firestore.rules` → `isAdmin()` and `hosting/app.js` → `ADMIN`; change both
to add another admin). Publish page and rules after any change:

    cd firebase && firebase deploy --only hosting,firestore:rules

Once: Firebase console → Authentication → Get started → Sign-in method → **Google** → Enable.

## Serial API (for another app)

`api/`: create / read / update / delete serials from a backend app, through Firestore's
REST API, logged in as the **Serial API** account. See [api/README.md](api/README.md).

## Documents

**`serials/<Tally serial>`** (document id = the Tally serial number, digits only)

| Field | Type | Required | Meaning |
|---|---|---|---|
| `status` | string | **yes** | `Active` (anything else, e.g. `Blocked`, stops it) |
| `plan_start_date` | string `YYYY-MM-DD` (or timestamp) | **yes** | first day |
| `plan_end_date` | string `YYYY-MM-DD` (or timestamp) | **yes** | last day (valid through the whole day, India time) |
| `daily_message_limit` | number | **yes** | WhatsApp API messages per day, 0 = no limit |
| `customer_name` | string | no | shown in the app |
| `plan` | string | no | plan name, shown in the app |
| `max_pcs` | number | no (1) | PCs allowed |
| `max_whatsapp_accounts` | number | no (1) | WhatsApp numbers allowed |
| `api_enabled` | boolean | no (true) | set `false` to turn the WhatsApp API off |

**`serials/<serial>/pcs/<1..max_pcs>`**: created by the app when a PC activates
(`machine` = hash of the PC's id, `pc_name`, `app_version`, `activated_at`).
**Reset a PC** (customer changes computer): delete its document here.

**`public/settings`**: `sales_phone`, `sales_whatsapp`, `sales_email`, `sales_message`
(shown when a serial is refused or expired).

## What the app does

- **Activate**: reads the serial from Tally, reads `serials/<serial>`. It must exist,
  be `Active`, and today must be between the plan dates. Then it takes the first free
  place `pcs/1..max_pcs` (or the one it already has).
- **Every hour**: reads the serial and its own place again. End date passed → locked
  (expired); `Blocked` → locked; place deleted → not activated. A new end date unlocks.
- **Offline**: works 3 days from the last successful check.

## What the rules allow

- Anyone may read **one** serial or place if they know its id; nobody can **list**
  serials or places, and nobody (but you in the console) can change a serial.
- A PC place can only be **created**, only if the serial is `Active`, only numbered
  up to `max_pcs`, only with the fields above, and never changed or deleted after.

## Free plan usage

Each check is 3 document reads; a PC checks once an hour (24 checks, ~72 reads a day).
The free plan allows 50,000 reads and 20,000 writes a day: room for about 600 PCs.
Writes happen only when a PC activates.
