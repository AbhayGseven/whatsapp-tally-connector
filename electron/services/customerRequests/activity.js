// Customer Requests with AI - activity log (shown on its screen): every customer message it
// took, every request to the AI (what was sent, what came back, how long it took), every request
// to Tally (with its answer), each request's result, the syncs of the customers' numbers and
// every answer sent on WhatsApp. Kept in memory only (the newest events); nothing is written to
// disk and nothing is sent anywhere. The requests themselves are in the database (cr_requests).
import { TallyLog } from '../voucherApproval/tallyLog.js';
import { MaiActivity } from '../masterAi/activity.js';

// Plain words for the requests Customer Requests with AI sends to Tally (by the ID in the header).
const TALLY_NAMES = {
  WATCCrParties: "Read party ledgers + numbers (sync)",
  WATCCrLedger: 'Read the ledger (opening / closing)',
  WATCCrVouchers: "Read the party's vouchers",
  WATCVoucherTypes: 'Read voucher types',
  'Ledger Vouchers': "Ledger statement page (Tally's own, for the PDF)",
  WATCOpenCompanies: 'Open companies in Tally',
};

export const crTallyLog = new TallyLog({ names: TALLY_NAMES, importName: () => 'Import to Tally' });
export const crActivity = new MaiActivity();
