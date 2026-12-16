"""Tally serial licenses of WhatsApp Tally Connector: create, read, update, delete.

Another app (a backend) manages the serials in Firestore through this module. It logs
in as the "Serial API" account (e-mail + password); the Firestore rules let that account
do exactly this and nothing else. Python 3.8+, standard library only.

    from gwt_serials import SerialApi

    api = SerialApi.from_env()                            # the project's .env (see .env.example)
    api.create_serial("712345678", status="Active", plan_start_date="2026-12-15",
                      plan_end_date="2027-12-14", daily_message_limit=2000,
                      customer_name="ABC Traders", max_pcs=1)
    api.get_serial("712345678")                           # dict, or None if not registered
    api.update_serial("712345678", plan_end_date="2028-12-14")    # renew
    api.update_serial("712345678", status="Blocked")
    api.list_serials()                                    # all serials
    api.list_pcs("712345678")                             # PCs using it
    api.reset_pc("712345678", "1")                        # free a PC place
    api.delete_serial("712345678")                        # serial and its PC places
    api.list_trials(); api.block_trial("799999999")      # free trials of new Tally serials

Fields of a serial
    required  status ("Active" / "Blocked"), plan_start_date, plan_end_date ("YYYY-MM-DD"),
              daily_message_limit (int, 0 = no limit)
    optional  customer_name, plan, notes (str), max_pcs (int 1-50, default 1),
              max_whatsapp_accounts (int, default 1), api_enabled (bool, default True)
"""
from __future__ import annotations

import json
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request

__all__ = ["SerialApi", "SerialApiError"]

# The project's .env (two folders up): FIREBASE_PROJECT_ID, FIREBASE_API_KEY,
# SERIAL_API_EMAIL, SERIAL_API_PASSWORD. The real environment wins over the file.
PROJECT_ENV = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", ".env")


