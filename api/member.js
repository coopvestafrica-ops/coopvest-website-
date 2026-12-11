/**
 * Member portal API proxy - POST /api/member?op=<operation>
 *
 * The website is a static site, so the browser cannot hold a backend token and
 * must not talk to the API directly. This handler is the only thing that knows
 * the backend URL, and it is deliberately a closed allowlist rather than a
 * passthrough: an open proxy in front of a banking API would let anyone on the
 * internet reach any member endpoint.
 *
 * Auth model. The member signs in through this same handler; the backend
 * returns a Supabase access token plus a refresh token, and the handler hands
 * both back to the browser, which keeps them in sessionStorage. Subsequent
 * calls forward the member's token in the Authorization header, so the backend
 * still authorises every request itself - this handler never decides who may
 * read what.
 *
 * Environment variables:
 *   BACKEND_API_URL  backend origin (default https://coopvest-api.onrender.com)
 *   PORTAL_TIMEOUT_MS  upstream timeout (default 25000; must stay under the
 *                    function's maxDuration in vercel.json)
 *
 * Errors are passed through with the backend's own status and `code` where it
 * supplies one, because the portal needs to tell a member "verify your email"
 * apart from "wrong password". Nothing about the configuration is ever echoed
 * back.
 */

const BACKEND_API_URL = (process.env.BACKEND_API_URL || 'https://coopvest-api.onrender.com').replace(/\/+$/, '');
const TIMEOUT_MS = Number(process.env.PORTAL_TIMEOUT_MS || 25000);

/**
 * Every operation the portal may perform, and where it goes.
 *
 * `auth: false` means the operation establishes the session and therefore
 * carries no member token; everything else requires one. Keeping the flag here
 * rather than inferring it from the path makes an accidental unauthenticated
 * data read a visible edit to this table.
 */
const OPERATIONS = {
  login: { method: 'POST', path: '/api/v1/auth/login', auth: false },
  refresh: { method: 'POST', path: '/api/v1/auth/refresh', auth: false },
  logout: { method: 'POST', path: '/api/v1/auth/logout', auth: true },
  claimWebSession: { method: 'POST', path: '/api/v1/auth/web/session', auth: true },
  profile: { method: 'GET', path: '/api/v1/auth/me', auth: true },
  dashboard: { method: 'GET', path: '/api/v1/user/dashboard', auth: true },
  insights: { method: 'GET', path: '/api/v1/user/insights', auth: true },
  walletBalance: { method: 'GET', path: '/api/v1/wallet/balance', auth: true },
  contributionsSummary: { method: 'GET', path: '/api/v1/contributions/summary', auth: true },
  contributionPlan: { method: 'GET', path: '/api/v1/contributions/plan', auth: true },
  loans: { method: 'GET', path: '/api/v1/loans', auth: true },
  eligibility: { method: 'GET', path: '/api/v1/loans/eligibility', auth: true },
  transactions: { method: 'GET', path: '/api/v1/wallet/transactions', auth: true },
  statement: { method: 'GET', path: '/api/v1/wallet/statement', auth: true },
  // Returns a PDF rather than JSON. `binary` tells the handler to pass the
  // body through untouched instead of trying to parse it, which would turn
  // every successful download into a 502.
  statementPdf: {
    method: 'GET',
    path: '/api/v1/wallet/statement.pdf',
    auth: true,
    binary: 'application/pdf',
  },
};

const MAX_BODY_BYTES = 4096;

function send(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  // Member data must never sit in a shared cache.
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.end(JSON.stringify(payload));
}

async function readBody(req) {
  if (req.method === 'GET') return null;
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > MAX_BODY_BYTES) {
      const err = new Error('Request body too large');
      err.statusCode = 413;
      throw err;
    }
  }
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch (_) {
    const err = new Error('Request body is not valid JSON');
    err.statusCode = 400;
    throw err;
  }
}

/** Copy only the query parameters a given operation is documented to accept. */
const ALLOWED_QUERY = {
  transactions: ['limit', 'offset', 'type', 'from', 'to'],
  statement: ['from', 'to'],
  statementPdf: ['from', 'to', 'type'],
  loans: ['status'],
};

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return send(res, 405, { success: false, error: 'Method not allowed' });
  }

  const url = new URL(req.url, 'http://localhost');
  const opName = url.searchParams.get('op') || '';
  const op = OPERATIONS[opName];

  if (!op) {
    return send(res, 400, { success: false, error: 'Unknown operation' });
  }

  let body;
  try {
    body = await readBody(req);
  } catch (err) {
    return send(res, err.statusCode || 400, { success: false, error: err.message });
  }

  const headers = { Accept: 'application/json', 'X-Surface': 'web' };

  if (op.auth) {
    const auth = req.headers.authorization;
    if (!auth || !/^Bearer\s+\S+$/i.test(auth)) {
      return send(res, 401, { success: false, error: 'Sign in to continue', code: 'NO_TOKEN' });
    }
    headers.Authorization = auth;
  }

  if (body && Object.keys(body).length > 0) {
    headers['Content-Type'] = 'application/json';
  }

  let target = BACKEND_API_URL + op.path;
  const params = new URLSearchParams();
  for (const key of ALLOWED_QUERY[opName] || []) {
    const value = url.searchParams.get(key);
    if (value !== null && value !== '') params.set(key, value);
  }
  if ([...params].length > 0) target += `?${params}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  try {
    const upstream = await fetch(target, {
      method: op.method,
      headers,
      body: op.method === 'GET' || !body || Object.keys(body).length === 0 ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });

    // Binary operations (the statement PDF) are streamed through as-is. They
    // still go through the same auth check above, and the content type is
    // pinned here rather than copied from upstream, so a compromised or
    // misconfigured backend cannot use this route to serve HTML or script.
    if (op.binary) {
      if (!upstream.ok) {
        const text = await upstream.text();
        let payload;
        try {
          payload = text ? JSON.parse(text) : {};
        } catch (_) {
          payload = {};
        }
        return send(res, upstream.status, {
          success: false,
          error: payload.error || 'Could not build your statement',
        });
      }

      const buffer = Buffer.from(await upstream.arrayBuffer());
      res.statusCode = 200;
      res.setHeader('Content-Type', op.binary);
      res.setHeader('Content-Disposition', 'attachment; filename="CoopVest_Statement.pdf"');
      // Member data: never cached by a shared proxy.
      res.setHeader('Cache-Control', 'no-store, max-age=0');
      res.setHeader('Content-Length', String(buffer.length));
      res.end(buffer);
      return undefined;
    }

    const text = await upstream.text();
    let payload;
    try {
      payload = text ? JSON.parse(text) : {};
    } catch (_) {
      // A non-JSON body from the backend is a fault, not something to hand to
      // the browser: it could be an HTML error page from a proxy in between.
      return send(res, 502, { success: false, error: 'Unexpected response from the service' });
    }

    // Pass the status and the documented error code through, but nothing else
    // from the upstream response.
    if (!upstream.ok) {
      return send(res, upstream.status, {
        success: false,
        error: payload.error || payload.message || 'Request failed',
        ...(payload.code ? { code: payload.code } : {}),
      });
    }

    return send(res, 200, payload);
  } catch (err) {
    if (err.name === 'AbortError') {
      return send(res, 504, { success: false, error: 'The service took too long to respond' });
    }
    return send(res, 502, { success: false, error: 'Could not reach the service' });
  } finally {
    clearTimeout(timer);
  }
};
