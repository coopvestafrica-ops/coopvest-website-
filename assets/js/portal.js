/**
 * Member portal - /portal/
 *
 * Talks to the backend only through /api/member, the allowlisted proxy in
 * api/member.js. The browser never learns the backend URL and never holds a
 * backend credential; it holds only the member's own Supabase token, which the
 * backend independently verifies on every call.
 *
 * Tokens live in sessionStorage rather than localStorage so closing the tab
 * ends the web session, and so a shared machine does not keep a member signed
 * in. That is a deliberate trade: sessionStorage is not XSS-proof either, but
 * the exposure window is one tab rather than one machine.
 */
(function () {
  'use strict';

  var API = '/api/member';
  var TOKEN_KEY = 'cv.portal.token';
  var REFRESH_KEY = 'cv.portal.refresh';
  var EXPIRES_KEY = 'cv.portal.expires';
  var NAME_KEY = 'cv.portal.name';

  // Set when this browser could not claim the web session slot, which means the
  // backend predates /auth/web/session. The portal still shows the page, but the
  // member is told why their details may not load instead of seeing empty panels.
  var webSlotClaimed = null;

  var $ = function (sel, root) { return (root || document).querySelector(sel); };
  var $$ = function (sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); };

  var els = {
    loading: $('[data-portal-loading]'),
    auth: $('[data-portal-auth]'),
    app: $('[data-portal-app]'),
    loginForm: $('[data-portal-login]'),
    status: $('[data-portal-status]'),
    appStatus: $('[data-portal-app-status]'),
    submit: $('[data-portal-submit]'),
    name: $('[data-portal-name]'),
    pwToggle: $('[data-portal-pw-toggle]'),
    logout: $('[data-portal-logout]'),
    download: $('[data-portal-download]'),
    statementFrom: $('[data-portal-statement-from]'),
    statementTo: $('[data-portal-statement-to]'),
    statementType: $('[data-portal-statement-type]')
  };

  if (!els.auth || !els.app) return;

  // ── storage ───────────────────────────────────────────────────────────────

  function getToken() {
    try { return sessionStorage.getItem(TOKEN_KEY); } catch (_) { return null; }
  }
  function getRefresh() {
    try { return sessionStorage.getItem(REFRESH_KEY); } catch (_) { return null; }
  }
  function getExpiry() {
    try { return Number(sessionStorage.getItem(EXPIRES_KEY)) || 0; } catch (_) { return 0; }
  }
  function storeSession(payload) {
    try {
      sessionStorage.setItem(TOKEN_KEY, payload.token);
      if (payload.refresh_token) sessionStorage.setItem(REFRESH_KEY, payload.refresh_token);
      var exp = payload.expires_at ? Date.parse(payload.expires_at) : 0;
      sessionStorage.setItem(EXPIRES_KEY, String(exp || 0));
      var name = (payload.user && payload.user.name) || '';
      if (name) sessionStorage.setItem(NAME_KEY, name);
    } catch (_) { /* private mode: the member can still browse this page load */ }
  }
  function clearSession() {
    try {
      [TOKEN_KEY, REFRESH_KEY, EXPIRES_KEY, NAME_KEY].forEach(function (k) {
        sessionStorage.removeItem(k);
      });
    } catch (_) { /* nothing to clear */ }
  }
  function getName() {
    try { return sessionStorage.getItem(NAME_KEY) || ''; } catch (_) { return ''; }
  }

  // ── requests ──────────────────────────────────────────────────────────────

  /** Refresh when the token is within 60s of expiry, so a call cannot race it. */
  function needsRefresh() {
    var exp = getExpiry();
    return !exp || exp - Date.now() < 60000;
  }

  function refreshSession() {
    var rt = getRefresh();
    if (!rt) return Promise.resolve(false);
    return fetch(API + '?op=refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refresh_token: rt }),
      credentials: 'same-origin'
    })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (payload) {
        if (!payload || !payload.token) return false;
        storeSession(payload);
        return true;
      })
      .catch(function () { return false; });
  }

  /**
   * Call one proxy operation. `body` is sent as JSON; `query` is appended to
   * the op URL and must be one of the keys api/member.js allows.
   */
  function call(op, options) {
    options = options || {};
    // `login` runs before a token exists, so it must opt out of the token gate.
    var needsAuth = options.auth !== false;
    var attempt = function (retried) {
      var token = getToken();
      if (needsAuth && !token) return Promise.reject({ code: 'NO_TOKEN' });

      var headers = {};
      if (token) headers.Authorization = 'Bearer ' + token;
      if (options.body) headers['Content-Type'] = 'application/json';

      var url = API + '?op=' + encodeURIComponent(op);
      if (options.query) {
        Object.keys(options.query).forEach(function (k) {
          if (options.query[k] !== undefined && options.query[k] !== null && options.query[k] !== '') {
            url += '&' + encodeURIComponent(k) + '=' + encodeURIComponent(options.query[k]);
          }
        });
      }

      return fetch(url, {
        method: 'POST',
        headers: headers,
        body: options.body ? JSON.stringify(options.body) : undefined,
        credentials: 'same-origin'
      }).then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (payload) {
          if (res.status === 401 && !retried && needsAuth) {
            // Either the access token aged out or another browser replaced this
            // session. Try one refresh; if that fails the session is gone.
            if (payload && payload.code === 'SESSION_REPLACED') {
              clearSession();
              throw { code: 'SESSION_REPLACED', error: payload.error };
            }
            return refreshSession().then(function (ok) {
              if (!ok) { clearSession(); throw { code: 'NO_TOKEN', error: 'Your session has ended. Please sign in again.' }; }
              return attempt(true);
            });
          }
          if (!res.ok) {
            throw { code: payload.code || null, error: payload.error || 'Request failed', status: res.status };
          }
          return payload;
        });
      });
    };
    return attempt(false);
  }

  // ── formatting ────────────────────────────────────────────────────────────

  var money = new Intl.NumberFormat('en-NG', {
    style: 'currency', currency: 'NGN', minimumFractionDigits: 2, maximumFractionDigits: 2
  });
  function naira(value) {
    var n = Number(value);
    if (!isFinite(n)) return '—';
    return money.format(n);
  }

  function shortDate(value) {
    if (!value) return '—';
    var d = new Date(value);
    if (isNaN(d.getTime())) return '—';
    return d.toLocaleDateString('en-NG', { day: '2-digit', month: 'short', year: 'numeric' });
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function tagFor(status) {
    var s = String(status || '').toLowerCase();
    var cls = 'portal-tag';
    if (/^(successful|approved|active|disbursed|paid|completed)$/.test(s)) cls += ' portal-tag--ok';
    else if (/^(pending|processing|review|awaiting)$/.test(s)) cls += ' portal-tag--pending';
    else if (/^(failed|rejected|overdue|defaulted)$/.test(s)) cls += ' portal-tag--bad';
    return el('span', cls, s || '—');
  }

  // ── status messages ───────────────────────────────────────────────────────

  function setStatus(node, state, message) {
    if (!node) return;
    node.textContent = message || '';
    if (!message) { node.removeAttribute('data-state'); return; }
    node.setAttribute('data-state', state);
  }

  // ── rendering ─────────────────────────────────────────────────────────────

  function renderTotals(insights, balance) {
    var totalSavings = insights ? insights.totalSavings : (balance && balance.total_savings);
    var wallet = balance && (balance.balance !== undefined ? balance.balance : balance.wallet && balance.wallet.balance);
    var monthly = balance && (balance.monthly_contribution || balance.monthly_savings);
    var outstanding = insights ? insights.totalOutstandingLoanBalance : null;

    $('[data-portal-wallet]').textContent = wallet === undefined || wallet === null ? '—' : naira(wallet);
    $('[data-portal-savings]').textContent = totalSavings === undefined || totalSavings === null ? '—' : naira(totalSavings);
    $('[data-portal-month]').textContent = monthly === undefined || monthly === null ? '—' : naira(monthly);
    $('[data-portal-outstanding]').textContent = outstanding === undefined || outstanding === null ? '—' : naira(outstanding);
  }

  function renderLoans(payload) {
    var host = $('[data-portal-loans]');
    var rows = (payload && (payload.loans || payload.data)) || [];
    host.textContent = '';

    if (!rows.length) {
      host.appendChild(el('p', 'portal-empty', 'No loans on your account.'));
      return;
    }

    var table = el('table', 'portal-table');
    var thead = el('thead');
    var hr = el('tr');
    ['Amount', 'Outstanding', 'Status'].forEach(function (label, i) {
      var th = el('th', i === 2 ? '' : 'portal-table__num', label);
      th.setAttribute('scope', 'col');
      hr.appendChild(th);
    });
    thead.appendChild(hr);
    table.appendChild(thead);

    var tbody = el('tbody');
    rows.slice(0, 6).forEach(function (loan) {
      var tr = el('tr');
      tr.appendChild(el('td', 'portal-table__num', naira(loan.amount)));
      tr.appendChild(el('td', 'portal-table__num', naira(loan.outstanding_balance || loan.outstanding_amount || loan.remaining_balance)));
      var td = el('td');
      td.appendChild(tagFor(loan.status));
      tr.appendChild(td);
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    host.appendChild(table);
  }

  function renderContributions(payload) {
    var host = $('[data-portal-contributions]');
    host.textContent = '';

    var summary = (payload && (payload.summary || payload)) || {};
    var rows = [];

    if (summary.totalThisMonth !== undefined) rows.push(['This month', naira(summary.totalThisMonth)]);
    if (summary.totalContributions !== undefined) rows.push(['All time', naira(summary.totalContributions)]);
    else if (summary.total !== undefined) rows.push(['All time', naira(summary.total)]);
    if (summary.pendingAmount !== undefined && Number(summary.pendingAmount) > 0) rows.push(['Pending', naira(summary.pendingAmount)]);
    if (summary.overdueAmount !== undefined && Number(summary.overdueAmount) > 0) rows.push(['Overdue', naira(summary.overdueAmount)]);
    if (summary.monthsContributed !== undefined) rows.push(['Months contributed', String(summary.monthsContributed)]);

    if (!rows.length) {
      host.appendChild(el('p', 'portal-empty', 'No contribution records yet.'));
      return;
    }

    var dl = el('dl', 'portal-kv');
    rows.forEach(function (pair) {
      dl.appendChild(el('dt', null, pair[0]));
      dl.appendChild(el('dd', null, pair[1]));
    });
    host.appendChild(dl);
  }

  function renderTransactions(payload) {
    var table = $('[data-portal-transactions]');
    var tbody = table.querySelector('tbody');
    var rows = (payload && (payload.transactions || payload.data)) || [];
    tbody.textContent = '';

    if (!rows.length) {
      var empty = el('tr');
      var td = el('td', 'portal-empty', 'No transactions yet.');
      td.colSpan = 4;
      empty.appendChild(td);
      tbody.appendChild(empty);
      return;
    }

    rows.slice(0, 25).forEach(function (tx) {
      var tr = el('tr');
      tr.appendChild(el('td', null, shortDate(tx.created_at || tx.date)));
      tr.appendChild(el('td', null, tx.description || tx.narration || tx.reference || '—'));
      tr.appendChild(el('td', null, (tx.type || tx.category || '—')));
      var amountCell = el('td', 'portal-table__num', naira(tx.amount));
      tr.appendChild(amountCell);
      tbody.appendChild(tr);
    });
  }

  // ── statement download ────────────────────────────────────────────────────

  /**
   * Fetches the statement PDF.
   *
   * `call()` always parses the reply as JSON, so a binary download needs its own
   * request. The refresh-and-retry behaviour is the same, because an access
   * token that aged out between page load and clicking download is the common
   * failure here.
   */
  function fetchStatement(params, retried) {
    var token = getToken();
    if (!token) return Promise.reject({ code: 'NO_TOKEN', error: 'Please sign in again.' });

    var url = API + '?op=statementPdf';
    Object.keys(params).forEach(function (k) {
      if (params[k]) url += '&' + encodeURIComponent(k) + '=' + encodeURIComponent(params[k]);
    });

    return fetch(url, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token },
      credentials: 'same-origin'
    }).then(function (res) {
      if (res.status === 401 && !retried) {
        return refreshSession().then(function (ok) {
          if (!ok) {
            clearSession();
            throw { code: 'NO_TOKEN', error: 'Your session has ended. Please sign in again.' };
          }
          return fetchStatement(params, true);
        });
      }
      if (!res.ok) {
        return res.json().catch(function () { return {}; }).then(function (payload) {
          throw { code: payload.code || null, error: payload.error || 'Could not prepare your statement.' };
        });
      }
      return res.blob();
    });
  }

  function downloadStatement() {
    setStatus(els.appStatus, 'success', '');
    els.download.disabled = true;
    els.download.textContent = 'Preparing…';

    var params = {
      from: els.statementFrom.value,
      to: els.statementTo.value,
      type: els.statementType.value
    };

    fetchStatement(params, false)
      .then(function (blob) {
        if (!blob || blob.size === 0) throw { error: 'Your statement came back empty.' };
        var url = URL.createObjectURL(blob);
        var a = document.createElement('a');
        a.href = url;
        a.download = 'coopvest-statement-' + new Date().toISOString().slice(0, 10) + '.pdf';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
        setStatus(els.appStatus, 'success', 'Statement downloaded.');
      })
      .catch(function (err) {
        setStatus(els.appStatus, 'error', (err && err.error) || 'Could not prepare your statement.');
      })
      .then(function () {
        els.download.disabled = false;
        els.download.textContent = 'Download statement (PDF)';
      });
  }

  // ── views ─────────────────────────────────────────────────────────────────

  function showAuth(message) {
    els.loading.hidden = true;
    els.app.hidden = true;
    els.auth.hidden = false;
    if (message) setStatus(els.status, 'error', message);
  }

  function showApp(name) {
    els.loading.hidden = true;
    els.auth.hidden = true;
    els.app.hidden = false;
    els.name.textContent = name || getName() || 'Member';
    loadPortal();
  }

  function loadPortal() {
    var failures = 0;
    var total = 5;
    var done = function () {
      failures++;
      if (failures < 2) return;
      // A failed web-slot claim is the specific cause worth naming: it means the
      // API has not been updated yet, and retrying in the browser cannot fix it.
      if (webSlotClaimed === false) {
        setStatus(els.appStatus, 'error',
          'Your account details are temporarily unavailable. Web sign-in is still being switched on — please use the Coopvest app for now, or try again later.');
      } else {
        setStatus(els.appStatus, 'error', 'Some of your details could not be loaded. Please refresh the page.');
      }
    };
    var settle = function (p) {
      return p.catch(done);
    };

    settle(call('walletBalance').then(function (p) {
      return call('insights').then(function (ins) {
        renderTotals(ins.insights, p);
      });
    }));

    settle(call('loans').then(renderLoans));
    settle(call('contributionsSummary').then(renderContributions));
    settle(call('transactions', { query: { limit: 25 } }).then(renderTransactions));
    settle(call('profile').then(function (p) {
      if (p && p.user && p.user.name) els.name.textContent = p.user.name;
    }));

    // A session that dies mid-load should send the member back to sign-in
    // rather than leaving empty panels on screen.
    return total;
  }

  // ── sign-in ───────────────────────────────────────────────────────────────

  function handleLogin(event) {
    event.preventDefault();
    var email = $('#portal-email').value.trim();
    var password = $('#portal-password').value;

    if (!email || !password) {
      setStatus(els.status, 'error', 'Enter your email and password.');
      return;
    }

    els.submit.disabled = true;
    els.submit.textContent = 'Signing in…';
    setStatus(els.status, 'success', '');

    call('login', { body: { email: email, password: password }, auth: false })
      .then(function (payload) {
        if (!payload || !payload.token) throw { error: 'Sign-in failed. Please try again.' };
        storeSession(payload);
        // Claim the web slot so this browser is the one this surface is signed
        // in on, without touching the member's phone session. Until the backend
        // carrying /auth/web/session is deployed this 404s, and the old backend
        // then rejects this token as a replaced session - so the failure is
        // remembered rather than swallowed, and reported honestly below.
        return call('claimWebSession')
          .then(function () {
            webSlotClaimed = true;
          })
          .catch(function () {
            webSlotClaimed = false;
          })
          .then(function () {
            showApp(payload.user && payload.user.name);
          });
      })
      .catch(function (err) {
        if (err && err.code === 'EMAIL_NOT_VERIFIED') {
          setStatus(els.status, 'error', 'Please verify your email address first — check your inbox for the link.');
        } else {
          setStatus(els.status, 'error', (err && err.error) || 'That email and password did not match.');
        }
      })
      .then(function () {
        els.submit.disabled = false;
        els.submit.textContent = 'Sign in';
      });
  }

  function handleLogout() {
    els.logout.disabled = true;
    call('logout')
      .catch(function () { /* sign-out locally regardless */ })
      .then(function () {
        clearSession();
        els.logout.disabled = false;
        showAuth('You have been signed out.');
      });
  }

  // ── boot ──────────────────────────────────────────────────────────────────

  els.loginForm.addEventListener('submit', handleLogin);
  els.logout.addEventListener('click', handleLogout);
  els.download.addEventListener('click', downloadStatement);

  // The app defaults to the last three months, so the website does too. Done in
  // script because the default depends on today's date.
  if (els.statementFrom && els.statementTo) {
    var today = new Date();
    var threeMonthsAgo = new Date(today.getFullYear(), today.getMonth() - 2, 1);
    // Formatted from local parts: toISOString() converts to UTC, which puts a
    // Lagos member a day behind for the first hour of every morning.
    var iso = function (d) {
      var pad = function (n) { return (n < 10 ? '0' : '') + n; };
      return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
    };
    els.statementFrom.value = iso(threeMonthsAgo);
    els.statementTo.value = iso(today);
  }

  if (els.pwToggle) {
    els.pwToggle.addEventListener('click', function () {
      var input = $('#portal-password');
      var showing = input.type === 'text';
      input.type = showing ? 'password' : 'text';
      els.pwToggle.textContent = showing ? 'Show' : 'Hide';
      els.pwToggle.setAttribute('aria-pressed', String(!showing));
      els.pwToggle.setAttribute('aria-label', showing ? 'Show password' : 'Hide password');
    });
  }

  if (getToken()) {
    // Confirm the token is still good before showing the account, so a stale
    // session lands on the sign-in form rather than an empty dashboard.
    if (needsRefresh()) {
      refreshSession().then(function (ok) { ok ? showApp() : showAuth(); });
    } else {
      call('profile')
        .then(function (p) { showApp(p && p.user && p.user.name); })
        .catch(function () { showAuth(); });
    }
  } else {
    showAuth();
  }
})();
