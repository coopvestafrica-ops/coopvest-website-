// Local smoke test for the APK download handler. Not part of the deployment.
// Copies api/download.js to .mjs so it can be imported without a package.json
// rewrite, then drives it with stub req/res objects. The GitHub API is stubbed
// so the test does not depend on network state or the current release contents.
//
// The release lives in a private repository, so the handler cannot hand the
// browser an asset URL: that 404s for a signed-out visitor. It resolves the
// asset id and asks GitHub for a signed, time-limited URL instead. These cases
// pin that two-step behaviour, because the previous single-step version passed
// every test here while being broken for every real visitor.
import { readFileSync, writeFileSync, rmSync } from "node:fs";
import { pathToFileURL } from "node:url";

const TMP = new URL("./.download_under_test.mjs", import.meta.url);
writeFileSync(TMP, readFileSync(new URL("../api/download.js", import.meta.url), "utf8"));

// The handler caches the resolved asset in module state, which is what we want
// in production. To exercise the cold-start and failure paths here we import a
// fresh instance of the same file per case by varying the URL query.
let loadCount = 0;
async function freshHandler() {
  const url = pathToFileURL(TMP.pathname).href + `?case=${++loadCount}`;
  return (await import(url)).default;
}

const handler = await freshHandler();

let failures = 0;
function check(label, condition, detail) {
  console.log(`${condition ? "PASS" : "FAIL"}  ${label}${condition ? "" : `  -> ${JSON.stringify(detail)}`}`);
  if (!condition) failures += 1;
}

function makeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    ended: false,
    setHeader(k, v) { this.headers[k] = v; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
    end() { this.ended = true; return this; },
  };
}

async function call({ method = "GET" } = {}, fn = handler) {
  const res = makeRes();
  await fn({ method, headers: {} }, res);
  return res;
}

// Capture the real fetch so we can stub and restore it.
const realFetch = globalThis.fetch;

const SIGNED =
  "https://release-assets.githubusercontent.com/github-production-release-asset/1/2?X-Amz-Signature=abc";
const ASSET_ID = 864672922;

/**
 * Stub the two GitHub calls the handler makes: the releases list (to find the
 * asset id) and the asset endpoint (to obtain the signed URL).
 *
 * `location: null` simulates the asset endpoint answering without a redirect,
 * which is what a missing token looks like in production.
 */
function stubGitHub(releases, { assetStatus = 302, location = SIGNED } = {}) {
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes("/releases/assets/")) {
      const headers = new Map();
      if (location) headers.set("location", location);
      return {
        ok: assetStatus < 400,
        status: assetStatus,
        headers: { get: (k) => headers.get(k.toLowerCase()) ?? null },
        json: async () => ({}),
      };
    }
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => releases };
  };
  return calls;
}

const withApk = (name = "Coopvest-Africa.apk") => [
  { draft: false, assets: [{ id: ASSET_ID, name }] },
];

// 1. The workflow's own asset name resolves, and the visitor is sent to the
//    signed URL rather than the private asset URL.
let calls = stubGitHub(withApk());
let r = await call();
check("resolves the workflow asset name", r.statusCode === 302 && r.headers.Location === SIGNED, {
  code: r.statusCode, loc: r.headers.Location,
});
check("never redirects to the private asset URL",
  !/github\.com\/.*\/releases\/download/.test(r.headers.Location || ""), r.headers.Location);

// 2. The asset name from a tag-push release must also resolve, because that is
//    the mismatch that broke the button originally.
stubGitHub(withApk("app-release.apk"));
r = await call();
check("resolves the tag-push asset name too", r.statusCode === 302 && r.headers.Location === SIGNED, {
  code: r.statusCode, loc: r.headers.Location,
});

// 3. Drafts are skipped
stubGitHub([
  { draft: true, assets: [{ id: 1, name: "app-release.apk" }] },
  { draft: false, assets: [{ id: ASSET_ID, name: "app-release.apk" }] },
]);
r = await call();
check("skips draft releases", r.statusCode === 302 && r.headers.Location === SIGNED, r.headers.Location);

// 4. The signed URL is obtained by asset id, which is the call that works for a
//    private repository where the browser_download_url does not.
calls = stubGitHub(withApk());
r = await call({}, await freshHandler());
check("requests the signed URL by asset id",
  calls.some((u) => u.includes(`/releases/assets/${ASSET_ID}`)), calls);

// 5. A release with no APK falls back to our own download page, not GitHub's
//    releases page, which 404s for a signed-out visitor.
stubGitHub([{ draft: false, assets: [{ id: 2, name: "notes.txt" }] }]);
r = await call({}, await freshHandler());
check("no APK -> redirect to our download page",
  r.statusCode === 302 && r.headers.Location === "/download/?apk=unavailable", r.headers.Location);

// 6. API failure also falls back cleanly
globalThis.fetch = async () => ({ ok: false, status: 403, json: async () => ({}) });
r = await call({}, await freshHandler());
check("GitHub API error -> redirect to our download page",
  r.statusCode === 302 && r.headers.Location === "/download/?apk=unavailable", r.headers.Location);

// 6b. A thrown fetch (DNS/network failure) must not 500 either
globalThis.fetch = async () => { throw new Error("ENOTFOUND api.github.com"); };
r = await call({}, await freshHandler());
check("network failure -> redirect to our download page",
  r.statusCode === 302 && r.headers.Location === "/download/?apk=unavailable", r.headers.Location);

// 6c. The asset endpoint answering without a redirect must not produce an empty
//     Location, which the browser would treat as a malformed response.
stubGitHub(withApk(), { assetStatus: 404, location: null });
r = await call({}, await freshHandler());
check("asset endpoint without a redirect -> our download page",
  r.statusCode === 302 && r.headers.Location === "/download/?apk=unavailable", r.headers.Location);

// 7. Non-GET/HEAD is rejected
globalThis.fetch = realFetch;
r = await call({ method: "POST" });
check("POST -> 405", r.statusCode === 405, { code: r.statusCode });

// 8. The redirect must not be cached: the signed URL expires within minutes, so
//    a cached copy would hand the next visitor a dead link.
stubGitHub(withApk());
r = await call({}, await freshHandler());
check("response is not cached", /no-store/.test(r.headers["Cache-Control"] || ""), r.headers["Cache-Control"]);
check("only the Location header is needed to download",
  !r.body && typeof r.headers.Location === "string" && r.headers.Location.startsWith("https://"),
  r.headers.Location);

// 9. A second call within the cache window reuses the resolved asset but must
//    still ask for a fresh signed URL, since the previous one may have expired.
calls = stubGitHub(withApk());
const cached = await freshHandler();
await call({}, cached);
await call({}, cached);
const listCalls = calls.filter((u) => u.includes("/releases?")).length;
const assetCalls = calls.filter((u) => u.includes("/releases/assets/")).length;
check("repeat call reuses the resolved asset", listCalls === 1, { listCalls });
check("repeat call still signs a fresh URL", assetCalls === 2, { assetCalls });

globalThis.fetch = realFetch;
rmSync(TMP, { force: true });
console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
