// The Tally address shown until one is saved (Configure Tally, License page) and used
// to read the Tally serial before activation.
//   Installed app:  the Tally on this PC - localhost, port 9000 (customers' usual setup).
//   npm run dev:    GWT_DEV_TALLY_URL may replace it, e.g. your ngrok tunnel
//                   (https://xxxx.ngrok-free.app) or 192.168.1.10:9000.
// The installed app never reads it, so nothing of a development setup ships.
export function defaultTallyAddress({ isPackaged, env = process.env } = {}) {
  const dev = !isPackaged ? String(env.GWT_DEV_TALLY_URL ?? '').trim() : '';
  if (/^https?:\/\//i.test(dev)) return { host: dev.replace(/\/+$/, ''), port: '' };
  const match = /^([\w.-]+)(?::(\d{1,5}))?$/.exec(dev);
  if (match) return { host: match[1], port: match[2] ?? '9000' };
  return { host: 'localhost', port: '9000' };
}
