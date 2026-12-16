#!/usr/bin/env bash
# Gives the Serial API account a new random password and saves it in the project's .env
# (SERIAL_API_PASSWORD; never shown). Needs `firebase login` as the project owner and
# SERIAL_API_UID / FIREBASE_PROJECT_ID in .env. Afterwards update the apps that use it
# (and run `node postman-env.mjs` again for Postman).
set -euo pipefail
ENV_FILE="$(cd "$(dirname "$0")/../.." && pwd)/.env"
[[ -f $ENV_FILE ]] || { echo "no .env at $ENV_FILE (see .env.example)" >&2; exit 1; }
firebase projects:list --non-interactive >/dev/null # refreshes the login token
TOKEN=$(node -e "const c=require(process.env.HOME+'/.config/configstore/firebase-tools.json');console.log(c.tokens?.access_token||'')")
python3 - "$ENV_FILE" "$TOKEN" <<'PY'
import json, re, secrets, sys, urllib.request
path, token = sys.argv[1], sys.argv[2]
text = open(path, encoding="utf-8").read()
env = dict(re.findall(r"^([A-Z_]+)=(.*)$", text, re.M))
uid, project = env.get("SERIAL_API_UID"), env.get("FIREBASE_PROJECT_ID")
if not uid or not project:
    sys.exit("SERIAL_API_UID and FIREBASE_PROJECT_ID must be set in .env")
pw = secrets.token_urlsafe(30)
req = urllib.request.Request(
    f"https://identitytoolkit.googleapis.com/v1/projects/{project}/accounts:update",
    data=json.dumps({"localId": uid, "password": pw}).encode(),
    headers={"Authorization": f"Bearer {token}", "X-Goog-User-Project": project, "Content-Type": "application/json"},
    method="POST")
urllib.request.urlopen(req, timeout=20).read()
text = re.sub(r"^SERIAL_API_PASSWORD=.*$", f"SERIAL_API_PASSWORD={pw}", text, flags=re.M)
open(path, "w", encoding="utf-8").write(text)
print(f"new password saved in {path}")
PY
