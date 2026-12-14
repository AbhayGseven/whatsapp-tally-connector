// Decides from the stored, server-signed license whether the connector may run.
// Pure: no I/O, so every rule is unit tested (tests/license/evaluate.test.js).
//
// States
//   active / trial   usable
//   not_activated    no license on this PC yet
//   invalid          token missing, forged, for another PC, or unknown status
//   expired          subscription ended (server status or expiry time passed)
//   suspended        sales suspended the license
//   offline          no successful check for longer than the offline grace
//   clock_error      the PC's clock was set back, or is far behind the server
//   tally_mismatch   the license belongs to another Tally serial than the Tally reached here
import { verifyToken } from './crypto.js';

export const WARN_DAYS = 7;
// The PC clock may run this far behind the newest time this PC has seen.
export const ROLLBACK_TOLERANCE_S = 10 * 60;
// ...and this far behind the time the server issued the license.
export const ISSUE_TOLERANCE_S = 60 * 60;

const DAY_S = 86_400;

// tallySerial: the serial last read from the Tally this PC reaches (null = not known).
export function evaluateLicense({ token, publicKey, machineId, now, lastSeen = 0, tallySerial = null }) {
  if (!token) return { state: 'not_activated', usable: false, license: null };

  const p = verifyToken(token, publicKey);
  if (!p || p.machine_id !== machineId) return { state: 'invalid', usable: false, license: null };

  const license = {
    licenseKey: p.license_key,
    customerName: p.customer_name || p.customer || null,
    plan: p.plan || null,
    expiryDate: p.expiry_date || null,
    expiresAt: Number(p.expires_at) || 0,
    validUntil: Number(p.valid_until) || 0,
    issuedAt: Number(p.issued_at) || 0,
    maxWhatsappAccounts: Number(p.max_whatsapp_accounts) || 0,
    apiEnabled: p.api_enabled === true,
    dailyMessageLimit: Number(p.daily_message_limit) || 0,
    tallySerial: p.tally_serial ? String(p.tally_serial) : null,
    deviceId: p.device_id || null,
  };
  const result = (state, extra = {}) => ({ state, usable: false, license, ...extra });

  if (now < lastSeen - ROLLBACK_TOLERANCE_S || now < license.issuedAt - ISSUE_TOLERANCE_S) {
    return result('clock_error');
  }
  // Only a serial actually read from Tally counts: a closed Tally never locks.
  if (license.tallySerial && tallySerial && tallySerial !== license.tallySerial) return result('tally_mismatch');
  if (p.status === 'Suspended') return result('suspended');
  if (p.status === 'Expired' || now >= license.expiresAt) return result('expired');
  if (p.status !== 'Active' && p.status !== 'Trial') return result('invalid');
  if (now >= license.validUntil) return result('offline');

  const daysLeft = Math.max(0, Math.ceil((license.expiresAt - now) / DAY_S));
  return {
    state: p.status === 'Trial' ? 'trial' : 'active',
    usable: true,
    license,
    daysLeft,
    warning: daysLeft <= WARN_DAYS,
  };
}
