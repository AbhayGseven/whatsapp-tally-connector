#!/usr/bin/env bash
# Gives the Serial API account a new random password and saves it in
# ~/.config/gseven/serial-api.json (never shown). Needs `firebase login` as the
# project owner. Afterwards copy the file to the app that uses the API again.
set -euo pipefail
F=${1:-$HOME/.config/gseven/serial-api.json}
[[ -f $F ]] || { echo "no credentials file $F" >&2; exit 1; }
firebase projects:list --non-interactive >/dev/null # refreshes the login token
TOKEN=$(node -e "const c=require(process.env.HOME+'/.config/configstore/firebase-tools.json');console.log(c.tokens?.access_token||'')")
python3 - "$F" "$TOKEN" <<'PY'
import json, secrets, sys, urllib.request
path, token = sys.argv[1], sys.argv[2]
c = json.load(open(path))
pw = secrets.token_urlsafe(30)
req = urllib.request.Request(
    f"https://identitytoolkit.googleapis.com/v1/projects/{c['project_id']}/accounts:update",
    data=json.dumps({"localId": c["uid"], "password": pw}).encode(),
    headers={"Authorization": f"Bearer {token}", "X-Goog-User-Project": c["project_id"], "Content-Type": "application/json"},
    method="POST")
urllib.request.urlopen(req, timeout=20).read()
c["password"] = pw
import os
fd = os.open(path, os.O_WRONLY | os.O_TRUNC | os.O_CREAT, 0o600)
with os.fdopen(fd, "w") as f:
    json.dump(c, f, indent=2)
print(f"new password saved in {path}")
PY
