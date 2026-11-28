// Monitor-Aware Sidebar: each window puts Zen's sidebar on the side that matches its monitor.
// Left monitor -> sidebar on the left, right monitor -> sidebar on the right.
//
// Zen reads the global pref zen.tabs.vertical.right-side in every window, so flipping it would
// move every window at once. Instead this shadows the two per-window copies of that answer:
//   gZenVerticalTabsManager._prefsRightSide   (layout, attributes, window buttons)
//   gZenCompactModeManager._sidebarIsOnRight  (compact-mode hover edge and slide animation)
// and asks the vertical tabs manager to re-run its layout when the window changes monitor.
(() => {
  const ID = "monitor-aware-sidebar";
  const SCRIPT_URI = `chrome://sine/content/${ID}/${ID}.uc.js`;
  const PREFIX = `sine.${ID}.`;
  const PREF_ENABLED = PREFIX + "enabled";   // bool, default true
  const PREF_MODE = PREFIX + "mode";         // "auto" | "boundary"
  const PREF_BOUNDARY = PREFIX + "boundary"; // number: monitor left edge >= this -> right side
  const PREF_APPLY = PREFIX + "apply";       // "always" | "compact" (only while in compact mode)
  const PREF_REMEMBER = PREFIX + "remember-compact"; // bool, default true
  const SETTINGS = [PREF_ENABLED, PREF_MODE, PREF_BOUNDARY, PREF_APPLY];
  const COMPACT_KEY = "monitor-aware-sidebar.compact"; // per-window SessionStore value
  const GLOBAL_COMPACT_PREF = "zen.view.compact.enable-at-startup";
  const GLOBAL_PREF = "zen.tabs.vertical.right-side";
  const MENU_ITEM_ID = "zen-toolbar-context-tabs-right";
  const POLL_MS = 400; // chrome windows get no "moved" event; reading screen.left is cheap
  const TAG = "[MonitorSide]";

  let disposed = false;
  let startupObs = null;
  let cleanupWindow = null;
  let cleanupSine = null;

  function removeStartupObs() {
    if (!startupObs) return;
    try { Services.obs.removeObserver(startupObs, "browser-delayed-startup-finished"); } catch {}
    startupObs = null;
  }

  window.addEventListener("unload", () => {
    disposed = true;
    removeStartupObs();
    cleanupWindow?.();
  }, { once: true });

  window.addUnloadListener?.(() => {
    disposed = true;
    removeStartupObs();
    cleanupSine?.();
  }, SCRIPT_URI);

  // gZenVerticalTabsManager.init() defines _prefsRightSide itself, so the override has to go in
  // after it has run, or Zen would overwrite it.
  if (window.gBrowserInit?.delayedStartupFinished) {
    start();
  } else {
    startupObs = subject => {
      if (subject !== window) return;
      removeStartupObs();
      start();
    };
    Services.obs.addObserver(startupObs, "browser-delayed-startup-finished");
  }

  function start() {
    if (disposed) return;
    const mgr = window.gZenVerticalTabsManager;
    const compact = window.gZenCompactModeManager;
    if (!mgr || typeof mgr._updateEvent !== "function") {
      console.warn(TAG, "gZenVerticalTabsManager not found; Zen internals may have changed.");
      return;
    }

    // Sine stores "string" prefs as numbers or strings depending on what was typed, so read any type.
    function readPref(name, fallback) {
      const p = Services.prefs;
      switch (p.getPrefType(name)) {
        case p.PREF_BOOL: return p.getBoolPref(name);
        case p.PREF_INT: return p.getIntPref(name);
        case p.PREF_STRING: return p.getStringPref(name);
        default: return fallback;
      }
    }
    const enabled = () => readPref(PREF_ENABLED, true) !== false;
    const globalRight = () => Services.prefs.getBoolPref(GLOBAL_PREF, false);

    // ---- Monitor layout -------------------------------------------------------------------------

    const screenMgr = Cc["@mozilla.org/gfx/screenmanager;1"].getService(Ci.nsIScreenManager);

    function rectOf(s) {
      const l = {}, t = {}, w = {}, h = {};
      s.GetRectDisplayPix(l, t, w, h);
      return { left: l.value, top: t.value, width: w.value, height: h.value };
    }

    // nsIScreenManager has no list of screens, so start from primary + current screen and probe
    // outside their edges, plus a light coarse fallback grid for any non-adjacent layout. Only
    // runs when this window lands on a monitor it hasn't seen before.
    function findScreens() {
      const seen = new Map();
      const queue = [];
      const add = s => {
        if (!s) return;
        const r = rectOf(s);
        const key = `${r.left},${r.top},${r.width},${r.height}`;
        if (!seen.has(key)) {
          seen.set(key, r);
          queue.push(r);
        }
      };
      add(screenMgr.primaryScreen);
      add(screenMgr.screenForRect(window.screen.left + 1, window.screen.top + 1, 1, 1));
      while (queue.length) {
        const r = queue.shift();
        const pad = 16;
        const xs = [r.left + 1, Math.round(r.left + r.width / 2), r.left + r.width - 1];
        const ys = [r.top + 1, Math.round(r.top + r.height / 2), r.top + r.height - 1];
        for (const y of ys) {
          add(screenMgr.screenForRect(r.left - pad, y, 1, 1));
          add(screenMgr.screenForRect(r.left + r.width + pad, y, 1, 1));
        }
        for (const x of xs) {
          add(screenMgr.screenForRect(x, r.top - pad, 1, 1));
          add(screenMgr.screenForRect(x, r.top + r.height + pad, 1, 1));
        }
      }
      for (let x = -7680; x <= 7680; x += 1024) {
        for (let y = -2160; y <= 2160; y += 1024) {
          add(screenMgr.screenForRect(x, y, 1, 1));
        }
      }
      return [...seen.values()];
    }

    let screens = null;

    // true = right, false = left, null = no opinion (use Zen's own setting).
    function sideForCurrentScreen() {
      const cur = { left: window.screen.left, width: window.screen.width };

      if (readPref(PREF_MODE, "auto") === "boundary") {
        return cur.left >= Number(readPref(PREF_BOUNDARY, 0));
      }

      const match = list => list.find(r => Math.abs(r.left - cur.left) <= 2 && Math.abs(r.width - cur.width) <= 2);
      let mine = screens && match(screens);
      if (!mine) {
        screens = findScreens();
        mine = match(screens) || cur;
      }
      if (screens.length < 2) return null;

      const minLeft = Math.min(...screens.map(r => r.left));
      const maxRight = Math.max(...screens.map(r => r.left + r.width));
      const middle = (minLeft + maxRight) / 2;
      const center = mine.left + mine.width / 2;
      // A monitor in the middle of three (or one spanning both halves) keeps Zen's setting.
      if (Math.abs(center - middle) < mine.width * 0.1) return null;
      return center > middle;
    }

    // ---- Per-window override --------------------------------------------------------------------

    let perWindow = null; // null until the first check
    // In "compact" mode the monitor only decides while this window is in compact mode. Zen sets
    // the zen-compact-mode attribute and then re-runs the layout (ZenCompactMode:LayoutUpdate)
    // on every toggle, so reading it live here is enough; no toggle listener needed.
    const compactOnly = () => readPref(PREF_APPLY, "always") === "compact";
    const active = () => enabled() && (!compactOnly() || !!compact?.preference);
    const effective = () => (active() && perWindow !== null ? perWindow : globalRight());

    const ownDesc = (obj, key) => (obj ? Object.getOwnPropertyDescriptor(obj, key) : undefined);
    const savedMgrDesc = ownDesc(mgr, "_prefsRightSide");
    const savedCompactDesc = ownDesc(compact, "_sidebarIsOnRight");

    try {
      Object.defineProperty(mgr, "_prefsRightSide", { configurable: true, enumerable: true, get: effective });
    } catch (e) {
      console.error(TAG, "Can't override _prefsRightSide; mod disabled.", e);
      return;
    }
    if (compact) {
      // Compact mode caches the global pref here and refreshes it from a pref observer.
      // Swallow those writes and always answer with this window's side.
      Object.defineProperty(compact, "_sidebarIsOnRight", { configurable: true, get: effective, set() {} });
    }

    // While the mod always decides the side, the "Tabs on the right" toolbar menu item would only
    // change the fallback, which is confusing. Hide it. In compact-only mode it still picks the
    // side outside compact mode, so keep it.
    function syncMenuItem() {
      const item = document.getElementById(MENU_ITEM_ID);
      if (item) item.hidden = enabled() && !compactOnly();
    }

    let lastKey = null;
    function check(force = false) {
      if (!enabled()) return;
      const key = `${window.screen.left},${window.screen.top},${window.screen.width}`;
      if (!force && key === lastKey) return;
      lastKey = key;

      const before = effective();
      perWindow = sideForCurrentScreen();
      const after = effective();
      if (force || after !== before) {
        console.log(TAG, `monitor left edge = ${window.screen.left}, sidebar -> ${after ? "right" : "left"}` +
          (perWindow === null ? " (Zen's setting)" : ""));
        relayout();
      }
    }

    // _updateEvent() ignores calls made while it is already running, and it dispatches a resize
    // partway through, which lands in check() above. In compact mode a window move runs exactly
    // that path: Zen lays out with the old side, our nested call is dropped, and the side lags
    // one move behind. So always re-lay out from a fresh task, once Zen's pass has finished.
    let relayoutTimer = 0;
    function relayout() {
      if (relayoutTimer) return;
      relayoutTimer = setTimeout(function run() {
        if (mgr._isUpdating) {
          relayoutTimer = setTimeout(run, 16);
          return;
        }
        relayoutTimer = 0;
        mgr._updateEvent();
      }, 0);
    }

    const onMoveish = () => check();
    const onSettingsChanged = () => {
      screens = null;
      syncMenuItem();
      if (enabled()) check(true);
      else relayout(); // fall back to Zen's setting right away
    };

    const timer = setInterval(onMoveish, POLL_MS);
    window.addEventListener("resize", onMoveish);
    window.addEventListener("activate", onMoveish);
    for (const p of SETTINGS) Services.prefs.addObserver(p, onSettingsChanged);

    const stopCompactMemory = rememberCompactPerWindow(compact);

    let tornDown = false;
    function teardown() {
      if (tornDown) return;
      tornDown = true;
      clearInterval(timer);
      clearTimeout(relayoutTimer);
      relayoutTimer = 0;
      window.removeEventListener("resize", onMoveish);
      window.removeEventListener("activate", onMoveish);
      for (const p of SETTINGS) Services.prefs.removeObserver(p, onSettingsChanged);
      stopCompactMemory();
    }
    cleanupWindow = teardown;

    // Sine disable: put Zen's own getters back and re-lay out from the global pref.
    cleanupSine = () => {
      teardown();
      delete mgr._prefsRightSide;
      if (savedMgrDesc) Object.defineProperty(mgr, "_prefsRightSide", savedMgrDesc);
      else Object.defineProperty(mgr, "_prefsRightSide", { configurable: true, enumerable: true, get: globalRight });
      if (compact) {
        delete compact._sidebarIsOnRight;
        if (savedCompactDesc) Object.defineProperty(compact, "_sidebarIsOnRight", savedCompactDesc);
        compact._sidebarIsOnRight = globalRight();
      }
      const item = document.getElementById(MENU_ITEM_ID);
      if (item) item.hidden = false;
      mgr._updateEvent();
    };

    syncMenuItem();
    check(true);
  }

  // ---- Per-window compact mode across restarts -----------------------------------------------
  //
  // Zen remembers compact mode in one global pref (zen.view.compact.enable-at-startup), written by
  // whichever window toggled last. Each window reads it into gZenCompactModeManager._wasInCompactMode
  // early on, and applies it once the session is restored. So one compact window makes every window
  // come back compact. This keeps each window's own state in SessionStore's per-window data, which
  // survives restarts with the window, and hands that to Zen's startup step instead.
  //
  // Zen's window sync starts a brand-new window from a copy of another window's session data,
  // this value included. So each value carries the id of the window that wrote it ("true|<id>"),
  // and a window only restores a value whose id no other open window owns. After a restart no
  // window owns an id yet, so each takes its own back; a copied value in a new window names a
  // window that's still open, so the new window leaves compact mode to Zen.
  function rememberCompactPerWindow(compact) {
    if (!compact || typeof SessionStore === "undefined" || document.documentElement.hasAttribute("popup-window")) {
      return () => {};
    }
    const remember = () => Services.prefs.getBoolPref(PREF_REMEMBER, true);
    let stopped = false;
    const timers = new Set();
    const later = (fn, ms) => {
      const id = setTimeout(() => { timers.delete(id); if (!stopped) fn(); }, ms);
      timers.add(id);
    };

    const ID_PROP = "__monitorAwareSidebarId";
    const save = value => {
      if (stopped || !remember()) return;
      window[ID_PROP] ||= Math.random().toString(36).slice(2, 10);
      try { SessionStore.setCustomWindowValue(window, COMPACT_KEY, `${value ? "true" : "false"}|${window[ID_PROP]}`); } catch {}
    };
    const onToggled = e => save(!!e.detail);

    // A compact-mode toggle is ignored while the previous one is still animating, so wait it out.
    const whenIdle = fn => {
      let tries = 0;
      const tick = () => {
        if (document.documentElement.hasAttribute("zen-compact-animating") && ++tries < 100) later(tick, 50);
        else fn();
      };
      later(tick, 0);
    };

    const readSaved = () => {
      let saved = "";
      try { saved = SessionStore.getCustomWindowValue(window, COMPACT_KEY); } catch {}
      const [state, id] = String(saved || "").split("|");
      if ((state !== "true" && state !== "false") || !id) return null;
      for (const w of Services.wm.getEnumerator("navigator:browser")) {
        if (w !== window && w[ID_PROP] === id) return null; // copied from an open window
      }
      window[ID_PROP] = id; // this window's value: keep its id
      return state === "true";
    };

    SessionStore.promiseAllWindowsRestored.then(() => {
      if (stopped) return;
      const want = remember() ? readSaved() : null;
      const globalBefore = Services.prefs.getBoolPref(GLOBAL_COMPACT_PREF, false);
      // Zen's own startup step also waits on this promise and runs right after us. While it hasn't
      // run, _wasInCompactMode still holds the global value it's about to apply: swap in this
      // window's value and let Zen apply it (no animation, no flicker). Zen deletes the field once
      // it has applied it, so if it's gone, Zen already ran and we correct it below instead.
      const zenPending = Object.prototype.hasOwnProperty.call(compact, "_wasInCompactMode");
      if (want !== null && zenPending) compact._wasInCompactMode = want;
      if (want !== null) console.log(TAG, `restoring this window's compact mode: ${want ? "on" : "off"}`);

      // Once Zen's startup step and any animation have finished:
      later(() => whenIdle(() => {
        if (want !== null && compact.preference !== want) {
          // Zen already applied the global value. The flag makes this toggle behave like Zen's
          // startup step: no slide animation.
          compact._wasInCompactMode = want;
          compact.preference = want;
        }
        whenIdle(() => {
          // Turning compact off writes the global pref, which is what brand-new windows start with.
          // Restoring this window shouldn't change that.
          if (want !== null) Services.prefs.setBoolPref(GLOBAL_COMPACT_PREF, globalBefore);
          // New windows and first runs get a value too, so the next restart has one.
          save(compact.preference);
          window.addEventListener("ZenCompactMode:Toggled", onToggled);
        });
      }), 100);
    });

    return () => {
      stopped = true;
      for (const id of timers) clearTimeout(id);
      timers.clear();
      window.removeEventListener("ZenCompactMode:Toggled", onToggled);
    };
  }
})();
