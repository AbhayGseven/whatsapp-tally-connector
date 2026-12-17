# Server Script (API) "gtc_licences" - read only.
# Called from the HTML field of the Single DocType "gtc-connector_tally_serial":
#   frappe.call({ method: "gtc_licences" })
# Reads the public licence data from Firebase (Firestore REST): paid serials, free trials
# and the trial length. Nothing is written - not in Firebase, not in ERPNext.

user = frappe.session.user
allowed = user == "Administrator" or frappe.db.exists(
    "Has Role", {"parenttype": "User", "parent": user, "role": "System Manager"}
)
if not allowed:
    frappe.throw("Not permitted: only a System Manager may read the licences.", frappe.PermissionError)

BASE = "https://firestore.googleapis.com/v1/projects/gseventallysync/databases/(default)/documents"


def value(x):
    if "stringValue" in x:
        return x["stringValue"]
    if "integerValue" in x:
        return int(x["integerValue"])
    if "booleanValue" in x:
        return x["booleanValue"]
    if "timestampValue" in x:
        return x["timestampValue"]
    return None


def read_all(collection):
    rows = []
    page = ""
    while True:
        url = BASE + "/" + collection + "?pageSize=300"
        if page:
            url = url + "&pageToken=" + page
        data = frappe.make_get_request(url) or {}
        for doc in data.get("documents", []):
            row = {"serial": doc["name"].split("/")[-1]}
            for key, x in (doc.get("fields") or {}).items():
                row[key] = value(x)
            rows.append(row)
        page = data.get("nextPageToken") or ""
        if not page:
            break
    return rows


def india_date(timestamp):
    # "2026-12-16T10:24:45.228Z" (UTC) -> the date in India (UTC + 5:30)
    day = frappe.utils.getdate(timestamp[:10])
    minutes = int(timestamp[11:13]) * 60 + int(timestamp[14:16])
    if minutes >= 18 * 60 + 30:
        day = frappe.utils.add_days(day, 1)
    return frappe.utils.getdate(day)


today = frappe.utils.getdate(frappe.utils.today())
settings = {}
try:
    doc = frappe.make_get_request(BASE + "/public/settings") or {}
    for key, x in (doc.get("fields") or {}).items():
        settings[key] = value(x)
except Exception:
    settings = {}
trial_days = int(settings.get("trial_days") or 7)

rows = []
paid = read_all("serials")
paid_serials = [p["serial"] for p in paid]

for p in paid:
    start = p.get("plan_start_date")
    end = p.get("plan_end_date")
    left = None
    if end:
        left = frappe.utils.date_diff(end, today) + 1  # valid through its end date
    if p.get("status") == "Blocked":
        state = "Blocked"
    elif not end:
        state = "No plan"
    elif left < 1:
        state = "Expired"
    elif start and frappe.utils.getdate(start) > today:
        state = "Not started"
    elif left <= 30:
        state = "Ending soon"
    else:
        state = "Active"
    given_trial = (p.get("plan") or "").lower().find("free trial") >= 0
    if given_trial and state in ("Active", "Ending soon"):
        state = "Trial running"
    rows.append({
        "serial": p["serial"],
        "type": "Paid",
        "state": state,
        "status": p.get("status") or "",
        "customer": p.get("customer_name") or "",
        "plan": p.get("plan") or "",
        "start": start,
        "end": end,
        "days_left": left,
        "max_pcs": p.get("max_pcs") or 1,
        "max_whatsapp": p.get("max_whatsapp_accounts") or 1,
        "daily_limit": p.get("daily_message_limit") or 0,
        "api": p.get("api_enabled") is not False,
        "notes": p.get("notes") or "",
        # a trial you gave from ERPNext (+ New trial): a registered serial with a trial plan
        "given_trial": given_trial,
    })

for t in read_all("trials"):
    started = t.get("started_at")
    start = india_date(started) if started else None
    own_days = t.get("trial_days")  # this trial's own length (extended), else the general one
    days = int(own_days) if own_days else trial_days
    end = frappe.utils.add_days(start, days - 1) if start else None
    left = frappe.utils.date_diff(end, today) + 1 if end else None
    if t["serial"] in paid_serials:
        state = "Converted"
    elif t.get("status") == "Blocked":
        state = "Blocked"
    elif left is None or left < 1:
        state = "Expired"
    else:
        state = "Trial running"
    rows.append({
        "serial": t["serial"],
        "type": "Trial",
        "state": state,
        "status": t.get("status") or "Active",
        "customer": "",
        "plan": str(days) + "-day free trial",
        "start": str(start) if start else None,
        "end": str(end) if end else None,
        "days_left": left,
        "max_pcs": 1,
        "pc_name": t.get("pc_name") or "",
        "app_version": t.get("app_version") or "",
        "started_at": started,
        "trial_days": days,
        "own_days": int(own_days) if own_days else None,
        "notes": t.get("notes") or "",
    })

# An API Server Script answers with frappe.flags (the page gets it as r.message.licences).
frappe.flags.licences = {
    "read_at": frappe.utils.now(),
    "today": str(today),
    "trial_days": trial_days,
    "trial_settings": {
        "days": trial_days,
        "daily_limit": int(settings.get("trial_daily_message_limit") or 0),
        "max_whatsapp": int(settings.get("trial_max_whatsapp_accounts") or 1),
        "api": settings.get("trial_api_enabled") is not False,
    },
    "rows": rows,
}
