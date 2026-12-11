// Human-readable status labels for the main process (tray menu). The renderer
// has its own copy in src/utils/format.js for badge colours.
const LABELS = {
  connected: 'Connected',
  configured: 'Configured',
  connecting: 'Connecting',
  reconnecting: 'Reconnecting',
  qr: 'Scan QR code',
  disconnected: 'Disconnected',
  not_configured: 'Not configured',
  logged_out: 'Logged out',
  error: 'Error',
  off: 'Off',
  pending_approval: 'Awaiting approval',
  disabled: 'Disabled in ERPNext',
  unauthorized: 'Access revoked',
};

export function describeStatus(status) {
  return { label: LABELS[status] ?? status ?? 'Unknown' };
}
