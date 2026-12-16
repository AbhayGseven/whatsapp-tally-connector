// HTTP/XML client for Tally (TallyPrime / Tally.ERP 9). Free of Electron imports
// so it can be exercised under plain Node in tests.
//
// Tally must have its HTTP server enabled:
//   TallyPrime: F1 Help > Settings > Connectivity > Client/Server configuration
//               "TallyPrime acts as" = Both (or Server), Port = 9000 (default)
//
// Only the data a feature needs is requested; nothing is bulk-synced.

export class TallyError extends Error {}

const DEFAULT_PORT = 9000;
const TIMEOUT_MS = 8_000;
const HOST = /^(?=.{1,253}$)[a-zA-Z0-9]([a-zA-Z0-9.-]*[a-zA-Z0-9])?$/;

// ---------------------------------------------------------------- config

// `secure` (https) is for Tally reached through an HTTPS tunnel such as ngrok,
// e.g. https://xxxx.ngrok-free.app: the port then comes from the URL (443 default).
export function normalizeTallyConfig({ host, port } = {}) {
  let cleanHost = typeof host === 'string' ? host.trim() : '';
  // Accept "http://localhost:9000" or "https://tunnel.example.com" pasted into the URL field.
  const pasted = cleanHost.match(/^(https?):\/\/([^/:]+)(?::(\d+))?\/?$/i);
  let cleanPort = port;
  const secure = pasted?.[1].toLowerCase() === 'https';
  if (pasted) {
    cleanHost = pasted[2];
    if (secure) cleanPort = pasted[3] ?? HTTPS_PORT;
    else if (pasted[3] && (port === '' || port == null)) cleanPort = pasted[3];
  }
  if (!cleanHost) throw new TallyError('Enter the Tally URL, for example localhost.');
  if (!HOST.test(cleanHost)) throw new TallyError('Enter a valid computer name or IP address, for example localhost or 192.168.1.10.');

  const portNumber = cleanPort === '' || cleanPort == null ? DEFAULT_PORT : Number(cleanPort);
  if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535) {
    throw new TallyError('Port must be a number between 1 and 65535 (Tally uses 9000 by default).');
  }
  return secure ? { host: cleanHost, port: portNumber, secure: true } : { host: cleanHost, port: portNumber };
}

const HTTPS_PORT = 443;

export const tallyBaseUrl = ({ host, port, secure }) =>
  secure ? `https://${host}${Number(port) === HTTPS_PORT ? '' : `:${port}`}` : `http://${host}:${port}`;

// Tally listens on IPv4. "localhost" may resolve to IPv6 ::1 first, where other
// programs (e.g. WSL's port relay) can answer instead of Tally - so use IPv4.
const requestUrl = (config) =>
  config.secure || config.host.toLowerCase() !== 'localhost'
    ? tallyBaseUrl(config)
    : `http://127.0.0.1:${config.port}`;

// ---------------------------------------------------------------- XML helpers

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export function decodeXml(text) {
  return String(text ?? '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&(amp|lt|gt|quot|apos);/g, (_, name) => ENTITIES[name])
    .trim();
}

export function childText(xml, tag) {
  // `<NAME>` but not `<NAME.LIST>`: the tag name must end at a space or `>`.
  const match = xml.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'i'));
  return match ? decodeXml(match[1]) : '';
}

export function attr(openTag, name) {
  const match = openTag.match(new RegExp(`\\b${name}="([^"]*)"`, 'i'));
  return match ? decodeXml(match[1]) : '';
}

// Tally answers in UTF-8 or UTF-16 (with a BOM) depending on version and settings.
export function decodeBody(buffer) {
  const bytes = new Uint8Array(buffer);
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  // UTF-16LE without a BOM: every second byte of ASCII markup is zero.
  if (bytes.length > 3 && bytes[0] === 0x3c && bytes[1] === 0x00) return new TextDecoder('utf-16le').decode(bytes);
  return new TextDecoder('utf-8').decode(bytes);
}

// Tally reports request problems inside a 200 response.
export function tallyErrorIn(xml) {
  const lineError = childText(xml, 'LINEERROR');
  if (lineError) return lineError;
  if (/<STATUS>\s*0\s*<\/STATUS>/i.test(xml)) return childText(xml, 'DESC') || 'Tally could not process the request.';
  return null;
}

// ---------------------------------------------------------------- requests

