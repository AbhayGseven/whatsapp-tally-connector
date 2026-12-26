// Outstanding Reminders - activity log (shown on its screen): every Tally sync (how long it
// took, how many customers), every reminder (sent / failed / skipped, with the time taken by
// Tally, the PDF and WhatsApp) and every request sent to Tally. Kept in memory only (the
// newest events); nothing is written to disk and nothing is sent anywhere. The reminders
// themselves are in the database (the reminder log).
import { TallyLog } from '../voucherApproval/tallyLog.js';
import { MaiActivity } from '../masterAi/activity.js';

// Plain words for the requests Outstanding Reminders sends to Tally (by the ID in the header).
const TALLY_NAMES = {
  WATCDebtors: 'Read customers (Sundry Debtors)',
  WATCDebtorGroups: 'Read customer groups',
  WATCLedgerBills: 'Read pending bills',
  WATCGroupDebtors: 'Read customers of a group',
  WATCGroupBills: 'Read pending bills of a group',
  WATCAllBills: 'Read pending bills of all customers (one request)',
  WATCDebtorEntries: 'Read the entries of all customers for one month (ledger-wise)',
  WATCPartyVouchers: 'Read the bills\u2019 vouchers',
  WATCLedgerEntries: 'Read ledger entries',
  WATCCompanyBooks: 'Read company books date',
  WATCVaPrint: 'Invoice print (PDF)',
  WATCPrintVoucher: 'Voucher print (PDF)',
  WATCPrintCompany: 'Company name for the print',
  WATCOpenCompanies: 'Open companies in Tally',
};

export const orTallyLog = new TallyLog({ names: TALLY_NAMES, importName: () => 'Import' });
export const orActivity = new MaiActivity();
