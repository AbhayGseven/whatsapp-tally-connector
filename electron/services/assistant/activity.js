// AI Assistant - activity log (shown on its screen): every WhatsApp message it took, every
// request to the AI (what was sent, what came back, how long it took, tokens), every tool it
// ran, every request to Tally (with its answer) and every answer sent on WhatsApp. Kept in
// memory only (the newest events); nothing is written to disk and nothing is sent anywhere.
// The assistant's own log and chats stay in the database (as_log, as_messages) as before.
import { TallyLog } from '../voucherApproval/tallyLog.js';
import { MaiActivity } from '../masterAi/activity.js';

// Plain words for the requests the AI Assistant sends to Tally (by the ID in the header).
const TALLY_NAMES = {
  'Profit and Loss': 'Profit & Loss report',
  'Balance Sheet': 'Balance Sheet report',
  'Ledger Vouchers': 'Ledger statement page',
  WATCRaStock: 'Read stock (items)',
  WATCRaGodowns: 'Read stock godown-wise',
  WATCRaBills: 'Read sales bills (list)',
  WATCRaBill: 'Read one sales bill',
  WATCRaBillNo: 'Find the bill by number',
  WATCAsStockMoves: 'Read stock in / out',
  WATCCrParties: 'Read party ledgers',
  WATCCrLedger: 'Read the ledger',
  WATCCrThisLedger: 'Read the ledger',
  WATCCrThisParty: 'Read the party',
  WATCCrIsParty: 'Check the party',
  WATCCrVouchers: 'Read ledger entries',
  WATCDebtors: 'Read customers (outstanding)',
  WATCCreditors: 'Read suppliers (outstanding)',
  WATCLedgerBills: 'Read pending bills',
  WATCGroupDebtors: 'Read customers of a group',
  WATCGroupBills: 'Read pending bills of a group',
  WATCPartyVouchers: "Read the party's vouchers",
  WATCLedgerEntries: "Read the party's entries",
  WATCDebtorGroups: 'Read customer groups',
  WATCCompanyBooks: 'Read books beginning date',
  WATCVaiItems: 'Read stock items',
  WATCVaiLedgers: 'Read ledgers',
  WATCVaiGodowns: 'Read godowns',
  WATCVaiById: 'Read the created voucher',
  WATCVaiByRef: 'Look for the voucher (by its code)',
  WATCVaChanged: 'Read vouchers',
  WATCVaFull: 'Read one voucher in full',
  WATCVaOne: 'Read one voucher',
  WATCMaiLedgers: 'Read ledgers',
  WATCMaiGroups: 'Read groups',
  WATCMaiItems: 'Read stock items',
  WATCMaiStockGroups: 'Read stock groups',
  WATCMaiStockCategories: 'Read stock categories',
  WATCMaiUnits: 'Read units',
  WATCMaiGodowns: 'Read godowns',
  WATCMaiCostCentres: 'Read cost centres',
  WATCMaiCostCategories: 'Read cost categories',
  WATCMaiCompany: 'Read company features (GST, bill-wise ...)',
  WATCMaiLedgerDetail: 'Read one ledger in full',
  WATCVoucherTypes: 'Read voucher types',
  WATCPrintVoucher: 'Read the voucher for the print',
  WATCVaPrint: 'Bill print (PDF)',
  WATCPrintCompany: 'Company name for the print',
  WATCOpenCompanies: 'Open companies in Tally',
};

// What an Import request of the assistant does (a voucher or a master, new or changed).
function importName(xml) {
  const text = String(xml ?? '');
  const alter = /ACTION="Alter"/i.test(text);
  if (/<VOUCHER\b/i.test(text)) return alter ? 'Change voucher in Tally' : 'Create voucher in Tally';
  return alter ? 'Change master in Tally' : 'Create master in Tally';
}

export const asTallyLog = new TallyLog({ names: TALLY_NAMES, importName });
export const asActivity = new MaiActivity();
