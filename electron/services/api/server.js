// WhatsApp API: the HTTP server on this PC.
//
// Every request (except GET /v1/health) needs an API key - X-API-Key: <key> or
// Authorization: Bearer <key> - and an active subscription: the license must be usable,
// include the API, and have been confirmed by the license server within the last hour.
// Nobody can use it anonymously or without a paid plan.
import http from 'node:http';
import { ApiError, handlers } from './requests.js';
import { hashKey } from './store.js';
import { docsPage, openApi } from './openapi.js';

export const LICENSE_FRESH_MS = 60 * 60_000; // the API stops when the license was not confirmed for an hour
const JSON_LIMIT = 64 * 1024;

// [method, path pattern, handler, { media }]
const ROUTES = [
  ['GET', /^\/v1\/accounts$/, 'accounts'],
  ['POST', /^\/v1\/messages\/text$/, 'sendText'],
  ['POST', /^\/v1\/messages\/media$/, 'sendMedia', { media: true }],
  ['POST', /^\/v1\/numbers\/check$/, 'checkNumber'],
  ['GET', /^\/v1\/jobs\/(?<id>[\w-]{1,64})$/, 'job'],
  ['GET', /^\/v1\/groups$/, 'groups'],
  ['POST', /^\/v1\/groups$/, 'groupCreate'],
  ['POST', /^\/v1\/groups\/join$/, 'groupJoin'],
  ['GET', /^\/v1\/groups\/(?<id>[^/]{5,60})$/, 'group'],
  ['PATCH', /^\/v1\/groups\/(?<id>[^/]{5,60})$/, 'groupUpdate'],
  ['POST', /^\/v1\/groups\/(?<id>[^/]{5,60})\/members$/, 'groupMembers'],
  ['POST', /^\/v1\/groups\/(?<id>[^/]{5,60})\/admins$/, 'groupAdmins'],
  ['POST', /^\/v1\/groups\/(?<id>[^/]{5,60})\/invite$/, 'groupInvite'],
  ['POST', /^\/v1\/groups\/(?<id>[^/]{5,60})\/requests$/, 'groupRequests'],
  ['POST', /^\/v1\/groups\/(?<id>[^/]{5,60})\/leave$/, 'groupLeave'],
  ['GET', /^\/v1\/webhooks$/, 'webhooks'],
  ['POST', /^\/v1\/webhooks$/, 'webhookAdd'],
  ['DELETE', /^\/v1\/webhooks\/(?<id>[\w-]{1,64})$/, 'webhookRemove'],
  ['POST', /^\/v1\/webhooks\/(?<id>[\w-]{1,64})\/test$/, 'webhookTest'],
];

