// Voucher with AI - activity log (shown on its screen): every WhatsApp message it received or
// ignored (and why), every request to the AI (what was sent, what came back, how long it
// took, how long after the last message it was read), every request to Tally, and every
// answer sent on WhatsApp. Kept in memory only (the newest events); nothing is written to
// disk and nothing is sent anywhere. The vouchers' own steps are in the database (vai_log).
import { TallyLog } from '../voucherApproval/tallyLog.js';
import { MaiActivity } from '../masterAi/activity.js';

// Plain words for the requests Voucher with AI sends to Tally (by the ID in the header).
const TALLY_NAMES = {
  WATCVaiItems: 'Read stock items',
  WATCVaiLedgers: 'Read ledgers',
  WATCVaiGodowns: 'Read godowns',
  WATCVaiTypes: 'Read voucher types',
  WATCVaiById: 'Read the created voucher',
  WATCVaiByRef: 'Look for the voucher (by its code)',
  WATCPrintVoucher: 'Read voucher for the print',
  WATCVaPrint: 'Print voucher (PDF)',
  WATCOpenCompanies: 'Open companies in Tally',
};
const importName = (xml) => (/ACTION="Alter"/i.test(xml) ? 'Change voucher in Tally' : 'Create voucher in Tally');

export const vaiTallyLog = new TallyLog({ names: TALLY_NAMES, importName });
export const vaiActivity = new MaiActivity();
