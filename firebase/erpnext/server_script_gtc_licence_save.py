# Server Script (API) "gtc_licence_save" - changes a licence in Firebase from ERPNext.
# Called from the HTML field of "gtc-connector_tally_serial":
#   frappe.call({ method: "gtc_licence_save", args: { action, serial, data } })
# actions: serial_create, serial_update, serial_delete, serial_reset_pcs,
#          trial_status (data.status Active / Blocked),
#          trial_update (data: status, trial_days 1-90 or null = general length, notes), trial_delete
# Each change is ONE Firestore documents:commit with a key check holding the "erpnext"
# access token (Firebase checks it; firestore.rules also checks every value).
# TOKEN below is filled in by install.py from .env (LICENCE_API_TOKENS, label erpnext).

user = frappe.session.user
allowed = user == "Administrator" or frappe.db.exists(
    "Has Role", {"parenttype": "User", "parent": user, "role": "System Manager"}
)
if not allowed:
    frappe.throw("Not permitted: only a System Manager may change licences.", frappe.PermissionError)

TOKEN = "__GTC_TOKEN__"
PROJECT = "gseventallysync"
DB = "projects/" + PROJECT + "/databases/(default)/documents"
COMMIT = "https://firestore.googleapis.com/v1/" + DB + ":commit"
REQUIRED = ["status", "plan_start_date", "plan_end_date", "daily_message_limit"]
TEXT = ["status", "plan_start_date", "plan_end_date", "customer_name", "plan", "notes"]
NUMBERS = ["daily_message_limit", "max_pcs", "max_whatsapp_accounts"]
ALL = TEXT + NUMBERS + ["api_enabled"]

args = frappe.form_dict
action = args.get("action")
serial = "".join([c for c in str(args.get("serial") or "") if c.isdigit()])
data = args.get("data") or {}
if isinstance(data, str):
    data = json.loads(data or "{}")

if len(serial) < 6 or len(serial) > 20:
    frappe.throw("The Tally serial must be 6 to 20 digits.")


def key_check(kind):
    return {
        "update": {"name": DB + "/keychecks/" + kind + "_" + serial, "fields": {"token": {"stringValue": TOKEN}}},
        "updateTransforms": [{"fieldPath": "at", "setToServerValue": "REQUEST_TIME"}],
    }


def fields_of(values):
    out = {}
    for key in values:
        value = values[key]
        if value is None or value == "":
            continue
        if key in NUMBERS:
            out[key] = {"integerValue": str(int(value))}
        elif key == "api_enabled":
            out[key] = {"booleanValue": bool(int(value)) if not isinstance(value, bool) else value}
        else:
            out[key] = {"stringValue": str(value).strip()}
    return out


def clean(values, creating):
    values = {k: values.get(k) for k in ALL if k in values}
    if creating:
        missing = [k for k in REQUIRED if values.get(k) in (None, "")]
        if missing:
            frappe.throw("Required: " + ", ".join(missing))
    if values.get("status") not in (None, "", "Active", "Blocked"):
        frappe.throw("Status must be Active or Blocked.")
    for key in ["plan_start_date", "plan_end_date"]:
        if values.get(key):
            values[key] = str(frappe.utils.getdate(values[key]))
    if values.get("plan_start_date") and values.get("plan_end_date") and values["plan_end_date"] < values["plan_start_date"]:
        frappe.throw("The plan end date must be on or after the start date.")
    for key in NUMBERS:
        if values.get(key) not in (None, ""):
            values[key] = int(values[key])
            if values[key] < 0:
                frappe.throw(key + " must be 0 or more.")
    if values.get("max_pcs") not in (None, "") and (values["max_pcs"] < 1 or values["max_pcs"] > 50):
        frappe.throw("PCs allowed must be 1 to 50.")
    return values


def commit(writes, done):
    try:
        frappe.make_post_request(COMMIT, json={"writes": writes})
    except Exception as e:
        text = str(e)
        if "404" in text:
            frappe.throw("Not found in Firebase (it may have been deleted).")
        if "409" in text:
            frappe.throw("Tally serial " + serial + " exists already.")
        if "403" in text:
            frappe.throw("Firebase refused it: a value breaks the rules, or the ERPNext access token is wrong.")
        frappe.throw("Firebase did not answer: " + text[:200])
    frappe.flags.result = {"ok": True, "message": done}


doc = DB + "/serials/" + serial
if action == "serial_create":
    values = clean(data, True)
    commit([key_check("serials"), {"update": {"name": doc, "fields": fields_of(values)}, "currentDocument": {"exists": False}}],
           "Tally serial " + serial + " added.")
elif action == "serial_update":
    values = clean(data, False)
    keys = list(values.keys())
    if not keys:
        frappe.throw("Nothing to change.")
    for k in REQUIRED:
        if k in values and values[k] in (None, ""):
            frappe.throw(k + " cannot be empty.")
    commit([key_check("serials"), {"update": {"name": doc, "fields": fields_of(values)},
            "updateMask": {"fieldPaths": keys}, "currentDocument": {"exists": True}}],
           "Tally serial " + serial + " saved.")
elif action in ("serial_delete", "serial_reset_pcs"):
    # PC places 1..50 (deleting a place that is not there is fine)
    writes = [key_check("serials")] + [{"delete": doc + "/pcs/" + str(n)} for n in range(1, 51)]
    if action == "serial_delete":
        writes.append({"delete": doc, "currentDocument": {"exists": True}})
        commit(writes, "Tally serial " + serial + " deleted; its PCs stop within an hour.")
    else:
        commit(writes, "PCs of " + serial + " reset: they stop within an hour and can activate again.")
elif action == "trial_status":
    status = data.get("status")
    if status not in ("Active", "Blocked"):
        frappe.throw("Status must be Active or Blocked.")
    commit([key_check("trials"), {"update": {"name": DB + "/trials/" + serial, "fields": {"status": {"stringValue": status}}},
            "updateMask": {"fieldPaths": ["status"]}, "currentDocument": {"exists": True}}],
           "Trial of " + serial + (" blocked." if status == "Blocked" else " unblocked."))
elif action == "trial_update":
    fields = {}
    remove = []
    status = data.get("status")
    if status is not None:
        if status not in ("Active", "Blocked"):
            frappe.throw("Status must be Active or Blocked.")
        fields["status"] = {"stringValue": status}
    if "trial_days" in data:
        days = data.get("trial_days")
        if days in (None, "", 0):
            remove.append("trial_days")
        else:
            days = int(days)
            if days < 1 or days > 90:
                frappe.throw("Trial days must be 1 to 90.")
            fields["trial_days"] = {"integerValue": str(days)}
    if "notes" in data:
        notes = (data.get("notes") or "").strip()
        if len(notes) > 1000:
            frappe.throw("Notes: at most 1000 characters.")
        if notes:
            fields["notes"] = {"stringValue": notes}
        else:
            remove.append("notes")
    keys = list(fields.keys()) + remove
    if not keys:
        frappe.throw("Nothing to change.")
    # a key in the mask but not in fields is removed
    commit([key_check("trials"), {"update": {"name": DB + "/trials/" + serial, "fields": fields},
            "updateMask": {"fieldPaths": keys}, "currentDocument": {"exists": True}}],
           "Trial of " + serial + " saved.")
elif action == "trial_delete":
    commit([key_check("trials"), {"delete": DB + "/trials/" + serial, "currentDocument": {"exists": True}}],
           "Trial of " + serial + " deleted (this serial may start a new trial).")
else:
    frappe.throw("Unknown action.")
