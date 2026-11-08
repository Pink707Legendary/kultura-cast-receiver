/**
 * KULTURA Cast Receiver — error reporting to Sentry (no personal data).
 *
 * This file loads Sentry's official CDN loader (async, after startup; see init) and wraps what we report:
 * uncaught errors (automatic once the SDK loads; before that, buffered here), image load failures, engine stalls,
 * wall-tour problems and "the previous show ended without a clean stop" (lastrun.js). Every report carries the engine
 * diagnostics as they were at the moment of the problem (same object as STATUS.debug), so a failure on someone's TV
 * can be read in Sentry without access to the TV.
 *
 * It also keeps the page's trail: the last TRAIL_LENGTH things the page did ("cmd LOAD_WALL", "wall:stop", ...), in
 * memory, carried in STATUS.debug (the phone keeps the latest), in the run record (lastrun.js) and as Sentry
 * breadcrumbs. A TV that kills the page sends nothing itself; the phone or the next launch then has the trail.
 *
 * Review 2026-11-08 (Astra, Argon, Fable; tasks/2026-11-08-tv-telemetry/): the lazy loader needs forceLoad, nested
 * diagnostics need normalizeDepth, reports snapshot their diagnostics when made, warnings have their own budget so an
 * error always fits, and an error thrown before the loader ran is kept.
 *
 * Privacy: no user ids, emails or names; artwork ids, the TV's model and its user agent only. Addresses lose their
 * query strings. Without the loader (dev.html without ?telemetry=sentry, Jest) reports are only kept in the trail.
 */