function send(res, status, body, extraHeaders = {}) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(data);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new ApiError(413, 'validation_error', 'The request is too large.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// Refuses when the subscription does not allow the API right now.
export function subscriptionProblem(license, now) {
  if (!license.isUsable()) return new ApiError(402, 'subscription_inactive', 'The subscription of this connector is not active. Please contact sales.');
  if (!license.apiEnabled()) return new ApiError(403, 'api_not_in_plan', 'The WhatsApp API is not part of this subscription. Please contact sales.');
  const checked = license.lastCheckAt();
  if (!checked || now - checked > LICENSE_FRESH_MS) {
    return new ApiError(503, 'license_unverified', 'The connector could not confirm its subscription with the license server in the last hour. Check its internet connection.');
  }
  return null;
}

export class ApiServer {
  #ctx;
  #server = null;
  #rates = new Map(); // keyId -> { minute, count }

  // ctx: everything requests.js needs, plus { license, store, settings(), now() }
  constructor(ctx) {
    this.#ctx = ctx;
  }

  listen({ host, port }) {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        this.#handle(req, res).catch((error) => {
          console.error('[api] request failed:', error?.message ?? error);
          if (!res.headersSent) send(res, 500, { ok: false, error: 'internal_error', message: 'Internal error. See the connector log.' });
        });
      });
      server.requestTimeout = 120_000;
      server.headersTimeout = 20_000;
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        this.#server = server;
        resolve(server.address());
      });
    });
  }

  close() {
    const server = this.#server;
    this.#server = null;
    if (!server) return Promise.resolve();
    return new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }

  get listening() {
    return Boolean(this.#server?.listening);
  }

  async #handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const ctx = this.#ctx;

    if (req.method === 'GET' && (path === '/v1/health' || path === '/')) {
      send(res, 200, { ok: true, service: 'whatsapp-tally-connector', ready: !subscriptionProblem(ctx.license, ctx.now()) });
      return;
    }
    // The API's own documentation (no key: it holds no secrets). Examples use the address
    // the reader came in on (the ngrok address through the tunnel).
    if (req.method === 'GET' && (path === '/v1/openapi.json' || path === '/v1/docs')) {
      const proto = req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
      const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? '127.0.0.1').replace(/[^\w.:-]/g, '');
      const base = `${proto}://${host}/v1`;
      if (path === '/v1/openapi.json') {
        send(res, 200, openApi(base));
      } else {
        const html = docsPage(base);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': Buffer.byteLength(html),
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(html);
      }
      return;
    }

    let route = null;
    let params = {};
    let methodMismatch = false;
    for (const [method, pattern, name, options] of ROUTES) {
      const match = pattern.exec(path);
      if (!match) continue;
      if (method !== req.method) {
        methodMismatch = true;
        continue;
      }
      route = { name, options: options ?? {} };
      params = match.groups ?? {};
      break;
    }

    try {
      if (!route) throw methodMismatch ? new ApiError(405, 'method_not_allowed', 'Method not allowed.') : new ApiError(404, 'not_found', 'No such endpoint.');

      // 1. who is calling (before anything else is said)
      const key = this.#authenticate(req);
      // 2. is the subscription paid and confirmed?
      const problem = subscriptionProblem(ctx.license, ctx.now());
      if (problem) throw problem;
      // 3. speed limit per key
      this.#rateLimit(key);

      let body = {};
      if (req.method === 'POST' || req.method === 'PATCH') {
        const limit = route.options.media ? Math.ceil((ctx.settings().maxMediaMb * 1024 * 1024 * 4) / 3) + JSON_LIMIT : JSON_LIMIT;
        const raw = await readBody(req, limit);
        if (raw.length) {
          try {
            body = JSON.parse(raw.toString('utf8'));
          } catch {
            throw new ApiError(400, 'validation_error', 'The request body must be JSON.');
          }
          if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ApiError(400, 'validation_error', 'The request body must be a JSON object.');
        }
      }
      ctx.store.touchKey(key.id, ctx.now());
      const result = await handlers[route.name](ctx, { key, body, params, query: url.searchParams, headers: req.headers });
      const { _status: status = 200, ...out } = result;
      send(res, status, out);
    } catch (error) {
      if (error instanceof ApiError) {
        send(res, error.status, { ok: false, error: error.code, message: error.message });
      } else if (error?.name === 'QueueFullError') {
        send(
          res,
          429,
          {
            ok: false,
            error: 'queue_full',
            message: error.message,
            scope: error.scope,
            waiting: error.waiting,
            limit: error.limit,
            retry_after_seconds: error.retryAfterSeconds,
          },
          { 'Retry-After': String(error.retryAfterSeconds) },
        );
      } else if (error?.name === 'WebhookError') {
        send(res, 422, { ok: false, error: 'validation_error', message: error.message });
      } else {
        throw error;
      }
    }
  }

  #authenticate(req) {
    const auth = String(req.headers.authorization ?? '');
    const value = (req.headers['x-api-key'] ?? (auth.toLowerCase().startsWith('bearer ') ? auth.slice(7) : '')).toString().trim();
    const key = /^gwt_[A-Za-z0-9_-]{40}$/.test(value) ? this.#ctx.store.keyByHash(hashKey(value)) : null;
    if (!key || !key.enabled) throw new ApiError(401, 'invalid_key', 'Missing or invalid API key (X-API-Key header or Authorization: Bearer).');
    return key;
  }

  #rateLimit(key) {
    const minute = Math.floor(this.#ctx.now() / 60_000);
    const limit = this.#ctx.settings().requestsPerMinute;
    const entry = this.#rates.get(key.id);
    const count = entry?.minute === minute ? entry.count + 1 : 1;
    this.#rates.set(key.id, { minute, count });
    if (count > limit) throw new ApiError(429, 'rate_limited', `More than ${limit} requests per minute with this key.`);
  }
}
