// Local smoke test for the member portal proxy. Not part of the deployment.
//
// The proxy sits in front of a banking API, so the properties that matter are
// the ones an attacker would test: can I reach an endpoint that is not on the
// list, can I read member data without a token, can I smuggle my own headers or
// query parameters through. Each is asserted here by stubbing `fetch` and
// inspecting what the handler would have sent upstream.
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const TMP = new URL("./.member_under_test.mjs", import.meta.url);
writeFileSync(TMP, readFileSync(new URL("../api/member.js", import.meta.url), "utf8"));

// Set before importing: the handler reads its configuration at module load,
// which is what lets a warm serverless instance skip re-reading it per request.
const BACKEND = "https://backend.test";
process.env.BACKEND_API_URL = BACKEND;
process.env.PORTAL_TIMEOUT_MS = "2000";

const { default: handler } = await import(pathToFileURL(TMP.pathname).href);

let failures = 0;
function check(name, condition, detail) {
  if (condition) {
    console.log(`  ok   ${name}`);
  } else {
    failures++;
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function makeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(k, v) { this.headers[k] = v; },
    end(raw) {
      this.raw = raw ?? null;
      // Binary replies (the statement PDF) are not JSON, so keep the buffer
      // intact instead of trying to parse it.
      if (raw == null) { this.body = null; return; }
      if (typeof raw !== "string") { this.body = raw; return; }
      try { this.body = JSON.parse(raw); } catch (_) { this.body = raw; }
    },
  };
}

/** Drive the handler and capture what it would have sent upstream. */
async function call(op, { method = "POST", token, body, query = {}, headers = {} } = {}) {
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ success: true, token: "t", refresh_token: "r" }),
    };
  };

  const qs = new URLSearchParams(Object.assign({ op }, query)).toString();
  const req = {
    method,
    url: `/api/member?${qs}`,
    headers: Object.assign(
      token ? { authorization: `Bearer ${token}` } : {},
      body ? { "content-type": "application/json" } : {},
      headers
    ),
  };
  // The handler reads the body as an async iterable of chunks.
  req[Symbol.asyncIterator] = async function* () {
    if (body) yield Buffer.from(JSON.stringify(body));
  };

  const res = makeRes();
  try {
    await handler(req, res);
  } finally {
    globalThis.fetch = realFetch;
  }
  return { res, upstream: calls[0] || null, calls };
}

// ── the allowlist ──────────────────────────────────────────────────────────

{
  const { res, calls } = await call("adminMembers");
  check("an operation not on the allowlist is refused", res.statusCode === 400, `got ${res.statusCode}`);
  check("a refused operation never reaches the backend", calls.length === 0);
}

{
  const { res, calls } = await call("../../admin/users");
  check("a path-shaped operation name is refused", res.statusCode === 400);
  check("a path-shaped name never reaches the backend", calls.length === 0);
}

// ── authentication ─────────────────────────────────────────────────────────

{
  const { res, calls } = await call("dashboard");
  check("a data operation without a token is refused", res.statusCode === 401);
  check("the refusal is labelled for the client", res.body.code === "NO_TOKEN");
  check("an unauthenticated data read never reaches the backend", calls.length === 0);
}

{
  const req = { method: "POST", url: "/api/member?op=dashboard", headers: { authorization: "Basic abc" } };
  req[Symbol.asyncIterator] = async function* () {};
  const res = makeRes();
  await handler(req, res);
  check("a non-Bearer Authorization scheme is refused", res.statusCode === 401);
}

{
  const { upstream } = await call("dashboard", { token: "member.jwt.here" });
  check("the member's token is forwarded with its scheme", upstream.init.headers.Authorization === "Bearer member.jwt.here");
  check("the request is marked as the web surface", upstream.init.headers["X-Surface"] === "web");
  check("the request goes to the documented path", upstream.url === `${BACKEND}/api/v1/user/dashboard`);
}

{
  const { upstream } = await call("login", { body: { email: "a@b.co", password: "x" } });
  check("login is allowed without a token", upstream !== null);
  check("login sends no Authorization header", !("Authorization" in upstream.init.headers));
  check("login posts the credentials as JSON", upstream.init.body === JSON.stringify({ email: "a@b.co", password: "x" }));
}

// ── parameter handling ─────────────────────────────────────────────────────

{
  const { upstream } = await call("transactions", { token: "t.k.n", query: { limit: "10", evil: "1" } });
  check("an allowed query parameter is passed through", upstream.url.includes("limit=10"));
  check("an undocumented query parameter is dropped", !upstream.url.includes("evil"));
}

{
  const { upstream } = await call("statement", { token: "t.k.n", query: { from: "2026-01-01", to: "2026-02-01" } });
  check("the statement accepts a date range", upstream.url.includes("from=2026-01-01") && upstream.url.includes("to=2026-02-01"));
}

{
  // A caller must not be able to steer the request to another host by sending
  // their own Host or X-Forwarded-* headers.
  const { upstream } = await call("dashboard", { token: "t.k.n", headers: { host: "evil.test", "x-forwarded-host": "evil.test" } });
  check("client headers cannot redirect the upstream call", upstream.url.startsWith(BACKEND));
}

// ── method and body limits ─────────────────────────────────────────────────

{
  const { res } = await call("dashboard", { method: "GET", token: "t.k.n" });
  check("only POST is accepted", res.statusCode === 405);
}

