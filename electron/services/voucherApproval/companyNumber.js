// The WhatsApp number Voucher Approval sends from: the company's own number (one
// WhatsApp number per company), so it is not chosen per rule any more.
// Older data may still have several numbers on a company: then the connected one that
// was linked first is used (a number without a phone = never linked comes last).
import { listAccounts } from '../database.js';

export function companyNumberId(companyId) {
  const own = listAccounts().filter((a) => a.companyId === companyId);
  if (!own.length) return null;
  // listAccounts() is in the order they were added; the sort is stable.
  own.sort((a, b) => Number(Boolean(b.phoneNumber)) - Number(Boolean(a.phoneNumber)));
  return own[0].id;
}
