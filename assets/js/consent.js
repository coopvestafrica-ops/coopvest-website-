/* ==========================================================================
   Coopvest Africa - consent gate

   Nothing third-party may load, and no tracking storage may be written, until
   the visitor has actively accepted. This file must stay dependency-free and
   is loaded synchronously in <head> ahead of every other script, so that it is
   defined before any page code could ask it for a script.

   Usage for anything that would contact another origin or profile the visitor:

     CoopvestConsent.loadScript("https://example.com/analytics.js", "analytics");

   If the category has not been granted the call does nothing and returns
   false. Once granted it inserts the tag, so a page that calls it on load and
   then again after a later acceptance will only ever load the script once.

   Markup form for tags that must never be fetched before consent:

     <script type="text/plain" data-consent="analytics" data-src="..."></script>

   A plain <script src> is fetched by the browser the moment it is parsed, with
   no chance for script to intervene, which is why gated tags must not use it.
   The type is something the browser will not execute, and activateGated()
   promotes it after consent.

   Categories: "analytics" and "marketing". Both default to denied.
   ========================================================================== */
(function () {
  "use strict";

  var KEY = "coopvest-consent-v1";
  var CATEGORIES = ["analytics", "marketing"];

  /* Deny by default, and treat an unreadable or unrecognised record as no
     decision at all. Reading a corrupt value must never be read as permission. */
  function read() {
    var raw;
    try {
      raw = window.localStorage.getItem(KEY);
    } catch (err) {
      return null;
    }
    if (!raw) return null;
    var parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      return null;
    }
    if (!parsed || parsed.v !== 1) return null;
    /* Each category must be a real boolean. A truthy string or number is not a
       decision, and accepting one here would leave `has()` denying while the
       banner stayed hidden, so the visitor could never be asked again. */
    var decision = {};
    for (var i = 0; i < CATEGORIES.length; i += 1) {
      if (typeof parsed[CATEGORIES[i]] !== "boolean") return null;
      decision[CATEGORIES[i]] = parsed[CATEGORIES[i]];
    }
    return decision;
  }

  function write(decision) {
    var record = {
      v: 1,
      ts: new Date().toISOString(),
      analytics: decision.analytics === true,
      marketing: decision.marketing === true
    };
    try {
      window.localStorage.setItem(KEY, JSON.stringify(record));
    } catch (err) {
      /* Private mode with storage disabled: the choice holds for this page
         only. Better a visitor is asked again than that the write silently
         turns into permanent consent. */
    }
    return record;
  }

  var listeners = [];
  var loaded = {};

  function current() {
    return read();
  }

  function has(category) {
    var decision = read();
    return Boolean(decision && decision[category] === true);
  }

  function eachTag(selector, fn) {
    var nodes = document.querySelectorAll(selector);
    for (var i = 0; i < nodes.length; i += 1) fn(nodes[i]);
  }

  /* Promote tags that were parked as text/plain. The src is re-attached from
     data-src because a tag with a live src would have been fetched already. */
  function activateGated(category) {
    eachTag('script[type="text/plain"][data-consent="' + category + '"]', function (tag) {
      if (tag.getAttribute("data-src")) {
        tag.setAttribute("src", tag.getAttribute("data-src"));
      }
      tag.setAttribute("type", "text/javascript");
    });
  }

  function activateAllGranted() {
    for (var i = 0; i < CATEGORIES.length; i += 1) {
      if (has(CATEGORIES[i])) activateGated(CATEGORIES[i]);
    }
  }

  function loadScript(src, category) {
    if (!has(category)) return false;
    if (loaded[src]) return false;
    loaded[src] = true;
    var tag = document.createElement("script");
    tag.src = src;
    tag.async = true;
    tag.setAttribute("data-consent-loaded", category);
    document.head.appendChild(tag);
    return true;
  }

  function emit(decision) {
    for (var i = 0; i < listeners.length; i += 1) {
      try {
        listeners[i](decision);
      } catch (err) {
        /* One broken listener must not stop the others, and must not stop the
           banner from closing after a decision has been stored. */
      }
    }
  }

  function commit(decision, banner) {
    var record = write(decision);
    activateAllGranted();
    emit(record);
    if (banner && banner.parentNode) banner.parentNode.removeChild(banner);
  }

  /* ------------------------------------------------------------------ banner */
  function buildBanner() {
    var banner = document.createElement("div");
    banner.className = "consent";
    banner.setAttribute("data-consent-banner", "");
    banner.setAttribute("role", "dialog");
    banner.setAttribute("aria-modal", "false");
    banner.setAttribute("aria-labelledby", "consent-title");
    banner.setAttribute("aria-describedby", "consent-body");

    banner.innerHTML =
      '<div class="consent__inner">' +
      '<div class="consent__copy">' +
      '<h2 class="consent__title" id="consent-title">Cookies and tracking</h2>' +
      '<p class="consent__text" id="consent-body">' +
      "This site loads no advertising, analytics or other third-party scripts " +
      "while you are undecided, and will not load any unless you allow them. " +
      "Choosing &ldquo;Reject&rdquo; leaves the site fully working. " +
      'Read the <a href="/cookies/">cookie policy</a>.' +
      "</p>" +
      "</div>" +
      '<div class="consent__actions">' +
      '<button type="button" class="btn btn--ghost" data-consent-action="reject">Reject non-essential</button>' +
      '<button type="button" class="btn btn--ghost" data-consent-action="prefs" aria-expanded="false" aria-controls="consent-prefs">Choose</button>' +
      '<button type="button" class="btn btn--primary" data-consent-action="accept">Accept all</button>' +
      "</div>" +
      "</div>" +
      '<div class="consent__prefs" id="consent-prefs" hidden>' +
      '<label class="consent__pref">' +
      '<input type="checkbox" data-consent-cat="analytics" checked>' +
      "<span><strong>Analytics</strong> lets us count visits and see which pages are useful, using a privacy-respecting provider.</span>" +
      "</label>" +
      '<label class="consent__pref">' +
      '<input type="checkbox" data-consent-cat="marketing" checked>' +
      "<span><strong>Marketing</strong> lets us measure whether a campaign led to a sign-up.</span>" +
      "</label>" +
      '<p class="consent__note">No analytics or marketing tags are loaded today. These switches decide what would be allowed if we add them.</p>' +
      '<button type="button" class="btn btn--primary" data-consent-action="save">Save my choice</button>' +
      "</div>";

    return banner;
  }

  function bindBanner(banner) {
    var prefs = banner.querySelector("#consent-prefs");

    banner.addEventListener("click", function (event) {
      var button = event.target.closest("[data-consent-action]");
      if (!button) return;
      var action = button.getAttribute("data-consent-action");

      if (action === "accept") {
        commit({ analytics: true, marketing: true }, banner);
        return;
      }
      if (action === "reject") {
        commit({ analytics: false, marketing: false }, banner);
        return;
      }
      if (action === "prefs") {
        var open = prefs.hasAttribute("hidden");
        if (open) prefs.removeAttribute("hidden");
        else prefs.setAttribute("hidden", "");
        button.setAttribute("aria-expanded", String(open));
        return;
      }
      if (action === "save") {
        var decision = {};
        for (var i = 0; i < CATEGORIES.length; i += 1) {
          var box = banner.querySelector('[data-consent-cat="' + CATEGORIES[i] + '"]');
          decision[CATEGORIES[i]] = Boolean(box && box.checked);
        }
        commit(decision, banner);
      }
    });

    /* Nothing is pre-ticked. A checked box that a visitor never saw would be
       consent by inaction, which is not consent. */
    eachTag("[data-consent-cat]", function (box) {
      box.checked = false;
    });
  }

  function showBanner() {
    if (document.querySelector("[data-consent-banner]")) return;
    var banner = buildBanner();
    document.body.appendChild(banner);
    bindBanner(banner);
    /* Move focus to the banner so a keyboard or screen-reader user meets the
       choice rather than tabbing into the page behind it. */
    var first = banner.querySelector("[data-consent-action]");
    if (first) first.focus();
  }

  /* ------------------------------------------------------------------- api */
  window.CoopvestConsent = {
    get: current,
    has: has,
    loadScript: loadScript,
    activateGated: activateGated,
    onChange: function (fn) {
      if (typeof fn === "function") listeners.push(fn);
    },
    /* Exposed so the cookie policy page can offer a way to change a decision
       after the banner has gone. */
    reopen: function () {
      if (!document.body) return;
      showBanner();
    },
    set: function (decision) {
      commit(decision, document.querySelector("[data-consent-banner]"));
    }
  };

  function start() {
    if (!document.body) {
      document.addEventListener("DOMContentLoaded", start, { once: true });
      return;
    }
    if (read()) {
      activateAllGranted();
      return;
    }
    showBanner();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();