{
  const big = { pad: "x".repeat(5000) };
  const { res } = await call("login", { body: big });
  check("an oversized body is refused", res.statusCode === 413);
}

// ── response handling ──────────────────────────────────────────────────────

{
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: false, status: 401,
    text: async () => JSON.stringify({ error: "Invalid email or password" }),
  });
  const req = { method: "POST", url: "/api/member?op=login", headers: {} };
  req[Symbol.asyncIterator] = async function* () {};
  const res = makeRes();
  await handler(req, res);
  globalThis.fetch = realFetch;
  check("a backend error status is passed through", res.statusCode === 401);
  check("the backend's message reaches the member", res.body.error === "Invalid email or password");
  check("member responses are never cached", String(res.headers["Cache-Control"]).includes("no-store"));
}

{
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: false, status: 403,
    text: async () => JSON.stringify({ error: "Please verify your email", code: "EMAIL_NOT_VERIFIED" }),
  });
  const req = { method: "POST", url: "/api/member?op=login", headers: {} };
  req[Symbol.asyncIterator] = async function* () {};
  const res = makeRes();
  await handler(req, res);
  globalThis.fetch = realFetch;
  check("a documented error code survives the proxy", res.body.code === "EMAIL_NOT_VERIFIED");
}

{
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => "<html>gateway</html>" });
  const req = { method: "POST", url: "/api/member?op=login", headers: {} };
  req[Symbol.asyncIterator] = async function* () {};
  const res = makeRes();
  await handler(req, res);
  globalThis.fetch = realFetch;
  check("a non-JSON upstream body becomes a clean 502", res.statusCode === 502);
  check("the upstream body is not echoed to the browser", !JSON.stringify(res.body).includes("gateway"));
}

{
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("ECONNREFUSED"); };
  const req = { method: "POST", url: "/api/member?op=login", headers: {} };
  req[Symbol.asyncIterator] = async function* () {};
  const res = makeRes();
  await handler(req, res);
  globalThis.fetch = realFetch;
  check("an unreachable backend is a 502, not a crash", res.statusCode === 502);
  check("the internal error is not leaked", !JSON.stringify(res.body).includes("ECONNREFUSED"));
}

// ── the statement PDF ──────────────────────────────────────────────────────

{
  const pdf = Buffer.from("%PDF-1.7\nstatement", "latin1");
  const realFetch = globalThis.fetch;
  let seen;
  globalThis.fetch = async (url, init) => {
    seen = { url, init };
    return { ok: true, status: 200, arrayBuffer: async () => pdf };
  };
  const req = { method: "POST", url: "/api/member?op=statementPdf&from=2026-11-01&to=2026-11-30&type=loans", headers: { authorization: "Bearer t.k.n" } };
  req[Symbol.asyncIterator] = async function* () {};
  const res = makeRes();
  await handler(req, res);
  globalThis.fetch = realFetch;

  check("the PDF is returned as a PDF", res.headers["Content-Type"] === "application/pdf");
  check("the PDF is offered as a download", String(res.headers["Content-Disposition"]).startsWith("attachment"));
  check("the PDF bytes are passed through unchanged", Buffer.isBuffer(res.raw) && res.raw.equals(pdf));
  check("the length is declared", res.headers["Content-Length"] === String(pdf.length));
  check("a member's statement is never cached", String(res.headers["Cache-Control"]).includes("no-store"));
  check("the period reaches the backend", seen.url.includes("from=2026-11-01") && seen.url.includes("to=2026-11-30"));
  check("the statement type reaches the backend", seen.url.includes("type=loans"));
  check("the member's token is forwarded, not exposed", seen.init.headers.Authorization === "Bearer t.k.n");
}

{
  // The filename is chosen by the proxy, so nothing from the backend can set it.
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true, status: 200, arrayBuffer: async () => Buffer.from("%PDF-1.7", "latin1"),
    headers: new Map([["content-disposition", 'attachment; filename="../../etc/passwd"']]),
  });
  const req = { method: "POST", url: "/api/member?op=statementPdf", headers: { authorization: "Bearer t.k.n" } };
  req[Symbol.asyncIterator] = async function* () {};
  const res = makeRes();
  await handler(req, res);
  globalThis.fetch = realFetch;
  check("the download filename cannot be steered by upstream", !String(res.headers["Content-Disposition"]).includes("passwd"));
}

{
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: false, status: 404,
    text: async () => JSON.stringify({ error: "No transactions found" }),
  });
  const req = { method: "POST", url: "/api/member?op=statementPdf", headers: { authorization: "Bearer t.k.n" } };
  req[Symbol.asyncIterator] = async function* () {};
  const res = makeRes();
  await handler(req, res);
  globalThis.fetch = realFetch;
  check("a failed PDF build is reported as JSON, not a broken download", res.statusCode === 404 && res.body.error === "No transactions found");
}

{
  const { res } = await call("statementPdf", { query: {} });
  check("the statement PDF requires a token", res.statusCode === 401);
}

{
  const { upstream } = await call("statementPdf", { token: "t.k.n", query: { evil: "1" } });
  check("undocumented query parameters are dropped from the PDF request", !upstream.url.includes("evil"));
}

console.log(failures === 0 ? "\nmember proxy: all checks passed" : `\nmember proxy: ${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
