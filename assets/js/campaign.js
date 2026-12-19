/* ==========================================================================
   Coopvest Africa - campaign attribution
   Progressive enhancement only: the site works identically without this file.

   The in-app partner card links here with utm_* parameters. This script keeps
   those parameters attached while the visitor moves between our own pages, so
   a tap that ends on /portal/ or /contact/ is still credited to the card.

   No cookies, no fingerprinting, no third-party requests: the values are the
   ones the link already carried, held in sessionStorage for the visit only.
   ========================================================================== */
(function () {
  "use strict";

  var STORE_KEY = "coopvest.campaign";
  var PARAMS = ["utm_source", "utm_medium", "utm_campaign", "utm_content"];

  function readParams(search) {
    var found = {};
    var any = false;
    PARAMS.forEach(function (name) {
      var value = new URLSearchParams(search).get(name);
      if (value) {
        found[name] = value;
        any = true;
      }
    });
    return any ? found : null;
  }

  function remember(params) {
    try {
      window.sessionStorage.setItem(STORE_KEY, JSON.stringify(params));
    } catch (e) {
      /* Private mode or storage disabled: attribution is best-effort. */
    }
  }

  function recall() {
    try {
      var raw = window.sessionStorage.getItem(STORE_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (e) {
      return null;
    }
  }

  function decorateLinks(params) {
    var links = document.querySelectorAll('a[href^="/"], a[href^="./"], a[href^="../"]');
    Array.prototype.forEach.call(links, function (link) {
      var url = new URL(link.getAttribute("href"), window.location.href);
      Object.keys(params).forEach(function (name) {
        url.searchParams.set(name, params[name]);
      });
      link.setAttribute("href", url.pathname + url.search + url.hash);
    });
  }

  function report(params) {
    // Vercel Web Analytics exposes window.va once it is enabled; until then
    // this is a no-op rather than an error.
    if (typeof window.va === "function") {
      window.va("event", {
        name: "campaign_visit",
        data: params
      });
    }
  }

  function init() {
    var params = readParams(window.location.search);
    if (params) {
      remember(params);
      report(params);
    } else {
      params = recall();
    }
    if (params) decorateLinks(params);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