(function (root) {
  "use strict";

  /** Public DSN of the KULTURA app's Sentry project. Keep in sync with app/_layout.tsx. */
  var SENTRY_DSN = "https://9d08e7fa3ed69d5a42aa566d0e8cb198@o4510650021904384.ingest.us.sentry.io/4510849713831936";
  /** Sentry's official CDN loader for that DSN's public key. */
  var SENTRY_LOADER_URL = "https://js.sentry-cdn.com/9d08e7fa3ed69d5a42aa566d0e8cb198.min.js";
  /** One page session should never flood Sentry, whatever goes wrong. */
  var MAX_EVENTS_PER_PAGE = 30;
  /** Warnings (image failures, fallbacks...) stop here, so at least 20 of the 30 stay for errors. */
  var MAX_WARNINGS_PER_PAGE = 10;
  /** Reports made before Sentry has loaded are kept (up to this many) and sent once it is ready. */
  var MAX_QUEUED_REPORTS = 20;
  /** The trail: this many most recent steps. */
  var TRAIL_LENGTH = 40;
  /** Nested diagnostics (wall.detail, wall.memory...) are 4-5 levels deep; Sentry's default of 3 flattens them. */
  var NORMALIZE_DEPTH = 8;
  /**
   * receiver.js calls init as its last step. If it never does (it threw while starting), telemetry starts itself
   * this long after this file ran, so that failure still reaches Sentry.
   */
  var SELF_START_MS = 8000;

  var bootAt = Date.now();
  var eventsSent = 0;
  var warningsSent = 0;
  var dropped = 0;
  var reportedOnce = {};
  var sentryReady = false;
  /** The loader script has run: from then on it buffers uncaught errors itself until the SDK is in. */
  var loaderRan = false;
  var initCalled = false;
  var loaderState = "off";
  var environment = "production";
  var queuedReports = [];
  var trailEntries = [];
  var getDiagnostics = function () {
    return {};
  };
  var getTags = function () {
    return {};
  };

  // ─── Helpers ───

  /** An address without its query string or fragment (queries can hold ids we must not send). */
  function withoutQuery(url) {
    return typeof url === "string" ? url.split(/[?#]/)[0] : url;
  }

  /**
   * Which Sentry environment this page is: "development" on a Mac (localhost, file), "test" for the test receiver
   * (the test/ folder of the published pages), else "production".
   */
  function environmentFor(location) {
    if (!location) return "production";
    var host = String(location.hostname || "");
    if (location.protocol === "file:" || host === "localhost" || host === "127.0.0.1" || host === "[::1]" || /\.local$/.test(host)) {
      return "development";
    }
    return /\/test\//.test(String(location.pathname || "")) ? "test" : "production";
  }

  /** index.html opts in with <body data-telemetry="sentry">; dev pages with ?telemetry=sentry in the address. */
  function optedIn() {
    var doc = root.document;
    if (doc && doc.body && doc.body.getAttribute("data-telemetry") === "sentry") return true;
    var search = root.location && root.location.search ? String(root.location.search) : "";
    return /[?&]telemetry=sentry\b/.test(search);
  }

  function safeDiagnostics() {
    try {
      return getDiagnostics();
    } catch (e) {
      return { error: "diagnostics unavailable: " + String(e && e.message || e).slice(0, 120) };
    }
  }

  function safeTags(snapshot) {
    var tags = {};
    try {
      var given = getTags(snapshot) || {};
      for (var key in given) {
        if (given[key] != null && given[key] !== "") tags[key] = String(given[key]).slice(0, 200);
      }
    } catch (e) {
      // Tags are a convenience; the report goes without them.
    }
    return tags;
  }

  /** Small, flat data for the trail: numbers, booleans and short strings only (at most 10 keys). */
  function compactData(data) {
    if (!data || typeof data !== "object") return undefined;
    var out = {};
    var n = 0;
    for (var key in data) {
      if (n >= 10) break;
      var v = data[key];
      if (typeof v === "number") out[key] = Math.round(v * 1000) / 1000;
      else if (typeof v === "boolean" || v === null) out[key] = v;
      else if (typeof v === "string") out[key] = withoutQuery(v).slice(0, 80);
      else continue;
      n++;
    }
    return n ? out : undefined;
  }

  // ─── Sentry ───

  /** Sentry, only once our init has run (before that, reports are queued). */
  function sentry() {
    var s = root.Sentry;
    return sentryReady && s && typeof s.captureMessage === "function" ? s : null;
  }

  function isWarningLevel(level) {
    return level === "warning" || level === "info" || level === "log" || level === "debug";
  }

  /**
   * Send now, or keep for when Sentry is ready. When the queue is full an error takes the place of the oldest
   * queued warning (a burst of image warnings at start must not push out the exception that follows). False when
   * the report is lost.
   */
  function sendOrQueue(report, level, onceKey) {
    var s = sentry();
    if (s) {
      report(s);
      return true;
    }
    var entry = { run: report, warning: isWarningLevel(level), onceKey: onceKey || null };
    if (queuedReports.length < MAX_QUEUED_REPORTS) {
      queuedReports.push(entry);
      return true;
    }
    if (!entry.warning) {
      for (var i = 0; i < queuedReports.length; i++) {
        if (queuedReports[i].warning) {
          // The warning that makes room may be reported again later.
          if (queuedReports[i].onceKey) delete reportedOnce[queuedReports[i].onceKey];
          queuedReports.splice(i, 1);
          queuedReports.push(entry);
          dropped++;
          return true;
        }
      }
    }
    dropped++;
    return false;
  }

  /** Per-page budget: MAX_EVENTS_PER_PAGE in all, warnings at most MAX_WARNINGS_PER_PAGE of them. */
  function admitEvent(event) {
    if (eventsSent >= MAX_EVENTS_PER_PAGE) return false;
    if (isWarningLevel(event.level)) {
      if (warningsSent >= MAX_WARNINGS_PER_PAGE) return false;
      warningsSent++;
    }
    eventsSent++;
    return true;
  }

  function beforeSend(event) {
    if (!admitEvent(event)) {
      dropped++;
      return null;
    }
    event.contexts = event.contexts || {};
    // Reports made here carry the snapshot of their moment; automatic (uncaught) errors get the state now.
    if (!event.contexts.receiver) event.contexts.receiver = safeDiagnostics();
    // The diagnostics carry the trail of their moment; a page without one (self-started) gets it here.
    if (!event.contexts.receiver || !event.contexts.receiver.trail) event.contexts.receiverTrail = { steps: trail(TRAIL_LENGTH) };
    var tags = safeTags(event.contexts.receiver);
    event.tags = event.tags || {};
    for (var key in tags) {
      if (event.tags[key] == null) event.tags[key] = tags[key];
    }
    delete event.user;
    if (event.request && event.request.url) event.request.url = withoutQuery(event.request.url);
    return event;
  }

  function beforeBreadcrumb(crumb) {
    if (crumb && crumb.data) {
      ["url", "from", "to"].forEach(function (key) {
        if (typeof crumb.data[key] === "string") crumb.data[key] = withoutQuery(crumb.data[key]);
      });
    }
    return crumb;
  }

  function initSentry(version) {
    var s = root.Sentry;
    if (sentryReady || !s || typeof s.init !== "function") return;
    s.init({
      dsn: SENTRY_DSN,
      release: "kultura-cast-receiver@" + version,
      environment: environment,
      sendDefaultPii: false,
      normalizeDepth: NORMALIZE_DEPTH,
      tracesSampleRate: 0,
      replaysSessionSampleRate: 0,
      replaysOnErrorSampleRate: 0,
      // The loader may add session replay and tracing (project settings); a TV slideshow needs
      // neither, and replay's DOM recording would cost frames on slow TV chips.
      integrations: function (defaults) {
        return defaults.filter(function (integration) {
          return integration.name !== "Replay" && integration.name !== "BrowserTracing";
        });
      },
      initialScope: { tags: { component: "cast-receiver", receiverVersion: version } },
      beforeSend: beforeSend,
      beforeBreadcrumb: beforeBreadcrumb,
    });
    sentryReady = true;
    loaderState = "ready";
    var pending = queuedReports;
    queuedReports = [];
    for (var i = 0; i < pending.length; i++) pending[i].run(s);
  }

  /**
   * Start error reporting without ever delaying the slideshow: the Sentry loader is added as an
   * async script after the receiver has started, and may arrive late or never (blocked or stalled
   * CDN); reports made meanwhile are queued. Only pages that opt in (index.html's
   * <body data-telemetry="sentry">, or ?telemetry=sentry on a dev page) load it; tests stay offline.
   * Options: version, getDiagnostics() (STATUS.debug), getTags(diagnostics) (searchable tags per report).
   */
  function init(options) {
    if (initCalled) return;
    initCalled = true;
    getDiagnostics = options.getDiagnostics || getDiagnostics;
    getTags = options.getTags || getTags;
    environment = environmentFor(root.location);
    var doc = root.document;
    if (!doc || !doc.head || !optedIn()) return;
    loaderState = "waiting";
    var whenLoaded = function () {
      initSentry(options.version);
    };
    // The loader calls this once the SDK is in.
    root.sentryOnLoad = whenLoaded;
    var script = doc.createElement("script");
    script.src = SENTRY_LOADER_URL;
    script.async = true;
    script.crossOrigin = "anonymous";
    script.onload = function () {
      loaderRan = true;
      if (loaderState === "waiting") loaderState = "loader";
      var s = root.Sentry;
      if (!s) return;
      if (typeof s.onLoad === "function") s.onLoad(whenLoaded);
      // A lazy loader (the default for new keys) fetches the SDK only on an uncaught error or this call:
      // onLoad alone only waits, so queued stalls and image reports would wait for a crash.
      if (typeof s.forceLoad === "function") s.forceLoad();
    };
    script.onerror = function () {
      loaderState = "failed";
      note("telemetry:loader-failed");
    };
    doc.head.appendChild(script);
  }

  // ─── Reports ───

  /**
   * Report once per key (per page session) so a repeating problem is one event, not hundreds. The diagnostics are
   * taken now, not when Sentry gets round to sending (it may load seconds later). A key is only used up by a report
   * that was kept.
   */
  function reportMessage(message, level, extra, onceKey) {
    if (onceKey && reportedOnce[onceKey]) return;
    var snapshot = safeDiagnostics();
    var details = extra || {};
    note("report", { message: message, level: level });
    var kept = sendOrQueue(function (s) {
      s.captureMessage(message, {
        level: level,
        tags: { component: "cast-receiver", category: details.category ? details.category : "engine" },
        extra: details,
        contexts: { receiver: snapshot },
        fingerprint: ["cast-receiver", message],
      });
    }, level, onceKey);
    if (kept && onceKey) reportedOnce[onceKey] = true;
  }

  function reportImageFailure(artworkId, reason) {
    reportMessage("Cast receiver: image failed to load", "warning", { category: "image", artworkId: artworkId, reason: reason }, "image:" + artworkId);
  }

  /** The large image failed and the normal one was used instead (a missing zoom file on the CDN). */
  function reportImageFallback(artworkId, reason) {
    reportMessage("Cast receiver: large image failed, used fallback", "warning", { category: "image", artworkId: artworkId, reason: reason }, "fallback:" + artworkId);
  }

  /** One report per kind of stall per page (the watchdog may fire every 10 s on a TV that keeps stalling). */
  function reportStall(reason, extra) {
    var details = extra || {};
    details.category = "stall";
    details.reason = reason;
    reportMessage("Cast receiver: engine stalled (" + reason + ")", "error", details, "stall:" + reason);
  }

  function reportError(error, extra) {
    var snapshot = safeDiagnostics();
    note("report", { message: "exception: " + String(error && error.message || error), level: "error" });
    sendOrQueue(function (s) {
      s.captureException(error, { tags: { component: "cast-receiver" }, extra: extra || {}, contexts: { receiver: snapshot } });
    }, "error");
  }

  // ─── Trail ───

  /** Record one step the page took (state changes only, never per frame). Mirrored to Sentry as a breadcrumb. */
  function note(step, data) {
    var entry = { t: Date.now() - bootAt, s: String(step).slice(0, 40) };
    var d = compactData(data);
    if (d) entry.d = d;
    trailEntries.push(entry);
    if (trailEntries.length > TRAIL_LENGTH) trailEntries.shift();
    var s = sentry();
    if (s && typeof s.addBreadcrumb === "function") {
      s.addBreadcrumb({ category: "receiver", message: entry.s, data: d, level: "info" });
    }
  }

  /** The last `n` steps (oldest first): { t (ms since the page started), s (step), d (data) }. */
  function trail(n) {
    var count = n == null ? TRAIL_LENGTH : Math.max(0, Math.min(n, trailEntries.length));
    return trailEntries.slice(trailEntries.length - count).map(function (e) {
      var copy = { t: e.t, s: e.s };
      if (e.d) copy.d = e.d;
      return copy;
    });
  }

  /** Reporting's own state, for diagnostics: did Sentry load, what was sent, kept or dropped. */
  function state() {
    return {
      loader: loaderState,
      environment: environment,
      sent: eventsSent,
      warnings: warningsSent,
      queued: queuedReports.length,
      dropped: dropped,
    };
  }

  // ─── Errors before Sentry ───
  // Until the loader has run, nothing else catches an uncaught error (an exception while the receiver starts, a
  // failed script). Kept in the queue with the state of that moment; the loader buffers errors itself from then on,
  // and the SDK once it is in.
  if (typeof root.addEventListener === "function") {
    root.addEventListener("error", function (event) {
      note("error", { message: String(event && (event.message || event.error) || "error") });
      if (loaderRan || sentryReady) return;
      var error = event && event.error instanceof Error ? event.error : new Error(String(event && event.message || "script error"));
      reportError(error, { category: "early", source: withoutQuery(event && event.filename) || null, line: event && event.lineno });
    });
    root.addEventListener("unhandledrejection", function (event) {
      var reason = event && event.reason;
      note("rejection", { message: String(reason && reason.message || reason) });
      if (loaderRan || sentryReady) return;
      reportError(reason instanceof Error ? reason : new Error("Unhandled rejection: " + String(reason).slice(0, 200)), { category: "early" });
    });
  }
  // receiver.js never reached its init (it threw while starting): start anyway, so that error is sent.
  if (optedIn() && typeof root.setTimeout === "function") {
    root.setTimeout(function () {
      if (initCalled) return;
      note("telemetry:self-start");
      init({ version: root.KULTURA_RECEIVER_VERSION || "unknown" });
    }, SELF_START_MS);
  }

  root.KulturaTelemetry = {
    init: init,
    reportMessage: reportMessage,
    reportImageFailure: reportImageFailure,
    reportImageFallback: reportImageFallback,
    reportStall: reportStall,
    reportError: reportError,
    note: note,
    trail: trail,
    state: state,
    withoutQuery: withoutQuery,
    environmentFor: environmentFor,
    MAX_EVENTS_PER_PAGE: MAX_EVENTS_PER_PAGE,
    MAX_WARNINGS_PER_PAGE: MAX_WARNINGS_PER_PAGE,
  };
})(typeof window !== "undefined" ? window : this);
