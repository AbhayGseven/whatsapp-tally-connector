// Local SQLite storage using Node's built-in node:sqlite module (bundled with
// Electron 45). No native addon is required, so the Windows build can be
// produced on Ubuntu without recompiling anything.
//
// Scope (see project spec §7): device UUID, configuration references,
// session metadata, connection settings and the durable queues. Business
// message history is never stored here.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

// Each entry upgrades the schema by one version. Never edit an entry that has
// shipped; append a new one instead. PRAGMA user_version tracks progress.
const MIGRATIONS = [
  `CREATE TABLE settings (
     key        TEXT PRIMARY KEY,
     value      TEXT NOT NULL,
     updated_at INTEGER NOT NULL
   )`,
  // WhatsApp account metadata only. Signal keys / credentials live in the
  // per-account session directory managed by sessionManager.js.
  `CREATE TABLE whatsapp_accounts (
     id           TEXT PRIMARY KEY,
     label        TEXT NOT NULL,
     phone_number TEXT,
     jid          TEXT,
     auto_connect INTEGER NOT NULL DEFAULT 0,
     created_at   INTEGER NOT NULL,
     updated_at   INTEGER NOT NULL
   )`,
  // Durable queues (spec §7/§8). Rows are deleted once ERPNext acknowledges them;
  // this is a transit buffer, not a message history.
  `CREATE TABLE incoming_queue (
     id              INTEGER PRIMARY KEY AUTOINCREMENT,
     account_id      TEXT NOT NULL,
     message_id      TEXT NOT NULL,
     payload         TEXT NOT NULL,
     stage           TEXT NOT NULL DEFAULT 'push',   -- push | media
     media_file      TEXT,
     media_filename  TEXT,
     media_mimetype  TEXT,
     attempts        INTEGER NOT NULL DEFAULT 0,
     next_attempt_at INTEGER NOT NULL DEFAULT 0,
     last_error      TEXT,
     created_at      INTEGER NOT NULL,
     UNIQUE (account_id, message_id)
   );
   CREATE INDEX incoming_queue_due ON incoming_queue (stage, next_attempt_at);

   -- Every job this computer has received: guarantees a job (or idempotency key)
   -- is never sent twice, and that results survive a crash until reported.
   CREATE TABLE outgoing_jobs (
     job_id          TEXT PRIMARY KEY,
     idempotency_key TEXT,
     account_id      TEXT,
     command         TEXT,
     state           TEXT NOT NULL,                  -- sending | finished | reported
     result          TEXT,
     wa_message_id   TEXT,
     created_at      INTEGER NOT NULL,
     updated_at      INTEGER NOT NULL
   );
   CREATE INDEX outgoing_jobs_idempotency ON outgoing_jobs (idempotency_key);
   CREATE INDEX outgoing_jobs_wa_message ON outgoing_jobs (wa_message_id);

   CREATE TABLE receipt_queue (
     id         INTEGER PRIMARY KEY AUTOINCREMENT,
     account_id TEXT NOT NULL,
     message_id TEXT NOT NULL,
     status     TEXT NOT NULL,
     ts         INTEGER NOT NULL,
     UNIQUE (account_id, message_id, status)
   )`,
  // Latest known details per WhatsApp contact, waiting to be pushed to ERPNext
  // (stored there as "WhatsApp Contact"; ERPNext's Contact DocType is never touched).
  `CREATE TABLE contact_queue (
     account_id TEXT NOT NULL,
     jid        TEXT NOT NULL,
     payload    TEXT NOT NULL,
     updated_at INTEGER NOT NULL,
     PRIMARY KEY (account_id, jid)
   )`,
  // History messages upload after live ones (and slower); account purges after
  // logout are retried until ERPNext confirms them.
  `ALTER TABLE incoming_queue ADD COLUMN is_history INTEGER NOT NULL DEFAULT 0;
   CREATE TABLE pending_actions (
     id              INTEGER PRIMARY KEY AUTOINCREMENT,
     kind            TEXT NOT NULL,
     account_id      TEXT NOT NULL,
     payload         TEXT,
     attempts        INTEGER NOT NULL DEFAULT 0,
     next_attempt_at INTEGER NOT NULL DEFAULT 0,
     created_at      INTEGER NOT NULL
   )`,
  // 6: picking the next live / history batch without scanning a large history backlog.
  `CREATE INDEX incoming_queue_next ON incoming_queue (stage, is_history, id)`,
  // 7: WhatsApp media keys kept on this computer so a file can be downloaded later,
  //    when a user clicks Download in ERPNext (Media Download = On Request).
  `CREATE TABLE media_keys (
     account_id  TEXT NOT NULL,
     message_id  TEXT NOT NULL,
     message     TEXT NOT NULL,      -- the WhatsApp message (Baileys BufferJSON)
     created_at  INTEGER NOT NULL,
     PRIMARY KEY (account_id, message_id)
   )`,
  // 8: Tally. Companies the user connected (picked from those open in Tally);
  //    each WhatsApp number belongs to one company. Tally's GUID identifies a
  //    company even if it is renamed; older data without a GUID matches by name.
  `CREATE TABLE tally_companies (
     id             TEXT PRIMARY KEY,
     guid           TEXT UNIQUE,
     name           TEXT NOT NULL,
     company_number TEXT,
     books_from     TEXT,
     created_at     INTEGER NOT NULL,
     updated_at     INTEGER NOT NULL
   );
   ALTER TABLE whatsapp_accounts ADD COLUMN company_id TEXT;
   CREATE INDEX whatsapp_accounts_company ON whatsapp_accounts (company_id)`,
  // 9: (removed feature) kept as a no-op so the version numbers stay in order.
  `SELECT 1`,
  // 10: Removes the voucher-approval tables and settings from databases that
  //     already ran the old migration 9.
  `DROP TABLE IF EXISTS approval_log;
   DROP TABLE IF EXISTS approval_messages;
   DROP TABLE IF EXISTS approval_requests;
   DROP TABLE IF EXISTS approval_rules;
   DELETE FROM settings WHERE key LIKE 'approval.%'`,
  // 11: Feature 1 - Voucher Approval via WhatsApp (va_*). Status changes are made
  //     only by voucherApproval/stateMachine.js.
  `CREATE TABLE va_settings (
     company_id        TEXT PRIMARY KEY,
     enabled           INTEGER NOT NULL DEFAULT 0,
     sync_interval_min INTEGER NOT NULL DEFAULT 5,
     sender_session_id TEXT,                         -- whatsapp_accounts.id used to send
     reminder_hours    REAL NOT NULL DEFAULT 0,      -- 0 = no reminders
     message_template  TEXT,                         -- NULL = built-in caption
     dry_run           INTEGER NOT NULL DEFAULT 1,   -- 1 = only log the Alter XML, never change Tally
     updated_at        INTEGER NOT NULL
   );

   CREATE TABLE va_sync_state (
     company_id    TEXT PRIMARY KEY,
     last_alter_id INTEGER NOT NULL DEFAULT 0,
     last_sync_at  INTEGER,
     last_error    TEXT
   );

   CREATE TABLE va_rules (
     id             TEXT PRIMARY KEY,
     company_id     TEXT NOT NULL,
     voucher_type   TEXT NOT NULL,
     amount_limit   REAL NOT NULL CHECK (amount_limit > 0),
     checker_type   TEXT CHECK (checker_type IN ('number', 'group')),   -- NULL = no checker
     checker_value  TEXT,
     approver_type  TEXT NOT NULL CHECK (approver_type IN ('number', 'group')),
     approver_value TEXT NOT NULL,
     active         INTEGER NOT NULL DEFAULT 1,
     created_at     INTEGER NOT NULL,
     updated_at     INTEGER NOT NULL,
     CHECK ((checker_type IS NULL) = (checker_value IS NULL))
   );
   CREATE INDEX va_rules_company ON va_rules (company_id, voucher_type);

   CREATE TABLE va_approvals (
     id              INTEGER PRIMARY KEY AUTOINCREMENT,
     approval_code   TEXT NOT NULL UNIQUE,           -- APR-000123
     company_id      TEXT NOT NULL,
     tally_guid      TEXT NOT NULL,
     tally_master_id INTEGER,
     tally_alter_id  INTEGER NOT NULL,
     voucher_type    TEXT,
     voucher_no      TEXT,
     voucher_date    TEXT,
     party           TEXT,
     amount          REAL,
     rule_id         TEXT,
     status          TEXT NOT NULL,
     pdf_path        TEXT,
     created_at      INTEGER NOT NULL,
     updated_at      INTEGER NOT NULL,
     error           TEXT
   );
   CREATE INDEX va_approvals_company ON va_approvals (company_id, created_at);
   CREATE INDEX va_approvals_guid ON va_approvals (company_id, tally_guid);
   CREATE INDEX va_approvals_status ON va_approvals (status);

   CREATE TABLE va_log (
     id            INTEGER PRIMARY KEY AUTOINCREMENT,
     approval_id   INTEGER NOT NULL REFERENCES va_approvals (id) ON DELETE CASCADE,
     level         TEXT NOT NULL CHECK (level IN ('checker', 'approver', 'system')),
     action        TEXT NOT NULL,   -- SENT REMINDER YES NO POSTED POST_FAILED CANCELLED NO_RULE IGNORED_REPLY DRY_RUN
     actor_number  TEXT,
     chat_id       TEXT,
     wa_message_id TEXT,
     raw_text      TEXT,
     created_at    INTEGER NOT NULL
   );
   CREATE INDEX va_log_approval ON va_log (approval_id, id);
   CREATE INDEX va_log_message ON va_log (wa_message_id)`,
  // 12: Our own unique ID for every voucher (VCH-000001) instead of Tally's MASTERID.
  //     One row per Tally voucher; the ID stays the same when the voucher is edited.
  //     Tally's GUID is kept only to find the voucher in Tally again.
  `CREATE TABLE va_vouchers (
     id            INTEGER PRIMARY KEY AUTOINCREMENT,
     voucher_uid   TEXT NOT NULL UNIQUE,          -- VCH-000001
     company_id    TEXT NOT NULL,
     tally_guid    TEXT NOT NULL,
     first_seen_at INTEGER NOT NULL,
     UNIQUE (company_id, tally_guid)
   );
   ALTER TABLE va_approvals ADD COLUMN voucher_id INTEGER REFERENCES va_vouchers (id);
   ALTER TABLE va_approvals DROP COLUMN tally_master_id;
   CREATE INDEX va_approvals_voucher ON va_approvals (voucher_id)`,
  // 13: Contact names for Checker / Approver (e.g. "Ramesh", "Accounts Group").
  `ALTER TABLE va_rules ADD COLUMN checker_name TEXT;
   ALTER TABLE va_rules ADD COLUMN approver_name TEXT`,
  // 14: Each approval keeps the Checker/Approver it was routed to, so editing or
  //     deleting the rule later does not change who may answer it.
  `ALTER TABLE va_approvals ADD COLUMN checker_type TEXT;
   ALTER TABLE va_approvals ADD COLUMN checker_value TEXT;
   ALTER TABLE va_approvals ADD COLUMN checker_name TEXT;
   ALTER TABLE va_approvals ADD COLUMN approver_type TEXT;
   ALTER TABLE va_approvals ADD COLUMN approver_value TEXT;
   ALTER TABLE va_approvals ADD COLUMN approver_name TEXT`,
  // 15: PDF source. Only Tally's original invoice print is used now; the
  //     column stays (always 'tally') because migrations are never edited.
  `ALTER TABLE va_settings ADD COLUMN pdf_source TEXT NOT NULL DEFAULT 'tally'`,
  // 16: A failed post is retried automatically ONLY when Tally could not be
  //     reached (auto_retry = 1). When Tally answered but did not alter the
  //     voucher (e.g. it created a new one), retrying could create duplicates,
  //     so it is never retried - not even from the Retry button.
  `ALTER TABLE va_approvals ADD COLUMN auto_retry INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE va_approvals ADD COLUMN post_blocked INTEGER NOT NULL DEFAULT 0;
   UPDATE va_approvals SET post_blocked = 1 WHERE status = 'POST_FAILED' AND error LIKE '%created a new voucher%'`,
  // 17: Dry-run is removed: approved vouchers are always changed in Tally.
  //     If Tally ever creates a copy instead of changing the voucher, posting
  //     pauses for that company (at most one copy) until the user resumes it.
  `ALTER TABLE va_settings ADD COLUMN posting_paused INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE va_settings ADD COLUMN posting_paused_reason TEXT;
   UPDATE va_settings SET dry_run = 0;
   UPDATE va_settings SET posting_paused = 1,
     posting_paused_reason = 'Tally created a new voucher instead of changing the approved one. In TallyPrime set "Overwrite voucher when a voucher with the same GUID exists" to Yes, delete the extra voucher(s) in the Day Book, then click Resume posting.'
   WHERE company_id IN (SELECT company_id FROM va_approvals WHERE error LIKE '%created a new voucher%')`,
  // 18: Feature 2 - Outstanding Reminders (or_*). Settings per company; the
  //     latest outstanding per customer (from the last sync); customers not to
  //     remind; and the reminder log (REM-000001), which also decides when the
  //     next reminder to a customer is due.
  `CREATE TABLE or_settings (
     company_id          TEXT PRIMARY KEY,
     enabled             INTEGER NOT NULL DEFAULT 0,
     sync_interval_min   INTEGER NOT NULL DEFAULT 5,
     send_interval_hours REAL NOT NULL DEFAULT 24,
     min_amount          REAL NOT NULL DEFAULT 0,
     min_overdue_days    INTEGER NOT NULL DEFAULT 0,
     mode                TEXT NOT NULL DEFAULT 'billwise' CHECK (mode IN ('billwise', 'total')),
     sender_session_id   TEXT,
     message_template    TEXT,
     test_mode           INTEGER NOT NULL DEFAULT 1,
     test_number         TEXT,
     send_from_hour      INTEGER NOT NULL DEFAULT 9,
     send_to_hour        INTEGER NOT NULL DEFAULT 21,
     updated_at          INTEGER NOT NULL
   );

   CREATE TABLE or_sync_state (
     company_id   TEXT PRIMARY KEY,
     last_sync_at INTEGER,
     last_send_at INTEGER,
     last_error   TEXT,
     send_note    TEXT
   );

   CREATE TABLE or_parties (
     company_id       TEXT NOT NULL,
     ledger           TEXT NOT NULL,
     mobile_raw       TEXT,
     phone            TEXT,
     total            REAL NOT NULL,
     overdue_amount   REAL NOT NULL,
     max_overdue_days INTEGER,
     bills            TEXT NOT NULL,
     synced_at        INTEGER NOT NULL,
     PRIMARY KEY (company_id, ledger)
   );

   CREATE TABLE or_skip (
     company_id TEXT NOT NULL,
     ledger     TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     PRIMARY KEY (company_id, ledger)
   );

   CREATE TABLE or_reminders (
     id            INTEGER PRIMARY KEY AUTOINCREMENT,
     code          TEXT UNIQUE,
     company_id    TEXT NOT NULL,
     ledger        TEXT NOT NULL,
     phone         TEXT,
     sent_to       TEXT,
     test          INTEGER NOT NULL DEFAULT 0,
     mode          TEXT NOT NULL,
     amount        REAL NOT NULL,
     total         REAL NOT NULL,
     overdue_days  INTEGER,
     bills         TEXT NOT NULL,
     message       TEXT NOT NULL,
     status        TEXT NOT NULL CHECK (status IN ('SENT', 'FAILED')),
     error         TEXT,
     wa_message_id TEXT,
     trigger       TEXT NOT NULL CHECK (trigger IN ('auto', 'manual')),
     created_at    INTEGER NOT NULL
   );
   CREATE INDEX or_reminders_company ON or_reminders (company_id, created_at);
   CREATE INDEX or_reminders_ledger ON or_reminders (company_id, ledger, test, created_at)`,
  // 19: Voucher Approval - "Send approvals from" and message text per rule (empty = the
  //     company's default). Each approval and log line keeps the number it was sent from.
  `ALTER TABLE va_rules ADD COLUMN sender_session_id TEXT;
   ALTER TABLE va_rules ADD COLUMN message_template TEXT;
   ALTER TABLE va_approvals ADD COLUMN sender_session_id TEXT;
   ALTER TABLE va_approvals ADD COLUMN sender_number TEXT;
   ALTER TABLE va_log ADD COLUMN sender_number TEXT`,
  // 20: Voucher Approval - reminder per rule; the company-level sender / message text /
  //     reminder move into each rule (copied once, so existing rules keep working).
  `ALTER TABLE va_rules ADD COLUMN reminder_hours REAL NOT NULL DEFAULT 0;
   UPDATE va_rules SET sender_session_id = (SELECT s.sender_session_id FROM va_settings s WHERE s.company_id = va_rules.company_id)
     WHERE sender_session_id IS NULL;
   UPDATE va_rules SET message_template = (SELECT s.message_template FROM va_settings s WHERE s.company_id = va_rules.company_id)
     WHERE message_template IS NULL;
   UPDATE va_rules SET reminder_hours = COALESCE((SELECT s.reminder_hours FROM va_settings s WHERE s.company_id = va_rules.company_id), 0)`,
  // 21: Removed companies keep their ID, so adding the same company again brings back
  //     its Voucher Approval and Outstanding Reminders setup.
  `CREATE TABLE removed_companies (
     id         TEXT PRIMARY KEY,
     guid       TEXT,
     name       TEXT NOT NULL,
     removed_at INTEGER NOT NULL
   )`,
  // 22: Outstanding Reminders - bill-wise reminders also send each bill's PDF (Tally's
  //     own invoice print). On by default; can be turned off per company.
  `ALTER TABLE or_settings ADD COLUMN attach_pdf INTEGER NOT NULL DEFAULT 1`,
  // 23: Outstanding Reminders - each reminder log line keeps the WhatsApp number it was
  //     sent from.
  `ALTER TABLE or_reminders ADD COLUMN sender_session_id TEXT;
   ALTER TABLE or_reminders ADD COLUMN sender_number TEXT`,
  // 24: Action queue - every WhatsApp / Tally action of the features runs as a job here:
  //     saved first, run one at a time per lane within the per-minute limits, waiting
  //     while WhatsApp or Tally is not available, retried on failure. action_queue_log is
  //     each job's history (shown on the Action Queue page).
  `CREATE TABLE action_queue (
     id              INTEGER PRIMARY KEY AUTOINCREMENT,
     kind            TEXT NOT NULL,
     lane            TEXT NOT NULL,
     company_id      TEXT,
     feature         TEXT,
     title           TEXT NOT NULL,
     payload         TEXT NOT NULL,
     dedupe_key      TEXT,
     status          TEXT NOT NULL CHECK (status IN ('pending', 'running', 'done', 'failed', 'cancelled')),
     wait_reason     TEXT,
     attempts        INTEGER NOT NULL DEFAULT 0,
     next_attempt_at INTEGER NOT NULL DEFAULT 0,
     last_error      TEXT,
     result          TEXT,
     created_at      INTEGER NOT NULL,
     updated_at      INTEGER NOT NULL,
     finished_at     INTEGER
   );
   CREATE INDEX action_queue_due ON action_queue (status, lane, next_attempt_at, id);
   CREATE INDEX action_queue_dedupe ON action_queue (dedupe_key, status);
   CREATE INDEX action_queue_company ON action_queue (company_id, created_at);
   CREATE TABLE action_queue_log (
     id      INTEGER PRIMARY KEY AUTOINCREMENT,
     job_id  INTEGER NOT NULL REFERENCES action_queue (id) ON DELETE CASCADE,
     at      INTEGER NOT NULL,
     event   TEXT NOT NULL,
     detail  TEXT
   );
   CREATE INDEX action_queue_log_job ON action_queue_log (job_id, id)`,
  // 25: real errors are tried 3 times (was 10); connection problems are never Failed.
  //     Saved queue settings that still have the old default 10 move to 3.
  `UPDATE settings SET value = json_set(value, '$.maxAttempts', 3)
   WHERE key = 'queue.settings' AND json_valid(value) AND json_extract(value, '$.maxAttempts') = 10`,
  // 26: Voucher with AI - vouchers made from WhatsApp messages by AI.
  //     vai_settings: per company (on/off, default prompt, Optional/Regular, sales /
  //     purchase ledger). vai_senders: who may send (number or group), on which connected
  //     number it is received, voucher type, own prompt, chat history, confirm first.
  //     vai_messages: the chat (received and our replies). vai_entries: one voucher each.
  `CREATE TABLE vai_settings (
     company_id      TEXT PRIMARY KEY,
     enabled         INTEGER NOT NULL DEFAULT 0,
     default_prompt  TEXT,
     create_as       TEXT NOT NULL DEFAULT 'optional' CHECK (create_as IN ('optional', 'regular')),
     sales_ledger    TEXT,
     purchase_ledger TEXT,
     updated_at      INTEGER NOT NULL
   );
   CREATE TABLE vai_senders (
     id           INTEGER PRIMARY KEY AUTOINCREMENT,
     company_id   TEXT NOT NULL,
     kind         TEXT NOT NULL CHECK (kind IN ('number', 'group')),
     target       TEXT NOT NULL,
     name         TEXT,
     account_id   TEXT,
     enabled      INTEGER NOT NULL DEFAULT 1,
     voucher_type TEXT NOT NULL,
     voucher_base TEXT NOT NULL,
     prompt       TEXT,
     history      INTEGER NOT NULL DEFAULT 4,
     confirm      INTEGER NOT NULL DEFAULT 1,
     created_at   INTEGER NOT NULL,
     updated_at   INTEGER NOT NULL
   );
   CREATE UNIQUE INDEX vai_senders_target ON vai_senders (company_id, kind, target);
   CREATE TABLE vai_entries (
     id              INTEGER PRIMARY KEY AUTOINCREMENT,
     code            TEXT,
     company_id      TEXT NOT NULL,
     sender_id       INTEGER NOT NULL,
     account_id      TEXT,
     chat_id         TEXT NOT NULL,
     voucher_type    TEXT NOT NULL,
     voucher_base    TEXT NOT NULL,
     status          TEXT NOT NULL CHECK (status IN ('collecting', 'confirming', 'queued', 'created', 'failed', 'cancelled')),
     data            TEXT,
     question        TEXT,
     error           TEXT,
     total           REAL,
     tally_master_id INTEGER,
     voucher_number  TEXT,
     post_started_at INTEGER,
     created_at      INTEGER NOT NULL,
     updated_at      INTEGER NOT NULL
   );
   CREATE INDEX vai_entries_chat ON vai_entries (sender_id, chat_id, status);
   CREATE INDEX vai_entries_company ON vai_entries (company_id, created_at);
   CREATE TABLE vai_messages (
     id            INTEGER PRIMARY KEY AUTOINCREMENT,
     company_id    TEXT NOT NULL,
     sender_id     INTEGER NOT NULL,
     account_id    TEXT,
     chat_id       TEXT NOT NULL,
     wa_message_id TEXT,
     direction     TEXT NOT NULL CHECK (direction IN ('in', 'out')),
     sender_number TEXT,
     sender_name   TEXT,
     text          TEXT NOT NULL,
     status        TEXT NOT NULL CHECK (status IN ('new', 'used', 'skipped')),
     entry_id      INTEGER,
     created_at    INTEGER NOT NULL
   );
   CREATE UNIQUE INDEX vai_messages_wa ON vai_messages (account_id, wa_message_id) WHERE wa_message_id IS NOT NULL;
   CREATE INDEX vai_messages_chat ON vai_messages (sender_id, chat_id, id);
   CREATE TABLE vai_log (
     id       INTEGER PRIMARY KEY AUTOINCREMENT,
     entry_id INTEGER NOT NULL,
     at       INTEGER NOT NULL,
     action   TEXT NOT NULL,
     detail   TEXT
   );
   CREATE INDEX vai_log_entry ON vai_log (entry_id, id)`,
  // 27: Voucher with AI - "Create as" (Optional / Regular) and the prompt are set per
  //     sender. The company values saved so far move to its senders.
  `ALTER TABLE vai_senders ADD COLUMN create_as TEXT NOT NULL DEFAULT 'optional';
   UPDATE vai_senders SET create_as = COALESCE((SELECT create_as FROM vai_settings s WHERE s.company_id = vai_senders.company_id), 'optional');
   UPDATE vai_senders SET prompt = (SELECT default_prompt FROM vai_settings s WHERE s.company_id = vai_senders.company_id)
   WHERE prompt IS NULL`,
  // 28: Voucher Approval - each rule has a Min amount as well (amount_limit is the Max).
  //     Existing rules get the minimum they covered so far (the next lower limit of the
  //     same voucher type + 0.01, else 0), so they keep matching exactly the same vouchers.
  `ALTER TABLE va_rules ADD COLUMN min_amount REAL NOT NULL DEFAULT 0;
   UPDATE va_rules SET min_amount = COALESCE((
     SELECT ROUND(MAX(r2.amount_limit) + 0.01, 2) FROM va_rules r2
     WHERE r2.company_id = va_rules.company_id AND r2.active = 1
       AND LOWER(TRIM(r2.voucher_type)) = LOWER(TRIM(va_rules.voucher_type))
       AND r2.amount_limit < va_rules.amount_limit), 0)`,
  // 29: Voucher Approval - the scan runs per voucher type of the active rules (one Tally
  //     request per type, one after the other), each type with its own last AlterID.
  //     The types of today's rules continue from the company's last AlterID.
  `CREATE TABLE va_type_sync (
     company_id    TEXT NOT NULL,
     type_key      TEXT NOT NULL,          -- LOWER(TRIM(voucher type))
     voucher_type  TEXT NOT NULL,
     last_alter_id INTEGER NOT NULL DEFAULT 0,
     last_sync_at  INTEGER,
     last_found    INTEGER NOT NULL DEFAULT 0,
     last_error    TEXT,
     PRIMARY KEY (company_id, type_key)
   );
   INSERT OR IGNORE INTO va_type_sync (company_id, type_key, voucher_type, last_alter_id, last_sync_at)
     SELECT r.company_id, LOWER(TRIM(r.voucher_type)), MIN(TRIM(r.voucher_type)), COALESCE(s.last_alter_id, 0), s.last_sync_at
     FROM va_rules r LEFT JOIN va_sync_state s ON s.company_id = r.company_id
     WHERE r.active = 1
     GROUP BY r.company_id, LOWER(TRIM(r.voucher_type))`,
  // 30: Outstanding Reminders - an upper limit of the overdue amount too (0 = no limit),
  //     so a reminder goes only when the overdue amount is between min and max.
  `ALTER TABLE or_settings ADD COLUMN max_amount REAL NOT NULL DEFAULT 0`,
  // 31: Voucher Approval - saved contacts (name + WhatsApp number) per company, only to
  //     suggest a Checker / Approver while typing a name in a rule. Filled from the rules.
  `CREATE TABLE va_contacts (
     company_id TEXT NOT NULL,
     phone      TEXT NOT NULL,
     name       TEXT NOT NULL,
     updated_at INTEGER NOT NULL,
     PRIMARY KEY (company_id, phone)
   );
   INSERT OR IGNORE INTO va_contacts (company_id, phone, name, updated_at)
     SELECT company_id, checker_value, TRIM(checker_name), updated_at FROM va_rules
     WHERE checker_type = 'number' AND checker_value IS NOT NULL AND TRIM(COALESCE(checker_name, '')) <> '';
   INSERT OR IGNORE INTO va_contacts (company_id, phone, name, updated_at)
     SELECT company_id, approver_value, TRIM(approver_name), updated_at FROM va_rules
     WHERE approver_type = 'number' AND TRIM(COALESCE(approver_name, '')) <> ''`,
  // 32: Voucher with AI - a photo sent by the sender (order list / bill) is saved and read
  //     by the AI too: the file of the (made smaller) photo, null = text only.
  `ALTER TABLE vai_messages ADD COLUMN media_path TEXT`,
  // 33: Voucher with AI - in a group every member has an own voucher: who wrote it
  //     (number, or WhatsApp privacy ID). '' = a private chat.
  `ALTER TABLE vai_messages ADD COLUMN member TEXT NOT NULL DEFAULT '';
   ALTER TABLE vai_entries ADD COLUMN member TEXT NOT NULL DEFAULT '';`,
  // 34: Master with AI - NEW Tally masters (party ledger, other ledger, stock item) from
  //     WhatsApp messages, read by AI. Own tables, like Voucher with AI:
  //     mai_settings (on/off per company), mai_senders (number or group, on/off, which
  //     master types, prompt, chat history, confirm first), mai_entries (one master each),
  //     mai_messages (the chat), mai_log.
  `CREATE TABLE mai_settings (
     company_id TEXT PRIMARY KEY,
     enabled    INTEGER NOT NULL DEFAULT 0,
     updated_at INTEGER NOT NULL
   );
   CREATE TABLE mai_senders (
     id         INTEGER PRIMARY KEY AUTOINCREMENT,
     company_id TEXT NOT NULL,
     kind       TEXT NOT NULL CHECK (kind IN ('number', 'group')),
     target     TEXT NOT NULL,
     name       TEXT,
     account_id TEXT,
     enabled    INTEGER NOT NULL DEFAULT 1,
     types      TEXT NOT NULL,
     prompt     TEXT,
     history    INTEGER NOT NULL DEFAULT 4,
     confirm    INTEGER NOT NULL DEFAULT 1,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   );
   CREATE UNIQUE INDEX mai_senders_target ON mai_senders (company_id, kind, target);
   CREATE TABLE mai_entries (
     id              INTEGER PRIMARY KEY AUTOINCREMENT,
     code            TEXT,
     company_id      TEXT NOT NULL,
     sender_id       INTEGER NOT NULL,
     account_id      TEXT,
     chat_id         TEXT NOT NULL,
     member          TEXT NOT NULL DEFAULT '',
     master_type     TEXT,
     name            TEXT,
     status          TEXT NOT NULL CHECK (status IN ('collecting', 'confirming', 'queued', 'created', 'exists', 'failed', 'cancelled')),
     data            TEXT,
     question        TEXT,
     error           TEXT,
     post_started_at INTEGER,
     created_at      INTEGER NOT NULL,
     updated_at      INTEGER NOT NULL
   );
   CREATE INDEX mai_entries_chat ON mai_entries (sender_id, chat_id, member, status);
   CREATE INDEX mai_entries_company ON mai_entries (company_id, created_at);
   CREATE TABLE mai_messages (
     id            INTEGER PRIMARY KEY AUTOINCREMENT,
     company_id    TEXT NOT NULL,
     sender_id     INTEGER NOT NULL,
     account_id    TEXT,
     chat_id       TEXT NOT NULL,
     member        TEXT NOT NULL DEFAULT '',
     wa_message_id TEXT,
     direction     TEXT NOT NULL CHECK (direction IN ('in', 'out')),
     sender_number TEXT,
     sender_name   TEXT,
     text          TEXT NOT NULL,
     status        TEXT NOT NULL CHECK (status IN ('new', 'used', 'skipped')),
     entry_id      INTEGER,
     created_at    INTEGER NOT NULL
   );
   CREATE UNIQUE INDEX mai_messages_wa ON mai_messages (account_id, wa_message_id) WHERE wa_message_id IS NOT NULL;
   CREATE INDEX mai_messages_chat ON mai_messages (sender_id, chat_id, member, id);
   CREATE TABLE mai_log (
     id       INTEGER PRIMARY KEY AUTOINCREMENT,
     entry_id INTEGER NOT NULL,
     at       INTEGER NOT NULL,
     action   TEXT NOT NULL,
     detail   TEXT
   );
   CREATE INDEX mai_log_entry ON mai_log (entry_id, id)`,
  // 35: Customer Requests - a customer asks on WhatsApp for its ledger statement, a bill
  //     (sales invoice) or a sales order; the app reads it from Tally and sends the PDF.
  //     Only numbers / groups written in the customer's Tally ledger (synced into
  //     cr_contacts) are answered. cr_settings (per company), cr_requests (one per message).
  `CREATE TABLE cr_settings (
     company_id      TEXT PRIMARY KEY,
     enabled         INTEGER NOT NULL DEFAULT 0,
     groups_enabled  INTEGER NOT NULL DEFAULT 0,
     allow_ledger    INTEGER NOT NULL DEFAULT 1,
     allow_invoice   INTEGER NOT NULL DEFAULT 1,
     allow_order     INTEGER NOT NULL DEFAULT 1,
     last_sync_at    INTEGER,
     last_sync_error TEXT,
     updated_at      INTEGER NOT NULL
   );
   CREATE TABLE cr_contacts (
     id         INTEGER PRIMARY KEY AUTOINCREMENT,
     company_id TEXT NOT NULL,
     ledger     TEXT NOT NULL,
     kind       TEXT NOT NULL CHECK (kind IN ('number', 'group')),
     target     TEXT NOT NULL,
     synced_at  INTEGER NOT NULL
   );
   CREATE INDEX cr_contacts_target ON cr_contacts (company_id, kind, target);
   CREATE TABLE cr_requests (
     id            INTEGER PRIMARY KEY AUTOINCREMENT,
     code          TEXT,
     company_id    TEXT NOT NULL,
     account_id    TEXT,
     chat_id       TEXT NOT NULL,
     is_group      INTEGER NOT NULL DEFAULT 0,
     wa_message_id TEXT,
     sender_number TEXT,
     sender_name   TEXT,
     ledger        TEXT,
     kind          TEXT NOT NULL,
     detail        TEXT,
     text          TEXT NOT NULL,
     status        TEXT NOT NULL CHECK (status IN ('queued', 'sent', 'denied', 'failed')),
     result        TEXT,
     created_at    INTEGER NOT NULL,
     updated_at    INTEGER NOT NULL
   );
   CREATE UNIQUE INDEX cr_requests_wa ON cr_requests (account_id, wa_message_id) WHERE wa_message_id IS NOT NULL;
   CREATE INDEX cr_requests_company ON cr_requests (company_id, id);
   CREATE INDEX cr_requests_chat ON cr_requests (company_id, chat_id, created_at)`,
  // 36: Customer Requests - a WhatsApp group linked to a ledger on the app's screen (no
  //     group ID has to be typed in Tally), and every party ledger's name (synced, to choose
  //     from when linking).
  `CREATE TABLE cr_group_links (
     id         INTEGER PRIMARY KEY AUTOINCREMENT,
     company_id TEXT NOT NULL,
     group_id   TEXT NOT NULL,
     group_name TEXT,
     ledger     TEXT NOT NULL,
     created_at INTEGER NOT NULL
   );
   CREATE UNIQUE INDEX cr_group_links_group ON cr_group_links (company_id, group_id);
   CREATE TABLE cr_parties (
     company_id TEXT NOT NULL,
     ledger     TEXT NOT NULL,
     PRIMARY KEY (company_id, ledger)
   )`,
  // 37: Customer Requests - how often the numbers are synced from Tally automatically
  //     (hours; 0 = off, only "Sync now"). Default 6.
  `ALTER TABLE cr_settings ADD COLUMN sync_hours INTEGER NOT NULL DEFAULT 6`,
  // 38: Customer Requests - who in a linked group may ask: 'ledger' = only members whose
  //     number is written in that ledger (default, also for links made before), 'all' = any
  //     member of the group.
  `ALTER TABLE cr_group_links ADD COLUMN members TEXT NOT NULL DEFAULT 'ledger' CHECK (members IN ('ledger', 'all'))`,
  // 39: Customer Requests - the customer's message is read by AI (the company's OpenAI key
  //     and model from Settings); the rules still decide what is sent. Default on.
  `ALTER TABLE cr_settings ADD COLUMN use_ai INTEGER NOT NULL DEFAULT 1`,
  // 40: Customer Requests with AI - the customer gets a menu (1 Ledger statement, 2 Sales
  //     invoice); each option has a default period in months (12), the customer may ask for
  //     up to max_months. cr_prompts: when the menu / "only these options" was last sent to a
  //     chat (sent at most once in 30 minutes).
  `ALTER TABLE cr_settings ADD COLUMN ledger_months INTEGER NOT NULL DEFAULT 12;
   ALTER TABLE cr_settings ADD COLUMN invoice_months INTEGER NOT NULL DEFAULT 12;
   ALTER TABLE cr_settings ADD COLUMN max_months INTEGER NOT NULL DEFAULT 36;
   CREATE TABLE cr_prompts (
     company_id TEXT NOT NULL,
     chat_id TEXT NOT NULL,
     kind TEXT NOT NULL,
     sent_at INTEGER NOT NULL,
     PRIMARY KEY (company_id, chat_id, kind)
   )`,
  // 41: Reports with AI - owners / salespeople (numbers listed in the app) ask on WhatsApp
  //     for a preset report: 1 Profit & Loss, 2 Balance Sheet, 3 Stock level, 4 Bill by number.
  //     rai_users.reports: which of them each person may get (comma list: pl,bs,stock,bill).
  `CREATE TABLE rai_settings (
     company_id TEXT PRIMARY KEY,
     enabled    INTEGER NOT NULL DEFAULT 0,
     use_ai     INTEGER NOT NULL DEFAULT 1,
     pl_months  INTEGER NOT NULL DEFAULT 12,
     updated_at INTEGER NOT NULL
   );
   CREATE TABLE rai_users (
     id         INTEGER PRIMARY KEY AUTOINCREMENT,
     company_id TEXT NOT NULL,
     name       TEXT NOT NULL,
     number     TEXT NOT NULL,
     role       TEXT NOT NULL CHECK (role IN ('owner', 'sales')),
     reports    TEXT NOT NULL,
     show_value INTEGER NOT NULL DEFAULT 0,
     enabled    INTEGER NOT NULL DEFAULT 1,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   );
   CREATE UNIQUE INDEX rai_users_number ON rai_users (company_id, number);
   CREATE TABLE rai_requests (
     id            INTEGER PRIMARY KEY AUTOINCREMENT,
     code          TEXT,
     company_id    TEXT NOT NULL,
     account_id    TEXT,
     chat_id       TEXT NOT NULL,
     wa_message_id TEXT,
     sender_number TEXT,
     user_name     TEXT,
     kind          TEXT NOT NULL,
     detail        TEXT,
     text          TEXT NOT NULL,
     status        TEXT NOT NULL CHECK (status IN ('queued', 'sent', 'denied', 'failed')),
     result        TEXT,
     created_at    INTEGER NOT NULL,
     updated_at    INTEGER NOT NULL
   );
   CREATE UNIQUE INDEX rai_requests_wa ON rai_requests (account_id, wa_message_id) WHERE wa_message_id IS NOT NULL;
   CREATE INDEX rai_requests_company ON rai_requests (company_id, id);
   CREATE INDEX rai_requests_sender ON rai_requests (company_id, sender_number, created_at)`,
  // 42: Reports with AI - option 4 also lists the sales bills of a period (bill-wise); its
  //     default period in months (12).
  `ALTER TABLE rai_settings ADD COLUMN bill_months INTEGER NOT NULL DEFAULT 12`,
  // 43: Reports with AI - option 3 shows the stock of a period (opening / inward / outward /
  //     closing, like Tally's Stock Summary); its default period in months (12).
  `ALTER TABLE rai_settings ADD COLUMN stock_months INTEGER NOT NULL DEFAULT 12`,
  // 44: AI Assistant - the listed people chat on WhatsApp with an AI (Claude or ChatGPT, the
  //     assistant's own key) that reads Tally, sends WhatsApp messages and creates / edits
  //     vouchers (after the person's OK). Its own tables only: nothing of the other features.
  `CREATE TABLE as_settings (
     company_id   TEXT PRIMARY KEY,
     enabled      INTEGER NOT NULL DEFAULT 0,
     provider     TEXT NOT NULL DEFAULT 'claude' CHECK (provider IN ('claude', 'openai')),
     claude_model TEXT,
     openai_model TEXT,
     instructions TEXT NOT NULL DEFAULT '',
     create_as    TEXT NOT NULL DEFAULT 'optional' CHECK (create_as IN ('optional', 'regular')),
     allow_edit   INTEGER NOT NULL DEFAULT 0,
     daily_limit  INTEGER NOT NULL DEFAULT 200,
     ledger_months INTEGER NOT NULL DEFAULT 12,
     memory_hours INTEGER NOT NULL DEFAULT 24,
     updated_at   INTEGER NOT NULL
   );
   CREATE TABLE as_people (
     id         INTEGER PRIMARY KEY AUTOINCREMENT,
     company_id TEXT NOT NULL,
     name       TEXT NOT NULL,
     number     TEXT NOT NULL,
     role       TEXT NOT NULL CHECK (role IN ('owner', 'staff')),
     tools      TEXT NOT NULL,
     enabled    INTEGER NOT NULL DEFAULT 1,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   );
   CREATE UNIQUE INDEX as_people_number ON as_people (company_id, number);
   CREATE TABLE as_messages (
     id            INTEGER PRIMARY KEY AUTOINCREMENT,
     company_id    TEXT NOT NULL,
     number        TEXT NOT NULL,
     direction     TEXT NOT NULL CHECK (direction IN ('in', 'out')),
     text          TEXT NOT NULL,
     wa_message_id TEXT,
     created_at    INTEGER NOT NULL
   );
   CREATE INDEX as_messages_chat ON as_messages (company_id, number, id);
   CREATE UNIQUE INDEX as_messages_wa ON as_messages (company_id, wa_message_id) WHERE wa_message_id IS NOT NULL;
   CREATE TABLE as_pending (
     id         INTEGER PRIMARY KEY AUTOINCREMENT,
     company_id TEXT NOT NULL,
     number     TEXT NOT NULL,
     kind       TEXT NOT NULL CHECK (kind IN ('send', 'create', 'edit')),
     payload    TEXT NOT NULL,
     summary    TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     expires_at INTEGER NOT NULL
   );
   CREATE UNIQUE INDEX as_pending_chat ON as_pending (company_id, number);
   CREATE TABLE as_log (
     id         INTEGER PRIMARY KEY AUTOINCREMENT,
     company_id TEXT NOT NULL,
     number     TEXT,
     kind       TEXT NOT NULL,
     title      TEXT NOT NULL,
     detail     TEXT,
     created_at INTEGER NOT NULL
   );
   CREATE INDEX as_log_company ON as_log (company_id, id);
   CREATE TABLE as_usage (
     company_id    TEXT NOT NULL,
     day           TEXT NOT NULL,
     messages      INTEGER NOT NULL DEFAULT 0,
     ai_calls      INTEGER NOT NULL DEFAULT 0,
     input_tokens  INTEGER NOT NULL DEFAULT 0,
     output_tokens INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (company_id, day)
   );
   CREATE TABLE as_vouchers (
     id           INTEGER PRIMARY KEY AUTOINCREMENT,
     company_id   TEXT NOT NULL,
     number       TEXT NOT NULL,
     code         TEXT NOT NULL,
     guid         TEXT,
     master_id    INTEGER,
     voucher_no   TEXT,
     voucher_type TEXT NOT NULL,
     date         TEXT NOT NULL,
     data         TEXT NOT NULL,
     created_at   INTEGER NOT NULL,
     updated_at   INTEGER NOT NULL
   );
   CREATE INDEX as_vouchers_company ON as_vouchers (company_id, id)`,

  // 45: AI Assistant - masters it created in Tally (after the person's OK), for its screen.
  `CREATE TABLE as_masters (
     id          INTEGER PRIMARY KEY AUTOINCREMENT,
     company_id  TEXT NOT NULL,
     number      TEXT NOT NULL,
     type        TEXT NOT NULL,
     name        TEXT NOT NULL,
     group_name  TEXT,
     data        TEXT NOT NULL,
     created_at  INTEGER NOT NULL
   );
   CREATE INDEX as_masters_company ON as_masters (company_id, id)`,

  // 46: AI Assistant - an action waiting for OK may also be 'master' (create a master).
  //     as_pending is made again (SQLite cannot change a CHECK), keeping its rows AND its id
  //     counter: the ids make the AIA- codes of the vouchers, which must never repeat.
  `CREATE TABLE as_pending_new (
     id         INTEGER PRIMARY KEY AUTOINCREMENT,
     company_id TEXT NOT NULL,
     number     TEXT NOT NULL,
     kind       TEXT NOT NULL CHECK (kind IN ('send', 'create', 'edit', 'master')),
     payload    TEXT NOT NULL,
     summary    TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     expires_at INTEGER NOT NULL
   );
   INSERT INTO as_pending_new (id, company_id, number, kind, payload, summary, created_at, expires_at)
     SELECT id, company_id, number, kind, payload, summary, created_at, expires_at FROM as_pending;
   INSERT INTO sqlite_sequence (name, seq)
     SELECT 'as_pending_new', seq FROM sqlite_sequence WHERE name = 'as_pending'
       AND NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'as_pending_new');
   UPDATE sqlite_sequence SET seq = MAX(seq, IFNULL((SELECT seq FROM sqlite_sequence WHERE name = 'as_pending'), 0)) WHERE name = 'as_pending_new';
   DROP TABLE as_pending;
   ALTER TABLE as_pending_new RENAME TO as_pending;
   CREATE UNIQUE INDEX as_pending_chat ON as_pending (company_id, number)`,
  // 47: Reports with AI - option 5 "Customer ledger" (a party's ledger statement by name);
  //     its default period in months (12).
  `ALTER TABLE rai_settings ADD COLUMN ledger_months INTEGER NOT NULL DEFAULT 12`,
  // 48: AI Assistant - a message that came with a photo (a bill to make a voucher from):
  //     the saved (smaller) photo file, shown to the AI again while the chat is about it.
  `ALTER TABLE as_messages ADD COLUMN media_path TEXT`,
  // 49: WhatsApp API served by this app (electron/services/api). The license server only
  //     licenses it; keys, jobs and webhooks live here. Keys are stored as SHA-256 only;
  //     webhook secrets encrypted by Windows (DPAPI). IF NOT EXISTS: PCs that ran the
  //     whatsapp-api branch before the AI Assistant merge have them already (as their v44).
  `CREATE TABLE IF NOT EXISTS api_keys (
     id           TEXT PRIMARY KEY,
     label        TEXT NOT NULL,
     key_hash     TEXT NOT NULL UNIQUE,
     prefix       TEXT NOT NULL,
     account      TEXT,
     enabled      INTEGER NOT NULL DEFAULT 1,
     created_at   INTEGER NOT NULL,
     last_used_at INTEGER
   );
   CREATE TABLE IF NOT EXISTS api_jobs (
     id              TEXT PRIMARY KEY,
     key_id          TEXT,
     type            TEXT NOT NULL,
     account_id      TEXT,
     from_number     TEXT,
     target          TEXT,
     payload         TEXT,
     status          TEXT NOT NULL,                  -- queued | sent | failed
     queue_job_id    INTEGER,
     idempotency_key TEXT,
     result          TEXT,
     error_code      TEXT,
     error_message   TEXT,
     wa_message_id   TEXT,
     delivery_status TEXT,                           -- delivered | read | played
     delivered_at    INTEGER,
     read_at         INTEGER,
     media_file      TEXT,
     created_at      INTEGER NOT NULL,
     finished_at     INTEGER
   );
   CREATE INDEX IF NOT EXISTS api_jobs_created ON api_jobs (created_at);
   CREATE INDEX IF NOT EXISTS api_jobs_idempotency ON api_jobs (idempotency_key, created_at);
   CREATE INDEX IF NOT EXISTS api_jobs_wa_message ON api_jobs (wa_message_id);
   CREATE INDEX IF NOT EXISTS api_jobs_status ON api_jobs (status);
   CREATE TABLE IF NOT EXISTS api_webhooks (
     id                   TEXT PRIMARY KEY,
     url                  TEXT NOT NULL,
     events               TEXT NOT NULL,             -- JSON list; [] = all
     secret               TEXT NOT NULL,             -- encrypted
     enabled              INTEGER NOT NULL DEFAULT 1,
     created_at           INTEGER NOT NULL,
     last_delivery_at     INTEGER,
     last_status          TEXT,
     consecutive_failures INTEGER NOT NULL DEFAULT 0
   );
   CREATE TABLE IF NOT EXISTS api_deliveries (
     id              TEXT PRIMARY KEY,
     webhook_id      TEXT NOT NULL,
     event           TEXT NOT NULL,
     payload         TEXT NOT NULL,
     status          TEXT NOT NULL,                  -- pending | delivered | failed
     attempts        INTEGER NOT NULL DEFAULT 0,
     next_attempt_at INTEGER NOT NULL,
     response_code   INTEGER,
     last_error      TEXT,
     created_at      INTEGER NOT NULL,
     delivered_at    INTEGER
   );
   CREATE INDEX IF NOT EXISTS api_deliveries_due ON api_deliveries (status, next_attempt_at);
   CREATE INDEX IF NOT EXISTS api_deliveries_created ON api_deliveries (created_at)`,
  // 50: Voucher Approval - the date range of the vouchers asked from Tally (YYYYMMDD,
  //     null = no limit). A smaller range keeps Tally's work small on a large company.
  `ALTER TABLE va_settings ADD COLUMN date_from TEXT;
   ALTER TABLE va_settings ADD COLUMN date_to TEXT;`,
  // 51: Voucher Approval - a date range per voucher type (YYYYMMDD, null = the company's range).
  `ALTER TABLE va_type_sync ADD COLUMN date_from TEXT;
   ALTER TABLE va_type_sync ADD COLUMN date_to TEXT;`,
  // 52: Action queue order - priority (1 instant: someone waits in the chat, 2 normal:
  //     WhatsApp API and other sends, 3 bulk: reminders), fair turns between API keys
  //     (fair_key / fair_rank), the WhatsApp number a job uses (resource), when it really
  //     ran (started_at: the speed limit survives a restart) and whether a bulk job was
  //     moved up after waiting long (aged). Adds only what is missing (safe to run twice):
  //     the whatsapp-api branch had it as v50 before master's Voucher Approval 50 / 51.
  migrateQueueOrder,
  // 53: Outstanding Reminders - reminders only for chosen Tally groups (under Sundry Debtors):
  //     the chosen groups (JSON list, null = all groups), each customer's group, and the
  //     company's debtor groups from the last sync (JSON [{ name, parent }]).
  //     Adds only what is missing (safe to run twice).
  (database) => {
    const has = (table, column) => Boolean(database.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(column));
    if (!has('or_settings', 'ledger_groups')) database.exec('ALTER TABLE or_settings ADD COLUMN ledger_groups TEXT');
    if (!has('or_parties', 'ledger_group')) database.exec('ALTER TABLE or_parties ADD COLUMN ledger_group TEXT');
    if (!has('or_sync_state', 'debtor_groups')) database.exec('ALTER TABLE or_sync_state ADD COLUMN debtor_groups TEXT');
  },
  // 54: (unused) vai_settings.godown - from a Voucher with AI change that was taken back. Kept
  //     only so a database already at v54 still opens; nothing reads or writes this column.
  (database) => {
    const has = Boolean(database.prepare("SELECT 1 FROM pragma_table_info('vai_settings') WHERE name = 'godown'").get());
    if (!has) database.exec('ALTER TABLE vai_settings ADD COLUMN godown TEXT');
  },
];

