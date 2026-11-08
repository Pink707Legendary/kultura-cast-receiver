/**
 * KULTURA Cast Receiver — the run record: "did the previous show end cleanly?"
 *
 * A TV that kills the page (out of memory, a graphics crash) gives it no chance to report. So while something plays,
 * the page keeps a small record in localStorage (the latest diagnostics and trail, at most MAX_RECORD_BYTES), written
 * at stop and slide changes and on the 20 s heartbeat, never per frame. A clean end (the Cast framework's SHUTDOWN,
 * pagehide, the page stopping itself) marks it clean. The next launch reads the record: playing and not clean means
 * the previous show ended without a clean stop, reported once (receiver.js reportPreviousRun).
 *
 * What it cannot tell: a power cut or a TV switched off at the wall looks the same as a crash. A record whose last
 * state was hidden or in standby is reported as a warning ("probably switched off"), one that was on screen as an
 * error. It only reports when KULTURA is cast again on that TV, and only if the TV keeps localStorage between
 * launches: `launch` counts launches, so STATUS.debug.lastRun.launch > 1 proves it does (unknown for LG webOS and
 * Google TV as of 2026-11-08).
 *
 * Pure functions (classify, createRecorder with an injected storage) for Jest; no DOM needed.
 */
(function (root) {
  "use strict";

  var STORAGE_KEY = "kultura.receiver.lastRun.v1";
  /** Keeps every write small and quick on slow TV flash storage. */
  var MAX_RECORD_BYTES = 4000;
  /** Writes closer together than this are skipped (unless forced): stops can follow each other quickly. */
  var MIN_WRITE_GAP_MS = 5000;

  /**
   * What the record left by the previous page says, or null when there is nothing to report:
   * { kind: "on-screen" | "hidden", level: "error" | "warning", message }.
   */
  function classify(record) {
    if (!record || typeof record !== "object" || record.clean || !record.playing) return null;
    var hidden = record.standby === true || record.visible === false;
    return hidden
      ? { kind: "hidden", level: "warning", message: "Cast receiver: previous show ended without a clean stop (TV was hidden or in standby)" }
      : { kind: "on-screen", level: "error", message: "Cast receiver: previous show ended without a clean stop" };
  }

  function readRecord(storage) {
    try {
      var raw = storage.getItem(STORAGE_KEY);
      if (!raw) return { record: null, storage: "ok" };
      var parsed = JSON.parse(raw);
      return { record: parsed && typeof parsed === "object" && parsed.v === 1 ? parsed : null, storage: "ok" };
    } catch (e) {
      return { record: null, storage: "unreadable: " + String(e && e.name || e).slice(0, 60) };
    }
  }

  /** The record as JSON, trimmed to MAX_RECORD_BYTES (the trail first, then the snapshot). */
  function serialize(record) {
    var json = JSON.stringify(record);
    if (json.length <= MAX_RECORD_BYTES) return json;
    var snap = record.snap || {};
    var trail = Array.isArray(snap.trail) ? snap.trail.slice() : [];
    while (trail.length > 0 && json.length > MAX_RECORD_BYTES) {
      trail.splice(0, Math.max(1, Math.ceil(trail.length / 4)));
      record.snap = Object.assign({}, snap, { trail: trail });
      json = JSON.stringify(record);
    }
    if (json.length > MAX_RECORD_BYTES) {
      record.snap = { trimmed: true };
      json = JSON.stringify(record);
    }
    return json;
  }

  /**
   * The recorder for this page. `options`: storage (localStorage or a stand-in; missing = no storage), now() (ms),
   * version (receiver version). Reads the previous record at once, then writes its own (not playing yet).
   */
  function createRecorder(options) {
    var storage = options.storage || null;
    var now = options.now || function () {
      return Date.now();
    };
    var startedAt = now();
    var read = storage ? readRecord(storage) : { record: null, storage: "unavailable" };
    var previous = read.record;
    var storageState = read.storage;
    var launch = (previous && typeof previous.launch === "number" ? previous.launch : 0) + 1;
    var current = { v: 1, version: options.version, launch: launch, startedAt: startedAt, savedAt: startedAt, playing: false, clean: false, cleanReason: null, visible: true, standby: false, snap: null };
    var lastWriteAt = -Infinity;
    var writes = 0;

    function write() {
      if (!storage || storageState !== "ok") return false;
      current.savedAt = now();
      try {
        storage.setItem(STORAGE_KEY, serialize(current));
        lastWriteAt = current.savedAt;
        writes++;
        return true;
      } catch (e) {
        // Full or refused: stop writing for this page (each failed write still costs time on the TV).
        storageState = "write failed: " + String(e && e.name || e).slice(0, 60);
        return false;
      }
    }

    /**
     * Save the latest state: `state` = { playing, visible, standby, snap (small diagnostics + trail) }. Skipped when
     * the last write was under MIN_WRITE_GAP_MS ago, unless `force` (a change from not playing to playing, say).
     */
    function checkpoint(state, force) {
      // The page is ending (markClean): a heartbeat in its last moments must not undo that.
      if (current.clean) return false;
      var changed = !!state.playing !== current.playing;
      if (!force && !changed && now() - lastWriteAt < MIN_WRITE_GAP_MS) return false;
      current.playing = !!state.playing;
      current.visible = state.visible !== false;
      current.standby = !!state.standby;
      current.snap = state.snap || null;
      return write();
    }

    /** The page is ending on purpose (`reason`): the next launch must not report it. Final: later checkpoints are ignored. */
    function markClean(reason) {
      current.clean = true;
      current.cleanReason = String(reason || "clean").slice(0, 60);
      return write();
    }

    /** The page came back after a pagehide (restored from the browser's page cache): it plays again. */
    function rearm() {
      current.clean = false;
      current.cleanReason = null;
      return write();
    }

    write();

    return {
      /** The previous page's record (null: none, unreadable, or the first launch). */
      previous: previous,
      checkpoint: checkpoint,
      markClean: markClean,
      rearm: rearm,
      /** For STATUS.debug.lastRun: whether storage works here and how often this TV has launched the page. */
      state: function () {
        return {
          storage: storageState,
          launch: launch,
          writes: writes,
          previousEndedClean: previous ? !!previous.clean : null,
          previousAgeMs: previous && typeof previous.savedAt === "number" ? startedAt - previous.savedAt : null,
        };
      },
    };
  }

  /** localStorage, or null where it is missing or refused (some TV browsers throw on access). */
  function browserStorage() {
    try {
      var s = root.localStorage;
      return s && typeof s.getItem === "function" ? s : null;
    } catch (e) {
      return null;
    }
  }

  var api = {
    STORAGE_KEY: STORAGE_KEY,
    MAX_RECORD_BYTES: MAX_RECORD_BYTES,
    MIN_WRITE_GAP_MS: MIN_WRITE_GAP_MS,
    classify: classify,
    createRecorder: createRecorder,
    browserStorage: browserStorage,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    root.KulturaLastRun = api;
  }
})(typeof window !== "undefined" ? window : this);
