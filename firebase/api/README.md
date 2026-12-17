# Serial API: create, read, update, delete Tally serials from another app

For a **backend** app (ERPNext, a billing system, any server). There is no server of
our own: the app calls **Firestore's REST API** directly, logged in as the
**Serial API** account. The Firestore rules (`../firestore.rules`) let that account
manage `serials` and their PC places, and nothing else. Free on the Spark plan.

- **Python**: use `gwt_serials.py` (one file, standard library only), see below.
- **Any other language**: the HTTP calls are in *REST reference*.

> **Your own access token (current setup):** Read and List are public. Create / Update /
> Delete need your token: send ONE `POST .../documents:commit` with two writes - a key check
> `keychecks/<serials|trials>_<serial>` = `{"token": "<your token>"}` with
> `"updateTransforms": [{"fieldPath": "at", "setToServerValue": "REQUEST_TIME"}]`, then the
> change. Firebase checks the token's SHA-256 against `tokenHashes()` in `../firestore.rules`.
> Tokens: `node firebase/scripts/api-token.mjs new|list|remove <label>` (kept in `.env`
> LICENCE_API_TOKENS), then `firebase deploy --only firestore:rules`. Postman:
> `serial-api.postman_collection.json` ("Licences · Firebase (your token)"). The login steps
> below still work for the API accounts.

## Credentials

| | |
|---|---|
| Account e-mail | `serial-api@gseventallysync.firebaseapp.com` |
| E-mail / password | `SERIAL_API_EMAIL` / `SERIAL_API_PASSWORD` in the project's `.env` (never committed) |
| Project id | `gseventallysync` |
| Web API key | `FIREBASE_API_KEY` in the project's `.env` |

Give the other app these values the same way (its own `.env`, readable only by that app).
Change the password: `./change-password.sh` (then update the file on the other server).
Public sign-up is turned off in the project, so nobody can create accounts.

## Python

```python
from gwt_serials import SerialApi, SerialApiError

api = SerialApi.from_env()          # reads the project's .env

api.create_serial("712345678", status="Active", plan_start_date="2026-12-15",
                  plan_end_date="2027-12-14", daily_message_limit=2000,
                  customer_name="ABC Traders", plan="Yearly", max_pcs=1)
api.get_serial("712345678")            # {'serial': '712345678', 'status': 'Active', ...} or None
api.list_serials()                     # [ {...}, ... ]
api.update_serial("712345678", plan_end_date="2028-12-14")   # renew
api.update_serial("712345678", status="Blocked")             # stop it
api.update_serial("712345678", customer_name=None)           # remove an optional field
api.list_pcs("712345678")              # [{'slot': '1', 'pc_name': ..., 'activated_at': ...}]
api.reset_pc("712345678", "1")         # customer changed computer
api.delete_serial("712345678")         # serial and its PC places

try:
    api.update_serial("712345678", max_pcs=99)
except SerialApiError as e:
    print(e.status, e.code, e)         # 403 PERMISSION_DENIED Not allowed: ... breaks the rules
```

The login token (1 hour) is fetched and refreshed automatically.

## Postman

Run `node firebase/api/postman-env.mjs` (makes `local.postman_environment.json` from
`.env`, never committed), then Postman → Import both that file and
`serial-api.postman_collection.json`, and choose the environment top right. Any request logs in by itself; edit the variables
`serial`, dates and limits instead of the JSON bodies. Folders: Login, Serials
(create, get, list, renew, block, unblock, change limits, delete), PCs (list, reset),
Public (what the connector reads without login, and the refused list).

## Free trials

A Tally serial that is **not** in `serials` gets a free trial on its first activation:
`trials/<serial>` (`machine`, `pc_name`, `app_version`, `started_at` = Google's time,
optional `status: "Blocked"`). It lasts `trial_days` (public/settings, default 7) through
its last day, on one PC, once per serial.

```python
api.list_trials()                  # all trials
api.get_trial("799999999")         # one, or None
api.block_trial("799999999")       # stop it (block_trial(..., blocked=False) to undo)
api.delete_trial("799999999")      # remove it - the serial may then start a NEW trial
api.create_serial("799999999", ...)  # convert to paid: the PC switches at its next check
```

REST: `GET $DOCS/trials`, `GET $DOCS/trials/<serial>`,
`PATCH $DOCS/trials/<serial>?updateMask.fieldPaths=status&currentDocument.exists=true`
(only `status` may change), `DELETE $DOCS/trials/<serial>`. Postman: the "Free trials" folder.

## Fields

