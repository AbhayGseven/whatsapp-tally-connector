// "How does this app reach Tally?" - shared by Configure Tally and the License page.
//   local  this PC or the office network: address (default localhost) + port (default 9000)
//   ngrok  Tally on another network through ngrok (or another https tunnel): one https address
export function emptyTallyAddress() {
  return { via: 'local', host: 'localhost', port: '9000', tunnelUrl: '' };
}

// From a saved config ({host, port, secure}) or a default ({host, port}).
export function tallyAddressFrom(config) {
  const a = emptyTallyAddress();
  if (!config) return a;
  if (config.secure || /^https?:\/\//i.test(config.host ?? '')) {
    a.via = 'ngrok';
    a.tunnelUrl = config.secure
      ? `https://${config.host}${Number(config.port) === 443 ? '' : `:${config.port}`}`
      : String(config.host).replace(/\/+$/, '');
  } else {
    a.host = config.host || 'localhost';
    a.port = String(config.port || '9000');
  }
  return a;
}

// What the main process expects: { host, port } (an https address carries its own port).
export function tallyAddressPayload(a) {
  if (a.via === 'ngrok') {
    const url = a.tunnelUrl.trim().replace(/\/+$/, '');
    return { host: url && !/^https?:\/\//i.test(url) ? `https://${url}` : url, port: '' };
  }
  return { host: a.host.trim(), port: String(a.port).trim() };
}

export const tallyAddressReady = (a) => Boolean(tallyAddressPayload(a).host);

// ---------------------------------------------------------------- one URL field (License page)
// The License page has one "Tally URL" field and a port that is asked only for a local
// address (this PC / office network). A domain or https address (ngrok, a tunnel) needs no
// port: https is used, or the port written in the URL.

const SCHEME = /^(https?):\/\//i;
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

function hostOf(text) {
  return String(text ?? '').trim().replace(SCHEME, '').split(/[/:]/)[0].toLowerCase();
}

// A local address (localhost, an IP address, or a computer name without dots) needs a port.
export function isLocalTallyUrl(text) {
  const t = String(text ?? '').trim();
  if (!t) return true;
  if (/^https:\/\//i.test(t)) return false;
  if (/^http:\/\/[^/]+:\d+/i.test(t)) return false; // the port is in the URL
  const host = hostOf(t);
  return host === 'localhost' || IPV4.test(host) || !host.includes('.');
}

// From a saved config ({host, port, secure}): what the two fields show.
export function tallyUrlFrom(config) {
  if (!config?.host) return { url: 'localhost', port: '9000' };
  if (config.secure) return { url: `https://${config.host}${Number(config.port) === 443 ? '' : `:${config.port}`}`, port: '' };
  if (SCHEME.test(config.host)) return { url: String(config.host).replace(/\/+$/, ''), port: '' };
  return { url: config.host, port: String(config.port || '9000') };
}

// What the main process expects: { host, port }.
export function tallyUrlPayload({ url, port }) {
  const t = String(url ?? '').trim().replace(/\/+$/, '');
  if (!t) return { host: '', port: '' };
  if (isLocalTallyUrl(t)) return { host: t.replace(/^http:\/\//i, ''), port: String(port ?? '').trim() || '9000' };
  if (SCHEME.test(t)) return { host: t, port: /^http:\/\/[^/:]+$/i.test(t) ? '80' : '' };
  return { host: `https://${t}`, port: '' }; // a domain without scheme: an https tunnel
}
