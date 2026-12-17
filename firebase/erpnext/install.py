"""Creates / updates on an ERPNext site (no app needed; Custom DocType + scripts):
  - Single DocType "gtc-connector_tally_serial" (read only: filters + HTML field, never saved)
  - Server Script (API) "gtc_licences"  <- server_script_gtc_licences.py (read)
  - Server Script (API) "gtc_licence_save" <- server_script_gtc_licence_save.py (edit; the
    "erpnext" access token from the project .env LICENCE_API_TOKENS is filled in here)
  - Client Script "gtc-connector_tally_serial UI" <- client_script_gtc_tally_serial.js
Needs server scripts on: bench --site <site> set-config server_script_enabled true
Run from the bench folder:
  ./env/bin/python <this file> <site>
"""
import os
import sys

import frappe

HERE = os.path.dirname(os.path.abspath(__file__))
DOCTYPE = "gtc-connector_tally_serial"
FIELDS = [
    {"fieldname": "filters_section", "fieldtype": "Section Break", "label": "Filters"},
    {"fieldname": "search", "fieldtype": "Data", "label": "Search (Tally serial or customer)"},
    {"fieldname": "licence_type", "fieldtype": "Select", "label": "Type", "options": "All\nPaid\nFree trial", "default": "All"},
    {"fieldname": "column_break_filters", "fieldtype": "Column Break"},
    {"fieldname": "status", "fieldtype": "Select", "label": "Status", "options": "All\nActive\nEnding in 30 days\nExpired\nBlocked", "default": "All"},
    {"fieldname": "column_break_dates", "fieldtype": "Column Break"},
    {"fieldname": "end_from", "fieldtype": "Date", "label": "Plan end from"},
    {"fieldname": "end_to", "fieldtype": "Date", "label": "Plan end to"},
    {"fieldname": "licences_section", "fieldtype": "Section Break", "label": "Licences (Firebase)"},
    {"fieldname": "licences_html", "fieldtype": "HTML", "label": "Licences"},
]


def erpnext_token():
    env = os.path.join(HERE, "..", "..", ".env")
    for line in open(env, encoding="utf-8"):
        if line.startswith("LICENCE_API_TOKENS="):
            for item in line.split("=", 1)[1].strip().split(","):
                label, _, token = item.partition(":")
                if label.strip() == "erpnext" and token.strip():
                    return token.strip()
    raise SystemExit("No 'erpnext' token in .env: node firebase/scripts/api-token.mjs new erpnext (then deploy the rules)")


def read(name):
    with open(os.path.join(HERE, name), encoding="utf-8") as f:
        return f.read()


def upsert(doctype, name, values):
    doc = frappe.get_doc(doctype, name) if frappe.db.exists(doctype, name) else frappe.new_doc(doctype)
    doc.update(values)
    if doc.is_new() and doctype != "DocType":
        doc.name = name
    doc.flags.ignore_permissions = True
    doc.save()
    return doc


def main(site):
    frappe.init(site=site, sites_path=os.path.join(os.getcwd(), "sites") if os.path.isdir("sites") else ".")
    frappe.connect()
    try:
        frappe.set_user("Administrator")
        if not frappe.conf.get("server_script_enabled"):
            print("! server scripts are off: bench --site", site, "set-config server_script_enabled true")
        if frappe.db.exists("DocType", DOCTYPE):
            dt = frappe.get_doc("DocType", DOCTYPE)
            dt.set("fields", [])
            for f in FIELDS:
                dt.append("fields", f)
            dt.save()
            print("updated DocType", DOCTYPE)
        else:
            frappe.get_doc({
                "doctype": "DocType",
                "name": DOCTYPE,
                "module": "Custom",
                "custom": 1,
                "issingle": 1,
                "description": "Read only: licences of WhatsApp Tally Connector from Firebase. Never saved.",
                "fields": FIELDS,
                # write: the filter fields must be editable; the form itself is never saved
                "permissions": [{"role": "System Manager", "read": 1, "write": 1}],
            }).insert()
            print("created DocType", DOCTYPE)
        upsert("Server Script", "gtc_licences", {
            "script_type": "API",
            "api_method": "gtc_licences",
            "allow_guest": 0,
            "disabled": 0,
            "script": read("server_script_gtc_licences.py"),
        })
        print("saved Server Script gtc_licences")
        upsert("Server Script", "gtc_licence_save", {
            "script_type": "API",
            "api_method": "gtc_licence_save",
            "allow_guest": 0,
            "disabled": 0,
            "script": read("server_script_gtc_licence_save.py").replace("__GTC_TOKEN__", erpnext_token()),
        })
        print("saved Server Script gtc_licence_save (with the erpnext token)")
        upsert("Client Script", f"{DOCTYPE} UI", {
            "dt": DOCTYPE,
            "view": "Form",
            "enabled": 1,
            "script": read("client_script_gtc_tally_serial.js"),
        })
        print("saved Client Script", f"{DOCTYPE} UI")
        frappe.db.commit()
        frappe.clear_cache()
    finally:
        frappe.destroy()


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "import_manager.local")
