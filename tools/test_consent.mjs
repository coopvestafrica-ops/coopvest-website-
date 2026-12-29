// Behavioural test for the consent gate in assets/js/consent.js.
//
// The point of the gate is a negative: nothing third-party may load before a
// visitor accepts. That is only worth asserting against a real DOM with a real
// document.head, because the failure mode being guarded is a resource being
// requested by the browser, which no pure function can demonstrate. jsdom
// records <script> insertion, so "did anything get attached before consent"
// becomes directly observable.
//
// Every scenario starts from a fresh window: the module keeps an internal
// set of already-loaded URLs, so sharing a window would let one scenario's
// grant leak permission into the next.
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";

const source = readFileSync(new URL("../assets/js/consent.js", import.meta.url), "utf8");
const STORAGE_KEY = "coopvest-consent-v1";

let failures = 0;
function check(label, condition, detail) {
  const line = `${condition ? "PASS" : "FAIL"}  ${label}${condition ? "" : `  -> ${JSON.stringify(detail)}`}`;
  console.log(line);
  if (!condition) failures += 1;
}

function makePage({ storage, markup = "" }) {
  const dom = new JSDOM(
    `<!doctype html><html><head></head><body>${markup}</body></html>`,
    { url: "https://coopvest.africa/", runScripts: "outside-only" }
  );
  const { window } = dom;
  if (storage !== undefined) {
    window.localStorage.setItem(STORAGE_KEY, storage);
  }
  // Consent script is evaluated only after storage is seeded, because it wires
  // its own DOMContentLoaded/readyState handling on load.
  window.eval(source);
  window.document.dispatchEvent(new window.Event("DOMContentLoaded"));
  return window;
}

function consentScripts(window) {
  return Array.from(window.document.querySelectorAll("script[src]")).map((s) => s.getAttribute("src"));
}

function banner(window) {
  return window.document.querySelector("[data-consent-banner]");
}

function click(window, label) {
  const button = window.document.querySelector(`[data-consent-action="${label}"]`);
  button.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
}

// ---------------------------------------------------------------------------
// 1. Nothing is loaded and nothing is granted on a first visit.
// ---------------------------------------------------------------------------
{
  const window = makePage({});
  check("first visit shows the banner", banner(window) !== null, null);
  check("first visit grants no analytics", window.CoopvestConsent.has("analytics") === false, null);
  check("first visit grants no marketing", window.CoopvestConsent.has("marketing") === false, null);
  check(
    "no third-party script is attached on a first visit",
    consentScripts(window).length === 0,
    consentScripts(window)
  );
}

// ---------------------------------------------------------------------------
// 2. loadScript is inert until the category is granted.
// ---------------------------------------------------------------------------
{
  const window = makePage({});
  const inserted = window.CoopvestConsent.loadScript("https://cdn.example.com/a.js", "analytics");
  check("loadScript returns false while denied", inserted === false, inserted);
  check("loadScript attaches nothing while denied", consentScripts(window).length === 0, consentScripts(window));

  // A tag for an ungranted category must also refuse.
  const marketing = window.CoopvestConsent.loadScript("https://cdn.example.com/m.js", "marketing");
  check("a denied category cannot be loaded even if named directly", marketing === false, marketing);
  check("still nothing attached", consentScripts(window).length === 0, consentScripts(window));
}

// ---------------------------------------------------------------------------
// 3. Rejecting records a decision, closes the banner and still loads nothing.
// ---------------------------------------------------------------------------
{
  const window = makePage({});
  click(window, "reject");
  check("rejecting closes the banner", banner(window) === null, null);
  check("rejecting stores a decision", window.localStorage.getItem(STORAGE_KEY) !== null, null);
  check("rejecting leaves analytics denied", window.CoopvestConsent.has("analytics") === false, null);

  const after = window.CoopvestConsent.loadScript("https://cdn.example.com/a.js", "analytics");
  check("nothing can load after an explicit reject", after === false, after);
  check("rejecting attached no script at all", consentScripts(window).length === 0, consentScripts(window));

  const stored = JSON.parse(window.localStorage.getItem(STORAGE_KEY));
  check("the stored record says analytics:false", stored.analytics === false, stored);
}

// ---------------------------------------------------------------------------
// 4. Accepting is what unlocks loading, and only then.
// ---------------------------------------------------------------------------
{
  const window = makePage({});
  check("nothing attached before accept", consentScripts(window).length === 0, consentScripts(window));

  click(window, "accept");
  check("accepting closes the banner", banner(window) === null, null);
  check("accepting grants analytics", window.CoopvestConsent.has("analytics") === true, null);

  const loaded = window.CoopvestConsent.loadScript("https://cdn.example.com/a.js", "analytics");
  check("an accepted category loads", loaded === true, loaded);
  check(
    "the tag is really in the document",
    consentScripts(window).includes("https://cdn.example.com/a.js"),
    consentScripts(window)
  );
}

