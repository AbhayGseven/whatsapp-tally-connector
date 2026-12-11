export function formatTimestamp(ms) {
  if (!ms) return 'Never';
  return new Date(ms).toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

const STATUS = {
  connected: { label: 'Connected', tone: 'ok' },
  configured: { label: 'Configured', tone: 'info' },
  connecting: { label: 'Connecting', tone: 'warn' },
  reconnecting: { label: 'Reconnecting', tone: 'warn' },
  qr: { label: 'Scan QR code', tone: 'warn' },
  disconnected: { label: 'Disconnected', tone: 'idle' },
  not_configured: { label: 'Not configured', tone: 'idle' },
  logged_out: { label: 'Logged out', tone: 'bad' },
  off: { label: 'Off', tone: 'idle' },
  pending_approval: { label: 'Awaiting approval', tone: 'warn' },
  disabled: { label: 'Disabled in ERPNext', tone: 'bad' },
  unauthorized: { label: 'Access revoked', tone: 'bad' },
  error: { label: 'Error', tone: 'bad' },
};

export function describeStatus(status) {
  return STATUS[status] ?? { label: status ?? 'Unknown', tone: 'idle' };
}