| Field | Type | Required | Rule |
|---|---|---|---|
| `status` | string | yes | `Active` or `Blocked` |
| `plan_start_date` | string | yes | `YYYY-MM-DD` |
| `plan_end_date` | string | yes | `YYYY-MM-DD`, not before the start (valid through the whole day, India time) |
| `daily_message_limit` | integer | yes | ≥ 0, 0 = no limit |
| `customer_name`, `plan` | string | no | ≤ 140 characters |
| `notes` | string | no | ≤ 1000 characters |
| `max_pcs` | integer | no | 1–50 (default 1) |
| `max_whatsapp_accounts` | integer | no | ≥ 1 (default 1) |
| `api_enabled` | boolean | no | default true |

The document id is the Tally serial (6–20 digits). Any other field, wrong type or bad
date is refused by the rules (403 `PERMISSION_DENIED`).

## REST reference (any language)

```
AUTH  = https://identitytoolkit.googleapis.com/v1
DOCS  = https://firestore.googleapis.com/v1/projects/gseventallysync/databases/(default)/documents
KEY   = <FIREBASE_API_KEY from .env>
```

**1. Log in** (token valid 1 hour; log in again or refresh before it ends)

```bash
curl -X POST "$AUTH/accounts:signInWithPassword?key=$KEY" -H 'Content-Type: application/json' \
  -d '{"email":"serial-api@gseventallysync.firebaseapp.com","password":"<password>","returnSecureToken":true}'
# -> {"idToken": "<TOKEN>", "refreshToken": "...", "expiresIn": "3600"}

# refresh:
curl -X POST "https://securetoken.googleapis.com/v1/token?key=$KEY" \
  -d grant_type=refresh_token -d refresh_token=<refreshToken>     # -> {"id_token": ...}
```

Every call below sends `Authorization: Bearer <TOKEN>`. Firestore values are typed:
text `{"stringValue": "..."}`, numbers `{"integerValue": "2000"}` (as text), yes/no
`{"booleanValue": true}`.

**2. Create**: fails with 409 `ALREADY_EXISTS` if the serial is there

```bash
curl -X POST "$DOCS/serials?documentId=712345678" -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"fields": {
    "status": {"stringValue": "Active"},
    "plan_start_date": {"stringValue": "2026-12-15"},
    "plan_end_date": {"stringValue": "2027-12-14"},
    "daily_message_limit": {"integerValue": "2000"},
    "customer_name": {"stringValue": "ABC Traders"},
    "max_pcs": {"integerValue": "1"} }}'
```

**3. Read one / list**

```bash
curl "$DOCS/serials/712345678" -H "Authorization: Bearer $TOKEN"          # 404 NOT_FOUND if not registered
curl "$DOCS/serials?pageSize=300" -H "Authorization: Bearer $TOKEN"       # more pages: &pageToken=<nextPageToken>
```

**4. Update** only the fields named in `updateMask` (a named field missing from the body is removed)

```bash
curl -X PATCH "$DOCS/serials/712345678?updateMask.fieldPaths=plan_end_date&updateMask.fieldPaths=status&currentDocument.exists=true" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"fields": {"plan_end_date": {"stringValue": "2028-12-14"}, "status": {"stringValue": "Active"}}}'
```

**5. Delete**: delete its PC places first (Firestore does not delete them by itself)

```bash
curl "$DOCS/serials/712345678/pcs" -H "Authorization: Bearer $TOKEN"                 # PC places
curl -X DELETE "$DOCS/serials/712345678/pcs/1" -H "Authorization: Bearer $TOKEN"     # reset one PC
curl -X DELETE "$DOCS/serials/712345678" -H "Authorization: Bearer $TOKEN"
```

## Errors

| HTTP | code | Meaning |
|---|---|---|
| 400 | `INVALID_PASSWORD` / `EMAIL_NOT_FOUND` / `INVALID_LOGIN_CREDENTIALS` | wrong login |
| 401 | `UNAUTHENTICATED` | token missing or expired: log in again |
| 403 | `PERMISSION_DENIED` | not allowed, or the data breaks the field rules |
| 404 | `NOT_FOUND` | no such serial |
| 409 | `ALREADY_EXISTS` | create of a serial that exists |
| 429 | `RESOURCE_EXHAUSTED` | free daily quota used up (50,000 reads / 20,000 writes per day) |

## Effect on customers

Changes reach the customer's connector at its next hourly check (or **Check now**):
a new `plan_end_date` renews, `Blocked` locks it, deleting a PC place deactivates that PC,
deleting the serial deactivates all its PCs.
