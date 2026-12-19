// Reports with AI - activity log (shown on its screen): every WhatsApp message it took, every
// request to the AI (what was sent, what came back, how long it took), every request to Tally
// (with its answer), each request's result and every answer sent on WhatsApp. Kept in memory
// only (the newest events); nothing is written to disk and nothing is sent anywhere. The
// requests themselves are in the database (rai_requests).
import { TallyLog } from '../voucherApproval/tallyLog.js';
import { MaiActivity } from '../masterAi/activity.js';

// Plain words for the requests Reports with AI sends to Tally (by the ID in the header).
const TALLY_NAMES = {
  'Profit and Loss': 'Profit & Loss report',
  'Balance Sheet': 'Balance Sheet report',
  WATCRaStock: 'Read stock (items)',
  WATCRaGodowns: 'Read stock godown-wise',
  WATCRaBills: 'Read sales bills (list)',
  WATCRaBill: 'Read one sales bill',
  WATCRaBillNo: 'Find the bill by number',
  WATCCrParties: 'Read party ledgers',
  WATCCrLedger: 'Read the ledger',
  WATCCrThisLedger: 'Read the ledger',
  WATCCrThisParty: 'Read the party',
  WATCCrIsParty: 'Check the party',
  WATCCrVouchers: 'Read ledger entries',
  WATCVoucherTypes: 'Read voucher types',
  WATCPrintVoucher: 'Read the bill for the print',
  WATCVaPrint: 'Bill print (PDF)',
  WATCPrintCompany: 'Company name for the print',
  WATCOpenCompanies: 'Open companies in Tally',
};

export const raiTallyLog = new TallyLog({ names: TALLY_NAMES, importName: () => 'Import to Tally' });
export const raiActivity = new MaiActivity();