// Companies currently open (loaded) in Tally. A TDL collection of type Company
// contains only loaded companies, which is exactly the "open in Tally" list.
export const OPEN_COMPANIES_REQUEST = `<ENVELOPE>
  <HEADER>
    <VERSION>1</VERSION>
    <TALLYREQUEST>Export</TALLYREQUEST>
    <TYPE>Collection</TYPE>
    <ID>WATCOpenCompanies</ID>
  </HEADER>
  <BODY>
    <DESC>
      <STATICVARIABLES>
        <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
      </STATICVARIABLES>
      <TDL>
        <TDLMESSAGE>
          <COLLECTION NAME="WATCOpenCompanies" ISMODIFY="No">
            <TYPE>Company</TYPE>
            <FETCH>NAME, GUID, COMPANYNUMBER, STARTINGFROM, BOOKSFROM, ENDINGAT</FETCH>
          </COLLECTION>
        </TDLMESSAGE>
      </TDL>
    </DESC>
  </BODY>
</ENVELOPE>`;

// The license (serial number) of the running Tally: a collection of one static TDL object
// whose formulas read $$LicenseInfo. Needs no open company. (Checked against TallyPrime:
// a Report/Form export prints nothing over HTTP, a collection does.)
export const LICENSE_REQUEST = `<ENVELOPE>
  <HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Collection</TYPE><ID>WATCLicense</ID></HEADER>
  <BODY><DESC>
    <STATICVARIABLES><SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT></STATICVARIABLES>
    <TDL><TDLMESSAGE>
      <COLLECTION NAME="WATCLicense"><OBJECTS>WATCLicenseInfo</OBJECTS><FETCH>SerialNumber, AccountID</FETCH></COLLECTION>
      <OBJECT NAME="WATCLicenseInfo">
        <LOCALFORMULA>SerialNumber : $$LicenseInfo:SerialNumber</LOCALFORMULA>
        <LOCALFORMULA>AccountID : $$LicenseInfo:AccountID</LOCALFORMULA>
      </OBJECT>
    </TDLMESSAGE></TDL>
  </DESC></BODY>
</ENVELOPE>`;