const INSTANT_KINDS = ['as.reply', 'va.send', 'va.reply', 'va.text', 'vai.reply', 'mai.reply', 'cr.reply', 'rai.reply'];

function migrateQueueOrder(database) {
  const columns = new Set(database.prepare("SELECT name FROM pragma_table_info('action_queue')").all().map((r) => r.name));
  // Run again (a database that had this migration under another number): keep the order
  // the jobs already have - a bulk job moved up, the API keys' turns.
  const fresh = !columns.has('priority');
  const add = (name, type) => {
    if (!columns.has(name)) database.exec(`ALTER TABLE action_queue ADD COLUMN ${name} ${type}`);
  };
  add('priority', 'INTEGER NOT NULL DEFAULT 2');
  add('fair_key', 'TEXT');
  add('fair_rank', 'INTEGER NOT NULL DEFAULT 0');
  add('resource', 'TEXT');
  add('started_at', 'INTEGER');
  add('aged', 'INTEGER NOT NULL DEFAULT 0');
  database.exec(`
    CREATE INDEX IF NOT EXISTS action_queue_order ON action_queue (status, lane, priority, fair_rank, id);
    CREATE INDEX IF NOT EXISTS action_queue_resource ON action_queue (resource, status, feature, fair_key);
    CREATE INDEX IF NOT EXISTS action_queue_started ON action_queue (lane, started_at);
    CREATE INDEX IF NOT EXISTS action_queue_fair ON action_queue (resource, priority, fair_key, fair_rank)
      WHERE status IN ('pending', 'running');
    CREATE INDEX IF NOT EXISTS action_queue_served ON action_queue (resource, priority, fair_rank)
      WHERE status IN ('pending', 'running');
  `);
  // Jobs already in the queue get their place in the new order (only when the columns are new).
  const instant = INSTANT_KINDS.map((k) => `'${k}'`).join(', ');
  if (fresh) {
    database.exec(`
      UPDATE action_queue SET priority = CASE
        WHEN kind IN (${instant}) THEN 1
        WHEN kind LIKE 'or.%' THEN 3
        ELSE 2 END
      WHERE status IN ('pending', 'running');
    `);
  }
  database.exec(`
    UPDATE action_queue SET resource = CASE
      WHEN lane = 'whatsapp' AND json_extract(payload, '$.accountId') IS NOT NULL THEN 'wa:' || json_extract(payload, '$.accountId')
      WHEN lane = 'tally' THEN 'tally'
      ELSE resource END
    WHERE resource IS NULL;
    UPDATE action_queue SET fair_key = CASE
      WHEN feature = 'whatsapp_api' THEN 'key:' || COALESCE((SELECT key_id FROM api_jobs WHERE api_jobs.queue_job_id = action_queue.id), '-')
      ELSE 'feature:' || COALESCE(feature, kind) END
    WHERE fair_key IS NULL;
  `);
  if (fresh) {
    database.exec(`
      UPDATE action_queue SET fair_rank = ranked.rn
      FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY resource, fair_key ORDER BY id) AS rn
            FROM action_queue WHERE status IN ('pending', 'running') AND priority = 2) AS ranked
      WHERE action_queue.id = ranked.id;
    `);
  }
}

