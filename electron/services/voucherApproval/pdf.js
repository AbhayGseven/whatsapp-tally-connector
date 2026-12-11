// PDF helpers for Voucher Approval: Tally's original invoice print (HTML from
// TallyPrime) is turned into a PDF file by a hidden window without scripts.
import fs from 'node:fs';
import path from 'node:path';

export const money = (value) =>
  `₹${Number(Math.abs(value) || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// Renders HTML to a PDF file in a hidden window (no preload, no JavaScript).
// scale < 1 fits wide pages (Tally's print is ~1108 px) on A4.
export async function renderPdf(html, file, { scale = 1 } = {}) {
  const { BrowserWindow } = await import('electron');
  const win = new BrowserWindow({
    show: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false, spellcheck: false },
  });
  try {
    await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    const pdf = await win.webContents.printToPDF({ pageSize: 'A4', printBackground: true, scale });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, pdf);
    return file;
  } finally {
    win.destroy();
  }
}
