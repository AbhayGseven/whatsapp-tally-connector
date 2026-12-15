// A minimal Firestore REST client for the license check (no Firebase SDK): reads one
// document, and creates one document only if it does not exist yet. What may be read
// or created is decided by the project's Firestore rules (firebase/firestore.rules).
//
// Every reply also gives Google's time (the HTTP Date header), so the license is
// judged by the real date, not this PC's clock.

export class FirestoreError extends Error {
  constructor(message, { status = 0, code = null } = {}) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const SEGMENT = /^[A-Za-z0-9_.-]{1,100}$/;

function encodePath(path) {
  const parts = path.split('/');
  if (parts.some((p) => !SEGMENT.test(p) || p === '.' || p === '..')) throw new FirestoreError(`bad document path ${path}`);
  return parts.map(encodeURIComponent).join('/');
}

// Firestore typed values -> plain JS (timestamps become Date).
export function decodeValue(v) {
  if (!v || typeof v !== 'object') return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('booleanValue' in v) return v.booleanValue === true;
  if ('timestampValue' in v) return new Date(v.timestampValue);
  if ('nullValue' in v) return null;
  if ('mapValue' in v) return decodeFields(v.mapValue.fields ?? {});
  if ('arrayValue' in v) return (v.arrayValue.values ?? []).map(decodeValue);
  return null;
}

export function decodeFields(fields = {}) {
  return Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, decodeValue(v)]));
}

function encodeValue(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (Number.isInteger(v)) return { integerValue: String(v) };
  if (typeof v === 'number') return { doubleValue: v };
  return { stringValue: String(v) };
}

export function createFirestore({ projectId, apiKey = null, fetch = globalThis.fetch, timeoutMs = 15_000 }) {
  const database = `projects/${projectId}/databases/(default)`;
  const base = `https://firestore.googleapis.com/v1/${database}/documents`;
  const withKey = (url) => (apiKey ? `${url}${url.includes('?') ? '&' : '?'}key=${encodeURIComponent(apiKey)}` : url);

  async function call(url, init) {
    let response;
    try {
      response = await fetch(withKey(url), { ...init, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      throw new FirestoreError('Cannot reach the license server. Check the internet connection.');
    }
    const serverTime = Date.parse(response.headers?.get?.('date') ?? '') || null;
    let json = null;
    try {
      json = await response.json();
    } catch {
      json = null;
    }
    return { status: response.status, json, serverTime };
  }

  function failure({ status, json }) {
    const code = json?.error?.status ?? null;
    if (status === 429 || code === 'RESOURCE_EXHAUSTED') {
      return new FirestoreError('The license server is busy. Please try again later.', { status, code });
    }
    return new FirestoreError(`License server replied HTTP ${status}${code ? ` (${code})` : ''}`, { status, code });
  }

  return {
    // -> { exists, data, serverTime }; a missing document is { exists: false }. A refusal
    // (403) is an error: the rules allow every read the app makes, so it means the
    // project is not set up (no database / rules not published).
    async get(path) {
      const reply = await call(`${base}/${encodePath(path)}`, { method: 'GET', headers: { Accept: 'application/json' } });
      if (reply.status === 404) return { exists: false, data: null, serverTime: reply.serverTime };
      if (reply.status === 403) {
        throw new FirestoreError('The license server is not available right now. Please contact support.', { status: 403, code: reply.json?.error?.status ?? null });
      }
      if (reply.status !== 200 || !reply.json?.fields) {
        if (reply.status === 200) return { exists: true, data: {}, serverTime: reply.serverTime };
        throw failure(reply);
      }
      return { exists: true, data: decodeFields(reply.json.fields), serverTime: reply.serverTime };
    },

    // Creates the document only if it does not exist; `timeField` gets Google's time.
    // -> { created: true, serverTime } or { created: false } when it exists already
    // or the rules refuse it.
    async createOnce(path, data, timeField = null) {
      const write = {
        update: { name: `${database}/documents/${encodePath(path)}`, fields: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, encodeValue(v)])) },
        currentDocument: { exists: false },
      };
      if (timeField) write.updateTransforms = [{ fieldPath: timeField, setToServerValue: 'REQUEST_TIME' }];
      const reply = await call(`https://firestore.googleapis.com/v1/${database}/documents:commit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ writes: [write] }),
      });
      if (reply.status === 200) return { created: true, serverTime: reply.serverTime };
      const code = reply.json?.error?.status;
      if ([403, 404, 409, 400].includes(reply.status) && ['PERMISSION_DENIED', 'ALREADY_EXISTS', 'FAILED_PRECONDITION', 'NOT_FOUND'].includes(code)) {
        return { created: false, serverTime: reply.serverTime, code };
      }
      throw failure(reply);
    },
  };
}