let db = null;
let dbFile = null;

function requireDb() {
  if (!db) throw new Error('Database is not open');
  return db;
}

// A database of the whatsapp-api branch from before the AI Assistant merge used v44 for
// the WhatsApp API tables (now v49) and has no AI Assistant tables (master's v44-48). It is
// set back to v43 so those migrations run; its API tables stay (v49 uses IF NOT EXISTS).
function repairBranchNumbering() {
  const version = db.prepare('PRAGMA user_version').get().user_version;
  if (version !== 44) return;
  const has = (name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  if (has('api_keys') && !has('as_settings')) db.exec('PRAGMA user_version = 43');
}

// A database of the whatsapp-api branch from before master's Voucher Approval migrations
// ran the queue order as v50 (now v52) and has no va_settings.date_from (master's v50). It
// is set back to v49 so master's 50 / 51 run; v52 then finds the queue columns there.
function repairQueueNumbering() {
  if (db.prepare('PRAGMA user_version').get().user_version !== 50) return;
  const has = (table, column) => Boolean(db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(column));
  if (has('action_queue', 'priority') && !has('va_settings', 'date_from')) db.exec('PRAGMA user_version = 49');
}

function migrate() {
  repairBranchNumbering();
  repairQueueNumbering();
  const current = db.prepare('PRAGMA user_version').get().user_version;
  if (current > MIGRATIONS.length) {
    throw new Error(
      `Database schema v${current} is newer than this application supports (v${MIGRATIONS.length}). ` +
        'Install the latest version of WhatsApp Tally Connector.',
    );
  }
  for (let version = current; version < MIGRATIONS.length; version += 1) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const step = MIGRATIONS[version];
      if (typeof step === 'function') step(db);
      else db.exec(step);
      db.exec(`PRAGMA user_version = ${version + 1}`);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
}

export function openDatabase(directory) {
  if (db) return db;
  fs.mkdirSync(directory, { recursive: true });
  dbFile = path.join(directory, 'connector.db');
  db = new DatabaseSync(dbFile);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
  `);
  migrate();
  return db;
}

export function closeDatabase() {
  if (!db) return;
  try {
    db.close();
  } finally {
    db = null;
  }
}

export function getDb() {
  return requireDb();
}

export function getDatabasePath() {
  return dbFile;
}

export function getSetting(key, fallback = null) {
  const row = requireDb().prepare('SELECT value FROM settings WHERE key = ?').get(key);
  if (!row) return fallback;
  try {
    return JSON.parse(row.value);
  } catch {
    return fallback;
  }
}

export function setSetting(key, value) {
  requireDb()
    .prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .run(key, JSON.stringify(value), Date.now());
}

export function deleteSetting(key) {
  requireDb().prepare('DELETE FROM settings WHERE key = ?').run(key);
}

// ---- WhatsApp accounts -------------------------------------------------

function mapAccount(row) {
  return row
    ? {
        id: row.id,
        label: row.label,
        phoneNumber: row.phone_number,
        jid: row.jid,
        autoConnect: row.auto_connect === 1,
        companyId: row.company_id ?? null,
        createdAt: row.created_at,
      }
    : null;
}

export function listAccounts() {
  return requireDb().prepare('SELECT * FROM whatsapp_accounts ORDER BY created_at').all().map(mapAccount);
}

export function getAccount(id) {
  return mapAccount(requireDb().prepare('SELECT * FROM whatsapp_accounts WHERE id = ?').get(id));
}

export function insertAccount({ id, label, companyId = null }) {
  const now = Date.now();
  requireDb()
    .prepare('INSERT INTO whatsapp_accounts (id, label, company_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, label, companyId, now, now);
  return getAccount(id);
}

const ACCOUNT_COLUMNS = { label: 'label', phoneNumber: 'phone_number', jid: 'jid', autoConnect: 'auto_connect' };

export function updateAccount(id, fields) {
  const sets = [];
  const values = [];
  for (const [key, column] of Object.entries(ACCOUNT_COLUMNS)) {
    if (key in fields) {
      sets.push(`${column} = ?`);
      const value = fields[key];
      values.push(typeof value === 'boolean' ? Number(value) : value);
    }
  }
  if (sets.length === 0) return getAccount(id);
  sets.push('updated_at = ?');
  values.push(Date.now(), id);
  requireDb().prepare(`UPDATE whatsapp_accounts SET ${sets.join(', ')} WHERE id = ?`).run(...values);
  return getAccount(id);
}

export function deleteAccount(id) {
  requireDb().prepare('DELETE FROM whatsapp_accounts WHERE id = ?').run(id);
}

// ---- Tally companies ----------------------------------------------------

function mapCompany(row) {
  return row
    ? {
        id: row.id,
        guid: row.guid,
        name: row.name,
        companyNumber: row.company_number,
        booksFrom: row.books_from,
        createdAt: row.created_at,
      }
    : null;
}

export function listCompanies() {
  return requireDb().prepare('SELECT * FROM tally_companies ORDER BY name COLLATE NOCASE').all().map(mapCompany);
}

export function getCompany(id) {
  return mapCompany(requireDb().prepare('SELECT * FROM tally_companies WHERE id = ?').get(id));
}

// The connected company matching a company from Tally: by GUID, or by name when
// either side has no GUID.
export function findCompany({ guid, name }) {
  const db = requireDb();
  if (guid) {
    const row = db.prepare('SELECT * FROM tally_companies WHERE guid = ?').get(guid);
    if (row) return mapCompany(row);
  }
  return mapCompany(
    db.prepare('SELECT * FROM tally_companies WHERE name = ? COLLATE NOCASE AND (guid IS NULL OR ? IS NULL)').get(name, guid ?? null),
  );
}

export function insertCompany({ id, guid, name, companyNumber, booksFrom }) {
  const now = Date.now();
  requireDb()
    .prepare(
      `INSERT INTO tally_companies (id, guid, name, company_number, books_from, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, guid ?? null, name, companyNumber ?? null, booksFrom ?? null, now, now);
  return getCompany(id);
}

// Keeps the stored name in step with Tally (a company can be renamed there).
export function updateCompanyName(id, name) {
  requireDb().prepare('UPDATE tally_companies SET name = ?, updated_at = ? WHERE id = ?').run(name, Date.now(), id);
}

export function deleteCompany(id) {
  requireDb().prepare('DELETE FROM tally_companies WHERE id = ?').run(id);
}

// "Remove" on the Connect Company page: the company's setup in every feature goes - rules,
// settings, senders, contacts, scan positions, its AI key and model. History stays (approvals
// and their log, reminders sent, VAI / MAI / RAI / Assistant entries, the action queue).
// Only the Remove button calls this; Tally or WhatsApp disconnecting never does.
export const COMPANY_SETUP_TABLES = [
  'va_settings', 'va_sync_state', 'va_rules', 'va_type_sync', 'va_contacts',
  'or_settings', 'or_sync_state', 'or_parties', 'or_skip',
  'vai_settings', 'vai_senders',
  'mai_settings', 'mai_senders',
  'cr_settings', 'cr_contacts', 'cr_group_links', 'cr_parties', 'cr_prompts',
  'rai_settings', 'rai_users',
  'as_settings', 'as_people', 'as_pending',
];

export function deleteCompanySetup(companyId) {
  const db = requireDb();
  const exists = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
  db.exec('BEGIN');
  try {
    for (const table of COMPANY_SETUP_TABLES) {
      if (exists.has(table)) db.prepare(`DELETE FROM ${table} WHERE company_id = ?`).run(companyId);
    }
    db.prepare("DELETE FROM settings WHERE key LIKE ? ESCAPE '\\'").run(`company.${String(companyId).replace(/[\\%_]/g, (c) => '\\' + c)}.%`);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// A removed company's ID, by its Tally GUID and name, for when it is added again.
export function rememberRemovedCompany({ id, guid, name }) {
  requireDb()
    .prepare('INSERT OR REPLACE INTO removed_companies (id, guid, name, removed_at) VALUES (?, ?, ?, ?)')
    .run(id, guid ?? null, name, Date.now());
}

// The ID the same company had before it was removed (by GUID, or by name when either
// side has no GUID); null when it was never removed. The entry is used up.
export function takeRemovedCompanyId({ guid, name }) {
  const db = requireDb();
  let row = guid ? db.prepare('SELECT id FROM removed_companies WHERE guid = ? ORDER BY removed_at DESC').get(guid) : null;
  row ??= db
    .prepare('SELECT id FROM removed_companies WHERE name = ? COLLATE NOCASE AND (guid IS NULL OR ? IS NULL) ORDER BY removed_at DESC')
    .get(name, guid ?? null);
  if (!row) return null;
  if (db.prepare('SELECT 1 FROM tally_companies WHERE id = ?').get(row.id)) return null; // already in use
  db.prepare('DELETE FROM removed_companies WHERE id = ?').run(row.id);
  return row.id;
}

// One UUID per installation. It lives in the per-user data directory, so it
// survives application updates and is never shared between computers.
export function getDeviceUuid() {
  let uuid = getSetting('device_uuid');
  if (typeof uuid !== 'string' || uuid.length === 0) {
    uuid = randomUUID();
    setSetting('device_uuid', uuid);
  }
  return uuid;
}