// ---------------------------------------------------------------------------
// 5. A script is inserted once, not once per call.
// ---------------------------------------------------------------------------
{
  const window = makePage({});
  click(window, "accept");
  const first = window.CoopvestConsent.loadScript("https://cdn.example.com/a.js", "analytics");
  const second = window.CoopvestConsent.loadScript("https://cdn.example.com/a.js", "analytics");
  const copies = consentScripts(window).filter((s) => s === "https://cdn.example.com/a.js").length;
  check("first call inserts", first === true, first);
  check("repeat call is a no-op", second === false, second);
  check("exactly one copy exists", copies === 1, copies);
}

// ---------------------------------------------------------------------------
// 6. Granular choice: analytics without marketing.
// ---------------------------------------------------------------------------
{
  const window = makePage({});
  click(window, "prefs");
  const box = window.document.querySelector('[data-consent-cat="analytics"]');
  box.checked = true;
  click(window, "save");

  check("banner closes after saving", banner(window) === null, null);
  check("analytics granted", window.CoopvestConsent.has("analytics") === true, null);
  check("marketing still denied", window.CoopvestConsent.has("marketing") === false, null);

  const blocked = window.CoopvestConsent.loadScript("https://cdn.example.com/m.js", "marketing");
  check("marketing stays blocked when unselected", blocked === false, blocked);
}

// ---------------------------------------------------------------------------
// 7. Parked markup tags activate only after consent.
// ---------------------------------------------------------------------------
{
  const markup =
    '<script type="text/plain" data-consent="analytics" data-src="https://cdn.example.com/parked.js"></script>';
  const window = makePage({ markup });

  const parked = window.document.querySelector('script[type="text/plain"]');
  check("parked tag is not executable before consent", parked.getAttribute("type") === "text/plain", null);
  check("parked tag has no src before consent", parked.hasAttribute("src") === false, null);
  check(
    "a non-executable type means the browser never fetches it",
    consentScripts(window).length === 0,
    consentScripts(window)
  );

  click(window, "accept");
  const promoted = window.document.querySelector('script[type="text/javascript"]');
  check("parked tag is promoted after consent", promoted !== null, null);
  check(
    "and only then receives its src",
    promoted && promoted.getAttribute("src") === "https://cdn.example.com/parked.js",
    promoted && promoted.getAttribute("src")
  );
}

// ---------------------------------------------------------------------------
// 8. A returning visitor who accepted is not asked again.
// ---------------------------------------------------------------------------
{
  const window = makePage({ storage: JSON.stringify({ v: 1, analytics: true, marketing: false }) });
  check("no banner for a stored accept", banner(window) === null, null);
  check("stored analytics is honoured", window.CoopvestConsent.has("analytics") === true, null);
  check("stored marketing denial is honoured", window.CoopvestConsent.has("marketing") === false, null);
}

// ---------------------------------------------------------------------------
// 9. A corrupt or absent record must never read as permission.
// ---------------------------------------------------------------------------
for (const [label, value] of [
  ["garbage", "not json"],
  ["empty object", "{}"],
  ["wrong version", JSON.stringify({ v: 99, analytics: true })],
  ["string truthiness", JSON.stringify({ v: 1, analytics: "yes" })],
  ["null", "null"],
]) {
  const window = makePage({ storage: value });
  check(`a ${label} record is treated as no decision`, window.CoopvestConsent.has("analytics") === false, value);
  check(`a ${label} record shows the banner`, banner(window) !== null, value);
}

// ---------------------------------------------------------------------------
// 10. The cookie policy button can reopen the banner after a decision.
// ---------------------------------------------------------------------------
{
  const window = makePage({ storage: JSON.stringify({ v: 1, analytics: true, marketing: true }) });
  check("banner hidden when a decision exists", banner(window) === null, null);
  window.CoopvestConsent.reopen();
  check("reopen brings the banner back", banner(window) !== null, null);
  click(window, "reject");
  check("a later reject still closes it", banner(window) === null, null);
  check("a later reject revokes analytics", window.CoopvestConsent.has("analytics") === false, null);
}

// ---------------------------------------------------------------------------
// 11. The shipped pages must actually load the gate.
// ---------------------------------------------------------------------------
{
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  check("the built home page loads consent.js", /<script src="\/assets\/js\/consent\.js/.test(html), null);
  check(
    "consent.js is loaded in the head, before site.js",
    html.indexOf("assets/js/consent.js") < html.indexOf("assets/js/site.js"),
    null
  );
  check("no page requests Google Fonts", html.includes("fonts.googleapis.com") === false, null);
}

console.log(failures === 0 ? "\nAll consent checks passed." : `\n${failures} consent check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