// The serial number from Tally's answer, or null (educational / unlicensed mode gives 0 or nothing).
// Read from the collection's object only: with a company open, TallyPrime puts a <CMPINFO> block
// before it that has its own <SERIALNUMBER>0</SERIALNUMBER> (the company's count of serial-number
// masters, not the license).
export function parseLicense(xml) {
  const text = String(xml ?? '');
  const object = text.match(/<WATCLICENSEINFO\b[\s\S]*?<\/WATCLICENSEINFO>/i)?.[0];
  const data = text.match(/<DATA>[\s\S]*<\/DATA>/i)?.[0];
  const part = object ?? data ?? text.replace(/<CMPINFO>[\s\S]*?<\/CMPINFO>/gi, '');
  const serial = childText(part, 'SERIALNUMBER').replace(/[\s,-]/g, '');
  return { serial: /^\d{6,20}$/.test(serial) && !/^0+$/.test(serial) ? serial : null, accountId: childText(part, 'ACCOUNTID') || null };
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// Tally exports dates as YYYYMMDD; shown the way Tally shows them (1-Apr-2025).
export function tallyDate(text) {
  const match = /^(\d{4})(\d{2})(\d{2})$/.exec(text ?? '');
  if (!match) return text || null;
  const [, year, month, day] = match;
  return `${Number(day)}-${MONTHS[Number(month) - 1] ?? month}-${year}`;
}

export function parseCompanies(xml) {
  const companies = [];
  const seen = new Set();
  for (const match of xml.matchAll(/(<COMPANY\b[^>]*>)([\s\S]*?)<\/COMPANY>/gi)) {
    const [, openTag, body] = match;
    const name = childText(body, 'NAME') || attr(openTag, 'NAME');
    if (!name) continue;
    const guid = childText(body, 'GUID') || null;
    const key = guid ?? `name:${name.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    companies.push({
      name,
      guid,
      companyNumber: childText(body, 'COMPANYNUMBER') || null,
      startingFrom: tallyDate(childText(body, 'STARTINGFROM')),
      booksFrom: tallyDate(childText(body, 'BOOKSFROM')),
      endingAt: tallyDate(childText(body, 'ENDINGAT')),
    });
  }
  return companies.sort((a, b) => a.name.localeCompare(b.name));
}

// Voucher types of a company (for the approval rules dropdown).
export function voucherTypesRequest(company) {
  const name = String(company ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);
  return `<ENVELOPE>
  <HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Collection</TYPE><ID>WATCVoucherTypes</ID></HEADER>
  <BODY><DESC>
    <STATICVARIABLES><SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT><SVCURRENTCOMPANY>${name}</SVCURRENTCOMPANY></STATICVARIABLES>
    <TDL><TDLMESSAGE>
      <COLLECTION NAME="WATCVoucherTypes" ISMODIFY="No"><TYPE>VoucherType</TYPE><FETCH>NAME, PARENT</FETCH></COLLECTION>
    </TDLMESSAGE></TDL>
  </DESC></BODY>
</ENVELOPE>`;
}

export function parseVoucherTypes(xml) {
  const types = [];
  for (const match of xml.matchAll(/(<VOUCHERTYPE\b[^>]*>)([\s\S]*?)<\/VOUCHERTYPE>/gi)) {
    const name = attr(match[1], 'NAME') || childText(match[2], 'NAME');
    if (name) types.push({ name, parent: childText(match[2], 'PARENT') || name });
  }
  return types.sort((a, b) => a.name.localeCompare(b.name));
}

export function createTallyClient({ fetch: fetchImpl = globalThis.fetch, timeoutMs = TIMEOUT_MS } = {}) {
  async function request(config, { method = 'POST', body } = {}) {
    const url = tallyBaseUrl(config);
    let response;
    try {
      response = await fetchImpl(requestUrl(config), {
        method,
        headers: {
          ...(body ? { 'Content-Type': 'text/xml; charset=utf-8' } : {}),
          // ngrok's free tunnels show a warning page instead of forwarding without this.
          ...(config.secure ? { 'ngrok-skip-browser-warning': 'true' } : {}),
        },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (error instanceof TallyError) throw error; // already in plain words (e.g. from a TallyGuard)
      const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      throw new TallyError(
        timedOut && config.secure
          ? `Tally did not answer at ${url} within ${Math.round(timeoutMs / 1000)} s. Check the tunnel (e.g. ngrok) and that Tally is open.`
          : timedOut
          ? `Tally did not answer at ${url} within ${Math.round(timeoutMs / 1000)} s. Another program may be using port ` +
            `${config.port}. Set a free port in TallyPrime (F1 > Settings > Connectivity > Client/Server configuration, ` +
            `e.g. ${config.port === 9000 ? 9001 : 9000}), restart TallyPrime, and enter the same port here.`
          : config.secure
            ? `Cannot reach Tally at ${url}. Check that the tunnel (e.g. ngrok) is running and Tally is open behind it.`
            : `Cannot reach Tally at ${url}. Check that Tally is open and its HTTP server is enabled on port ${config.port}.`,
      );
    }
    if (!response.ok) throw new TallyError(`Tally returned HTTP ${response.status} at ${url}.`);
    return decodeBody(await response.arrayBuffer());
  }

  return {
    // A plain GET returns "<RESPONSE>TallyPrime Server is Running</RESPONSE>".
    async testConnection(config) {
      const started = Date.now();
      const text = await request(config, { method: 'GET' });
      const banner = (childText(text, 'RESPONSE') || text).replace(/<[^>]*>/g, ' ').trim();
      // Tally's background licence service (Tally Gateway, usually port 9999)
      // also says "License server is Running", but it cannot serve company data.
      if (/license server is running/i.test(banner)) {
        throw new TallyError(
          `Port ${config.port} is Tally's licence server, not TallyPrime. Turn on TallyPrime's own server ` +
            '(F1 > Settings > Connectivity > Client/Server configuration) and use that port, usually 9000.',
        );
      }
      if (!/tally[\w. ]*server is running/i.test(banner)) {
        throw new TallyError(`Something answered at ${tallyBaseUrl(config)}, but it is not Tally.`);
      }
      return { product: banner.replace(/\s*server is running\s*/i, '').trim() || 'Tally', latencyMs: Date.now() - started };
    },

    // { serial, accountId } of the Tally at this address; serial null when Tally has none.
    async readLicense(config) {
      const xml = await request(config, { body: LICENSE_REQUEST });
      const error = tallyErrorIn(xml);
      if (error) throw new TallyError(error);
      return parseLicense(xml);
    },

    async listOpenCompanies(config) {
      const xml = await request(config, { body: OPEN_COMPANIES_REQUEST });
      const error = tallyErrorIn(xml);
      if (error) throw new TallyError(`Tally: ${error}`);
      return parseCompanies(xml);
    },

    // Sends any XML request and returns Tally's decoded reply (callers check it).
    postXml(config, body) {
      return request(config, { body });
    },

    async listVoucherTypes(config, company) {
      const xml = await request(config, { body: voucherTypesRequest(company) });
      const error = tallyErrorIn(xml);
      if (error) throw new TallyError(`Tally: ${error}`);
      return parseVoucherTypes(xml);
    },
  };
}