def read_env(path: str | None = None) -> dict:
    values = {}
    try:
        with open(path or PROJECT_ENV, encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                key, value = line.split("=", 1)
                values[key.strip()] = value.strip().strip("'\"")
    except FileNotFoundError:
        pass
    return {**values, **{k: v for k, v in os.environ.items() if k in values or k.startswith(("FIREBASE_", "SERIAL_API_"))}}
FIELDS = {
    "status": str, "plan_start_date": str, "plan_end_date": str, "daily_message_limit": int,
    "customer_name": str, "plan": str, "notes": str, "max_pcs": int,
    "max_whatsapp_accounts": int, "api_enabled": bool,
}
REQUIRED = ("status", "plan_start_date", "plan_end_date", "daily_message_limit")
_SERIAL = re.compile(r"^\d{6,20}$")
_DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


class SerialApiError(Exception):
    """status: HTTP status; code: Firestore / Auth error code (e.g. NOT_FOUND)."""

    def __init__(self, message: str, status: int = 0, code: str | None = None):
        super().__init__(message)
        self.status, self.code = status, code


class SerialApi:
    def __init__(self, email: str, password: str, project_id: str, api_key: str, timeout: float = 20):
        self.email, self._password = email, password
        self.project_id, self.api_key, self.timeout = project_id, api_key, timeout
        self._docs = f"https://firestore.googleapis.com/v1/projects/{project_id}/databases/(default)/documents"
        self._token, self._refresh, self._expires = None, None, 0.0

    @classmethod
    def from_env(cls, path: str | None = None) -> "SerialApi":
        """From the project's .env (or the file given, or the environment)."""
        env = read_env(path)
        missing = [k for k in ("FIREBASE_PROJECT_ID", "FIREBASE_API_KEY", "SERIAL_API_EMAIL", "SERIAL_API_PASSWORD") if not env.get(k)]
        if missing:
            raise SerialApiError(f"Set {', '.join(missing)} in .env (see .env.example).", 0, "CONFIG")
        return cls(env["SERIAL_API_EMAIL"], env["SERIAL_API_PASSWORD"], env["FIREBASE_PROJECT_ID"], env["FIREBASE_API_KEY"])

    @classmethod
    def from_file(cls, path: str) -> "SerialApi":
        """Credentials file: {"email", "password", "project_id", "api_key"}."""
        with open(path, encoding="utf-8") as f:
            c = json.load(f)
        return cls(c["email"], c["password"], c["project_id"], c["api_key"])

    # ------------------------------------------------------------------ serials

    def list_serials(self) -> list[dict]:
        out, page = [], None
        while True:
            query = {"pageSize": 300, **({"pageToken": page} if page else {})}
            data = self._call("GET", f"{self._docs}/serials?{urllib.parse.urlencode(query)}")
            out += [_from_doc(d) for d in data.get("documents", [])]
            page = data.get("nextPageToken")
            if not page:
                return out

    def get_serial(self, serial) -> dict | None:
        try:
            return _from_doc(self._call("GET", f"{self._docs}/serials/{_serial(serial)}"))
        except SerialApiError as e:
            if e.code == "NOT_FOUND":
                return None
            raise

    def create_serial(self, serial, **fields) -> dict:
        """Adds a serial; fails with code ALREADY_EXISTS if it is there already."""
        serial = _serial(serial)
        missing = [k for k in REQUIRED if fields.get(k) is None]
        if missing:
            raise SerialApiError(f"Missing required field(s): {', '.join(missing)}", 400, "INVALID_ARGUMENT")
        body = {"fields": _to_fields(fields)}
        return _from_doc(self._call("POST", f"{self._docs}/serials?documentId={serial}", body))

    def update_serial(self, serial, **fields) -> dict:
        """Changes only the given fields (None removes an optional field). The serial must exist."""
        serial = _serial(serial)
        if not fields:
            raise SerialApiError("Nothing to update.", 400, "INVALID_ARGUMENT")
        for k in fields:
            if k not in FIELDS:
                raise SerialApiError(f"Unknown field: {k}", 400, "INVALID_ARGUMENT")
        mask = "&".join(f"updateMask.fieldPaths={k}" for k in fields)
        body = {"fields": _to_fields({k: v for k, v in fields.items() if v is not None})}
        try:
            return _from_doc(self._call("PATCH", f"{self._docs}/serials/{serial}?{mask}&currentDocument.exists=true", body))
        except SerialApiError as e:
            if e.code == "PERMISSION_DENIED" and self.get_serial(serial) is None:
                raise SerialApiError(f"Serial {serial} is not registered.", 404, "NOT_FOUND") from None
            raise

    def delete_serial(self, serial) -> None:
        """Deletes the serial and its PC places (the PCs stop at their next check)."""
        serial = _serial(serial)
        for pc in self.list_pcs(serial):
            self.reset_pc(serial, pc["slot"])
        self._call("DELETE", f"{self._docs}/serials/{serial}")

    # ------------------------------------------------------------------ PC places

    def list_pcs(self, serial) -> list[dict]:
        """[{slot, machine, pc_name, app_version, activated_at}] of the PCs using the serial."""
        data = self._call("GET", f"{self._docs}/serials/{_serial(serial)}/pcs?pageSize=100")
        return [{"slot": d["name"].rsplit("/", 1)[1], **_from_doc(d, with_id=False)} for d in data.get("documents", [])]

    def reset_pc(self, serial, slot) -> None:
        """Frees a PC place: that PC stops within an hour and another PC can activate."""
        if not re.fullmatch(r"[1-9][0-9]?", str(slot)):
            raise SerialApiError("Bad PC slot.", 400, "INVALID_ARGUMENT")
        self._call("DELETE", f"{self._docs}/serials/{_serial(serial)}/pcs/{slot}")

    # ------------------------------------------------------------------ free trials
    # A Tally serial that is not registered gets a free trial on its first activation
    # (trials/<serial>, started at Google's time; public/settings.trial_days, default 7).

    def list_trials(self) -> list[dict]:
        """[{serial, pc_name, app_version, started_at, status?}] of all free trials."""
        data = self._call("GET", f"{self._docs}/trials?pageSize=300")
        return [_from_doc(d) for d in data.get("documents", [])]

    def get_trial(self, serial) -> dict | None:
        try:
            return _from_doc(self._call("GET", f"{self._docs}/trials/{_serial(serial)}"))
        except SerialApiError as e:
            if e.code == "NOT_FOUND":
                return None
            raise

    def block_trial(self, serial, blocked: bool = True) -> dict:
        """Blocked: the trial PC locks at its next check. blocked=False unblocks."""
        body = {"fields": {"status": {"stringValue": "Blocked" if blocked else "Active"}}}
        return _from_doc(self._call("PATCH", f"{self._docs}/trials/{_serial(serial)}?updateMask.fieldPaths=status&currentDocument.exists=true", body))

    def delete_trial(self, serial) -> None:
        """Removes a trial: its PC stops and the serial may start a NEW trial (prefer block_trial).
        To make it a paying customer, create_serial() with the same number instead."""
        self._call("DELETE", f"{self._docs}/trials/{_serial(serial)}")

    # ------------------------------------------------------------------ plumbing

    def _id_token(self) -> str:
        if self._token and time.time() < self._expires - 60:
            return self._token
        if self._refresh:
            try:
                d = self._post_json(f"https://securetoken.googleapis.com/v1/token?key={self.api_key}",
                                    {"grant_type": "refresh_token", "refresh_token": self._refresh})
                self._token, self._refresh = d["id_token"], d["refresh_token"]
                self._expires = time.time() + int(d["expires_in"])
                return self._token
            except SerialApiError:
                self._refresh = None
        d = self._post_json(f"https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key={self.api_key}",
                            {"email": self.email, "password": self._password, "returnSecureToken": True})
        self._token, self._refresh = d["idToken"], d["refreshToken"]
        self._expires = time.time() + int(d["expiresIn"])
        return self._token

    def _call(self, method: str, url: str, body: dict | None = None) -> dict:
        headers = {"Authorization": f"Bearer {self._id_token()}", "Content-Type": "application/json"}
        return self._request(method, url, body, headers)

    def _post_json(self, url: str, body: dict) -> dict:
        return self._request("POST", url, body, {"Content-Type": "application/json"})

    def _request(self, method, url, body, headers) -> dict:
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as r:
                raw = r.read()
                return json.loads(raw) if raw else {}
        except urllib.error.HTTPError as e:
            try:
                err = json.loads(e.read()).get("error", {})
            except ValueError:
                err = {}
            code = err.get("status") or err.get("message") or None
            message = err.get("message") or str(e)
            if code == "PERMISSION_DENIED":
                message = "Not allowed: wrong account, or the data breaks the rules (fields, types, dates)."
            raise SerialApiError(message, e.code, code) from None
        except urllib.error.URLError as e:
            raise SerialApiError(f"Cannot reach Firebase: {e.reason}") from None


def _serial(value) -> str:
    s = re.sub(r"[\s-]", "", str(value))
    if not _SERIAL.fullmatch(s):
        raise SerialApiError("A Tally serial is 6 to 20 digits.", 400, "INVALID_ARGUMENT")
    return s


def _to_fields(values: dict) -> dict:
    out = {}
    for k, v in values.items():
        kind = FIELDS.get(k)
        if kind is None:
            raise SerialApiError(f"Unknown field: {k}", 400, "INVALID_ARGUMENT")
        if kind is int and (isinstance(v, bool) or not isinstance(v, int)):
            raise SerialApiError(f"{k} must be a whole number.", 400, "INVALID_ARGUMENT")
        if kind is bool and not isinstance(v, bool):
            raise SerialApiError(f"{k} must be true or false.", 400, "INVALID_ARGUMENT")
        if kind is str and not isinstance(v, str):
            raise SerialApiError(f"{k} must be text.", 400, "INVALID_ARGUMENT")
        if k in ("plan_start_date", "plan_end_date") and not _DATE.fullmatch(v):
            raise SerialApiError(f"{k} must be YYYY-MM-DD.", 400, "INVALID_ARGUMENT")
        out[k] = ({"integerValue": str(v)} if kind is int else {"booleanValue": v} if kind is bool else {"stringValue": v})
    return out


def _value(v: dict):
    if "stringValue" in v: return v["stringValue"]
    if "integerValue" in v: return int(v["integerValue"])
    if "doubleValue" in v: return float(v["doubleValue"])
    if "booleanValue" in v: return v["booleanValue"]
    if "timestampValue" in v: return v["timestampValue"]
    if "mapValue" in v: return {k: _value(x) for k, x in v["mapValue"].get("fields", {}).items()}
    return None


def _from_doc(doc: dict, with_id: bool = True) -> dict:
    out = {k: _value(v) for k, v in doc.get("fields", {}).items()}
    if with_id:
        out = {"serial": doc["name"].rsplit("/", 1)[1], **out}
    return out
