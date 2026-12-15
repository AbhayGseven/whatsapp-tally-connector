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
