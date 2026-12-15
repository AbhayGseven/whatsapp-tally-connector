// Identity helpers for licensing.
import crypto from 'node:crypto';

// The machine id stored in Firestore: a hash, so the raw Windows id never leaves the PC.
export function hashMachineId(raw) {
  return crypto.createHash('sha256').update(`gwt-machine-v1:${String(raw).trim().toLowerCase()}`).digest('hex');
}

// A Tally serial number (spaces / dashes ignored) -> digits, or null.
export function normalizeTallySerial(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const digits = String(value).replace(/[\s-]/g, '');
  return /^\d{6,20}$/.test(digits) ? digits : null;
}
