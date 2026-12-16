// Decides from the last license record Firestore confirmed (kept encrypted on this PC)
// whether the connector may run. Pure: no I/O (tests/license/evaluate.test.js).
//
// States
//   active           usable
//   not_activated    no license on this PC yet
//   invalid          the saved record is damaged or belongs to another PC
//   expired          the plan's end date has passed
//   suspended        the serial is blocked, or has no current plan
//   offline          no successful check for longer than the offline grace
//   clock_error      the PC's clock was set back
//   tally_mismatch   the license belongs to another Tally serial than the Tally reached here
import { dateIn, endOfDay } from './dates.js';

export const WARN_DAYS = 7;
export const OFFLINE_GRACE_DAYS = 3;
// The PC clock may run this far behind the newest time this PC has seen.
export const ROLLBACK_TOLERANCE_S = 10 * 60;
// ...and this far behind Google's time at the last check.
export const CHECK_TOLERANCE_S = 60 * 60;
const DAY_S = 86_400;

export function evaluateLicense({ record, machineId, now, lastSeen = 0, tallySerial = null }) {
  if (!record) return { state: 'not_activated', usable: false, license: null };
  if (typeof record !== 'object' || record.v !== 1 || !record.serial || record.machine !== machineId || !Number.isFinite(record.checkedAt)) {
    return { state: 'invalid', usable: false, license: null };
  }
  const expiresAt = record.endDate ? endOfDay(record.endDate) : 0;
  const license = {
    licenseKey: record.serial,
    customerName: record.customerName || null,
    plan: record.plan || null,
    expiryDate: record.endDate || null,
    expiresAt,
    validUntil: record.checkedAt + OFFLINE_GRACE_DAYS * DAY_S,
    issuedAt: record.checkedAt,
    maxWhatsappAccounts: Number(record.maxWhatsappAccounts) || 0,
    apiEnabled: record.apiEnabled === true,
    dailyMessageLimit: Number(record.dailyMessageLimit) || 0,
    tallySerial: record.serial,
    slot: record.slot ?? null,
    trial: record.trial === true,
  };
  const result = (state, extra = {}) => ({ state, usable: false, license, ...extra });

  if (now < lastSeen - ROLLBACK_TOLERANCE_S || now < record.checkedAt - CHECK_TOLERANCE_S) return result('clock_error');
  // Only a serial actually read from Tally counts: a closed Tally never locks.
  if (tallySerial && tallySerial !== record.serial) return result('tally_mismatch');
  if (record.status !== 'Active') return result('suspended');
  if (!record.endDate) return result('suspended');
  if (now >= expiresAt) return result('expired');
  if (record.startDate && record.startDate > dateIn(now * 1000)) return result('suspended');
  if (now >= license.validUntil) return result('offline');

  const daysLeft = Math.max(0, Math.ceil((expiresAt - now) / DAY_S));
  // a free trial: 'trial' (the License page says so); its days left always show
  if (record.trial) return { state: 'trial', usable: true, license, daysLeft, warning: true };
  return { state: 'active', usable: true, license, daysLeft, warning: daysLeft <= WARN_DAYS };
}
