import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const ROOT = new URL("../", import.meta.url);
const backgroundSource = await readFile(new URL("background.js", ROOT), "utf8");
const coreSource = await readFile(new URL("cleanup-core.js", ROOT), "utf8");

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function createEvent() {
  const listeners = [];
  return {
    listeners,
    addListener(listener) {
      listeners.push(listener);
    }
  };
}

function createHarness(initialState = {}, overrides = {}) {
  const state = clone(initialState);
  const calls = {
    browsingDataRemove: [],
    browsingDataRemoveCookies: [],
    notificationsCreate: [],
    notificationsClear: [],
    storageSet: [],
    alarmsCreate: [],
    alarmsClear: [],
    uninstallUrls: []
  };

  const events = {
    notificationClicked: createEvent(),
    notificationButtonClicked: createEvent(),
    windowRemoved: createEvent(),
    windowCreated: createEvent(),
    startup: createEvent(),
    installed: createEvent(),
    message: createEvent(),
    alarm: createEvent()
  };

  const storage = {
    async get(keys) {
      if (keys === null || keys === undefined) return clone(state);
      if (typeof keys === "string") {
        return keys in state ? { [keys]: clone(state[keys]) } : {};
      }
      if (Array.isArray(keys)) {
        return Object.fromEntries(
          keys.filter((key) => key in state).map((key) => [key, clone(state[key])])
        );
      }

      const result = {};
      for (const [key, fallback] of Object.entries(keys)) {
        result[key] = key in state ? clone(state[key]) : clone(fallback);
      }
      return result;
    },
    async set(update) {
      if (overrides.storageSet) await overrides.storageSet(update);
      calls.storageSet.push(clone(update));
      Object.assign(state, clone(update));
    }
  };

  const chrome = {
    action: {
      async setBadgeText() {},
      async setBadgeBackgroundColor() {}
    },
    alarms: {
      onAlarm: events.alarm,
      create(name, info) { calls.alarmsCreate.push({ name, info: clone(info) }); },
      async clear(name) { calls.alarmsClear.push(name); return true; }
    },
    browsingData: {
      async remove(options, dataToRemove) {
        calls.browsingDataRemove.push({
          options: clone(options),
          dataToRemove: clone(dataToRemove)
        });
        if (overrides.remove) return overrides.remove(options, dataToRemove);
      },
      async removeCookies(options) {
        calls.browsingDataRemoveCookies.push(clone(options));
        if (overrides.removeCookies) return overrides.removeCookies(options);
      }
    },
    i18n: {
      getMessage(key) { return key; },
      getUILanguage() { return "ja"; }
    },
    notifications: {
      onClicked: events.notificationClicked,
      onButtonClicked: events.notificationButtonClicked,
      async create(id, options) {
        calls.notificationsCreate.push({ id, options: clone(options) });
        if (overrides.notificationCreate) {
          return overrides.notificationCreate(id, options);
        }
        return id;
      },
      async clear(id) {
        calls.notificationsClear.push(id);
        return true;
      }
    },
    runtime: {
      onStartup: events.startup,
      onInstalled: events.installed,
      onMessage: events.message,
      getURL(path) { return `chrome-extension://test/${path}`; },
      getManifest() { return { version: "9.8.7" }; },
      async setUninstallURL(url) { calls.uninstallUrls.push(url); }
    },
    storage: { local: storage },
    windows: {
      onRemoved: events.windowRemoved,
      onCreated: events.windowCreated,
      async getAll() {
        if (overrides.getAll) return overrides.getAll();
        return clone(overrides.windows || []);
      },
      async create() { return { id: 99 }; }
    }
  };

  const context = vm.createContext({
    chrome,
    clearTimeout,
    console: {
      error() {},
      warn() {},
      log() {}
    },
    crypto: globalThis.crypto,
    Date,
    Map,
    Math,
    Promise,
    Set,
    setTimeout,
    URL,
    importScripts() {}
  });

  vm.runInContext(
    `${coreSource}\n${backgroundSource}\n` +
    "globalThis.__testApi = {" +
      "buildCookieRemovalOptions, clearPendingSession, handlePause, handleStartup, " +
      "handleWindowCreated, handleWindowRemoved, markSessionPending, " +
      "normalizeManualSettings, performClear, requestClear, saveCleanupSettings, recordLoginCheck, journalReady, CleanupCore" +
    "};",
    context,
    { filename: "background.js" }
  );

  return { api: context.__testApi, calls, events, state };
}

async function flushAsyncWork() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

test("cookie cleanup uses removeCookies separately from generic removal", async () => {
  const harness = createHarness({
    clearHistory: true,
    clearCookies: true,
    excludedSites: []
  });

  const result = await harness.api.performClear("manual", {
    ignoreAutomationState: true
  });

  assert.equal(result.cleared, true);
  assert.equal(harness.calls.browsingDataRemove.length, 1);
  assert.equal(harness.calls.browsingDataRemove[0].dataToRemove.history, true);
  assert.equal("cookies" in harness.calls.browsingDataRemove[0].dataToRemove, false);
  assert.deepEqual(harness.calls.browsingDataRemoveCookies, [{ since: 0 }]);
});

test("keep-login domains become atomic cookie exclusions", async () => {
  const harness = createHarness({
    clearHistory: false,
    clearCookies: true,
    excludedSites: ["google.com", "https://github.com/settings"]
  });

  await harness.api.performClear("manual", { ignoreAutomationState: true });

  assert.equal(harness.calls.browsingDataRemove.length, 0);
  assert.deepEqual(
    [...harness.calls.browsingDataRemoveCookies[0].excludeOrigins].sort(),
    [
      "http://github.com",
      "http://google.com",
      "https://github.com",
      "https://google.com"
    ]
  );
});

test("cookie removal failure is not recorded as a successful cleanup", async () => {
  const harness = createHarness(
    {
      clearHistory: true,
      clearCookies: true
    },
    {
      async removeCookies() {
        throw new Error("cookie removal failed");
      }
    }
  );

  await assert.rejects(
    harness.api.performClear("manual", { ignoreAutomationState: true }),
    /cleanupFailed/
  );

  assert.equal(harness.state.lastClearTime, undefined);
  assert.ok(harness.state.lastClearErrorAt);
  assert.equal(harness.calls.notificationsCreate.length, 0);
});

test("notification failure does not turn a completed deletion into a failure", async () => {
  const harness = createHarness(
    { clearHistory: true },
    {
      async notificationCreate() {
        throw new Error("notifications denied");
      }
    }
  );

  const result = await harness.api.performClear("exit");
  await flushAsyncWork();

  assert.equal(result.cleared, true);
  assert.ok(harness.state.lastClearTime);
  assert.equal(harness.state.lastClearErrorAt, null);
  assert.ok(harness.state.lastNotificationErrorAt);
  assert.equal(harness.state.autoNotificationsShown, undefined, "a failed notification is not counted as shown");
});

test("a new session generation is not cleared by an older cleanup", async () => {
  let releaseRemoval;
  const removalBlocked = new Promise((resolve) => { releaseRemoval = resolve; });
  const oldSession = { id: "old-session", markedAt: 1 };
  const harness = createHarness(
    {
      clearHistory: true,
      pendingSession: oldSession
    },
    {
      async remove() {
        await removalBlocked;
      }
    }
  );

  const cleanup = harness.api.clearPendingSession("startup", oldSession);
  while (harness.calls.browsingDataRemove.length === 0) await flushAsyncWork();

  const newSession = await harness.api.markSessionPending();
  releaseRemoval();
  await cleanup;

  assert.equal(harness.state.pendingSession.id, newSession.id);
});

test("closing the last window runs exit cleanup and clears its pending session", async () => {
  const pendingSession = { id: "active-session", markedAt: 1 };
  const harness = createHarness({
    clearHistory: true,
    pendingSession
  });

  await harness.api.handleWindowRemoved(10);

  assert.equal(harness.calls.browsingDataRemove.length, 1);
  assert.equal(harness.state.lastClearReason, "exit");
  assert.equal(harness.state.pendingSession, null);
});

test("closing a window does nothing while another Chrome window remains", async () => {
  const pendingSession = { id: "active-session", markedAt: 1 };
  const harness = createHarness(
    { clearHistory: true, pendingSession },
    { windows: [{ id: 20, type: "normal" }] }
  );

  await harness.api.handleWindowRemoved(10);

  assert.equal(harness.calls.browsingDataRemove.length, 0);
  assert.equal(harness.state.pendingSession.id, pendingSession.id);
});

test("simultaneous last-window events deduplicate cleanup", async () => {
  let releaseRemoval;
  const removalBlocked = new Promise((resolve) => { releaseRemoval = resolve; });
  const pendingSession = { id: "shared-session", markedAt: 1 };
  const harness = createHarness(
    { clearHistory: true, pendingSession },
    { async remove() { await removalBlocked; } }
  );

  const first = harness.api.handleWindowRemoved(10);
  const second = harness.api.handleWindowRemoved(11);
  while (harness.calls.browsingDataRemove.length === 0) await flushAsyncWork();
  releaseRemoval();
  await Promise.all([first, second]);

  assert.equal(harness.calls.browsingDataRemove.length, 1);
});

test("failed exit cleanup remains pending and succeeds on startup retry", async () => {
  let attempt = 0;
  const pendingSession = { id: "retry-session", markedAt: 1 };
  const harness = createHarness(
    { clearHistory: true, pendingSession },
    {
      async remove() {
        attempt += 1;
        if (attempt === 1) throw new Error("interrupted shutdown");
      }
    }
  );

  await assert.rejects(harness.api.handleWindowRemoved(10), /cleanupFailed/);
  assert.equal(harness.state.pendingSession.id, pendingSession.id);

  await harness.api.handleStartup();

  assert.equal(harness.calls.browsingDataRemove.length, 2);
  assert.equal(harness.state.lastClearReason, "startup");
  assert.notEqual(harness.state.pendingSession.id, pendingSession.id);
});

test("a new window generation created during last-window detection is preserved", async () => {
  const oldSession = { id: "closing-session", markedAt: 1 };
  let harness;
  let getAllCount = 0;
  harness = createHarness(
    { clearHistory: true, pendingSession: oldSession },
    {
      async getAll() {
        getAllCount += 1;
        if (getAllCount === 1) await harness.api.markSessionPending();
        return [];
      }
    }
  );

  await harness.api.handleWindowRemoved(10);

  assert.equal(harness.calls.browsingDataRemove.length, 1);
  assert.notEqual(harness.state.pendingSession.id, oldSession.id);
});

test("clock changes do not leave a successfully cleared generation pending", async () => {
  const futureSession = { id: "future-clock-session", markedAt: Date.now() + 3_600_000 };
  const harness = createHarness({
    clearHistory: true,
    pendingSession: futureSession
  });

  await harness.api.clearPendingSession("exit", futureSession);

  assert.equal(harness.state.pendingSession, null);
});

test("manual cleanup uses the confirmed settings snapshot", async () => {
  const harness = createHarness({
    clearHistory: true,
    clearCookies: true,
    excludedSites: []
  });

  await harness.api.performClear("manual", {
    ignoreAutomationState: true,
    settingsSnapshot: {
      clearHistory: true,
      clearCookies: false,
      excludedSites: []
    }
  });

  assert.equal(harness.calls.browsingDataRemove.length, 1);
  assert.equal(harness.calls.browsingDataRemoveCookies.length, 0);
});

test("switching to indefinite pause clears an older resume alarm", async () => {
  const harness = createHarness();

  await harness.api.handlePause(0);

  assert.deepEqual(harness.calls.alarmsClear.filter(name => name === "pause-resume"), ["pause-resume"]);
  assert.equal(harness.calls.alarmsCreate.length, 0);
  assert.equal(harness.state.paused, true);
  assert.equal(harness.state.pauseUntil, null);
});

for (const [label, stateOverride] of [
  ["disabled", { enabled: false }],
  ["paused", { paused: true, pauseUntil: null }]
]) {
  test(`${label} automation keeps cleanup pending`, async () => {
    const pendingSession = { id: `${label}-session`, markedAt: 1 };
    const harness = createHarness({
      clearHistory: true,
      pendingSession,
      ...stateOverride
    });

    const result = await harness.api.clearPendingSession("exit", pendingSession);

    assert.equal(result.cleared, false);
    assert.equal(harness.calls.browsingDataRemove.length, 0);
    assert.equal(harness.state.pendingSession.id, pendingSession.id);
  });
}

test("legacy lastExitTime is retried and migrated on startup", async () => {
  const harness = createHarness({
    clearHistory: true,
    pendingSession: null,
    lastExitTime: "2026-07-01T00:00:00.000Z"
  });

  await harness.api.handleStartup();

  assert.equal(harness.calls.browsingDataRemove.length, 1);
  assert.equal(harness.state.lastExitTime, null);
  assert.ok(harness.state.pendingSession);
  assert.equal(harness.state.lastClearReason, "startup");
});

test("an undelivered exit notification is retried on startup", async () => {
  const receipt = {
    id: "receipt-from-exit",
    trigger: "exit",
    time: "2026-07-01T00:00:00.000Z",
    clearedTypeKeys: ["history"]
  };
  const harness = createHarness({
    pendingClearNotification: receipt,
    pendingSession: null
  });

  await harness.api.handleStartup();

  assert.equal(harness.calls.notificationsCreate.length, 1);
  assert.match(harness.calls.notificationsCreate[0].id, /receipt-from-exit/);
  assert.equal(harness.state.pendingClearNotification, null);
  assert.equal(harness.calls.browsingDataRemove.length, 0);
  assert.equal(harness.calls.notificationsCreate[0].options.title, "desktopNotifDeferredTitle");
  assert.equal(harness.calls.notificationsCreate[0].options.message, "desktopNotifDeferredBody");
});

test("startup retries pending cleanup and always arms the new session", async () => {
  const oldSession = { id: "previous-session", markedAt: 1 };
  const harness = createHarness({
    clearHistory: true,
    pendingSession: oldSession
  });

  await harness.api.handleStartup();

  assert.equal(harness.calls.browsingDataRemove.length, 1);
  assert.equal(harness.state.lastClearReason, "startup");
  assert.ok(harness.state.pendingSession);
  assert.notEqual(harness.state.pendingSession.id, oldSession.id);
});

test("distribution metadata drops obsolete high-risk permissions and password claims", async () => {
  const manifest = JSON.parse(await readFile(new URL("manifest.json", ROOT), "utf8"));
  const popupHtml = await readFile(new URL("popup.html", ROOT), "utf8");
  const popupJs = await readFile(new URL("popup.js", ROOT), "utf8");
  const reviewHtml = await readFile(new URL("review.html", ROOT), "utf8");

  assert.equal(manifest.version, "2.2.1");
  assert.deepEqual(manifest.permissions, ["browsingData", "storage", "alarms", "notifications", "background"],
    "2.2.x adds no permissions");
  assert.equal(manifest.permissions.includes("background"), true, "last-window cleanup needs the profile kept alive");
  assert.equal(manifest.minimum_chrome_version, "116");
  assert.equal(manifest.permissions.includes("cookies"), false);
  assert.equal("host_permissions" in manifest, false);
  assert.equal(popupHtml.includes("clearPasswords"), false);
  assert.equal(popupJs.includes("clearPasswords"), false);
  assert.match(popupJs, /await showNotification\(\)/);
  assert.match(popupHtml, /data-duration="today"/);
  assert.match(popupJs, /minutesUntilEndOfToday/);
  assert.match(reviewHtml, /id="reviewPromptReview"/);
  assert.match(reviewHtml, /id="reviewPromptFeedback"/);
  assert.equal(reviewHtml.includes("reviewPromptSatisfied"), false);
  assert.equal(reviewHtml.includes("reviewPromptNeedsWork"), false);
});

test("all translations cover every English message and placeholder", async () => {
  const en = JSON.parse(await readFile(new URL("_locales/en/messages.json", ROOT), "utf8"));
  for (const locale of (await readdir(new URL("_locales/", ROOT), { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name)) {
    const translated = JSON.parse(await readFile(new URL(`_locales/${locale}/messages.json`, ROOT), "utf8"));
    assert.deepEqual(Object.keys(translated).sort(), Object.keys(en).sort(), `${locale}: message keys`);
    for (const [key, source] of Object.entries(en)) {
      const entry = translated[key];
      assert.ok(entry.message.trim(), `${locale}/${key}: empty translation`);
      assert.deepEqual(entry.placeholders || {}, source.placeholders || {}, `${locale}/${key}: placeholder definitions`);
      assert.deepEqual(
        (entry.message.match(/\$[A-Z_]+\$/g) || []).sort(),
        (source.message.match(/\$[A-Z_]+\$/g) || []).sort(),
        `${locale}/${key}: missing placeholder in translated message`
      );
    }
    assert.ok(translated.extDescription.message.length <= 132, `${locale}: extension summary length`);
  }
});


test("exit and recovery notifications describe their actual cleanup trigger", async () => {
  for (const trigger of ["exit", "startup"]) {
    const h = createHarness({ clearHistory: true });
    await h.api.performClear(trigger);
    await flushAsyncWork();
    assert.equal(h.calls.notificationsCreate.length, 1);
    assert.equal(h.calls.notificationsCreate[0].options.message,
      trigger === "exit" ? "desktopNotifExitBody" : "desktopNotifRecoveryBody");
    assert.equal(h.state.lastClearReason, trigger);
  }
});

test("completion is neither recorded nor notified before removal finishes", async () => {
  let release;
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const wait = new Promise(resolve => { release = resolve; });
  const h = createHarness({ clearHistory: true }, {
    async remove() { entered(); await wait; }
  });
  const operation = h.api.performClear("exit");
  await started;
  assert.equal(h.state.lastClearTime, undefined);
  assert.equal(h.calls.notificationsCreate.length, 0);
  const beforeCompletion = Date.now();
  release();
  await operation;
  await flushAsyncWork();
  assert.ok(Date.parse(h.state.lastClearTime) >= beforeCompletion);
  assert.equal(h.calls.notificationsCreate.length, 1);
});

test("upgrading preserves all existing cleanup choices, pauses, domains and unknown settings", async () => {
  const original = { enabled: false, clearHistory: false, clearCache: true, clearCookies: true,
    clearDownloads: true, clearFormData: false, clearLocalStorage: true,
    excludedSites: ["accounts.example.com"], paused: true, pauseUntil: null,
    customOlderFeature: { keep: true }, successfulClearCount: 42 };
  const h = createHarness(original);
  await h.events.installed.listeners[0]({ reason: "update" });
  for (const [key, value] of Object.entries(original)) assert.deepEqual(h.state[key], value, key);
  assert.equal(h.state.protectSiteData, false);
  assert.deepEqual(h.state.protectedServices, []);
  assert.equal(h.calls.browsingDataRemove.length, 0);
  assert.equal(h.calls.browsingDataRemoveCookies.length, 0);
});

test("cookie-only legacy mode continues to clear cache and storage without site exclusions", async () => {
  const h = createHarness({ clearHistory: false, clearCache: true, clearLocalStorage: true,
    clearCookies: true, excludedSites: ["example.com"] });
  await h.api.performClear("manual", { ignoreAutomationState: true });
  assert.ok(h.calls.browsingDataRemove.every(call => !call.options.excludeOrigins));
  assert.ok(h.calls.browsingDataRemoveCookies[0].excludeOrigins.includes("https://example.com"));
  assert.equal(h.state.lastCleanupReport.protection.siteData, false);
});

test("opt-in protection applies exact origins to cache and storage while history stays global", async () => {
  const h = createHarness({ clearHistory: true, clearCache: true, clearLocalStorage: true,
    clearCookies: true, protectSiteData: true, protectedOrigins: ["https://app.example.com:8443/path?private=1"] });
  await h.api.performClear("manual", { ignoreAutomationState: true });
  for (const call of h.calls.browsingDataRemove) {
    if (call.dataToRemove.history) assert.equal(call.options.excludeOrigins, undefined);
    else assert.deepEqual(call.options.excludeOrigins, ["https://app.example.com:8443"]);
  }
  assert.deepEqual(h.calls.browsingDataRemoveCookies[0].excludeOrigins, ["https://app.example.com:8443"]);
  assert.equal(h.state.lastCleanupReport.items.find(item => item.type === "history").protectionApplied, false);
});

test("invalid protection fails closed for cookies, cache and storage, with a partial report for history", async () => {
  const h = createHarness({ clearHistory: true, clearCache: true, clearCookies: true,
    clearLocalStorage: true, excludedSites: ["good.example", "bad host"] });
  await assert.rejects(h.api.performClear("manual", { ignoreAutomationState: true }), /cleanupFailed/);
  assert.equal(h.calls.browsingDataRemoveCookies.length, 0);
  assert.equal(h.calls.browsingDataRemove.length, 1);
  assert.deepEqual(h.calls.browsingDataRemove[0].dataToRemove, { history: true });
  assert.equal(h.state.lastCleanupReport.status, "partial");
  assert.equal(h.state.lastCleanupReport.items.filter(item => item.state === "blocked").length, 3);
  assert.equal(h.state.lastClearTime, undefined);
  assert.equal(h.calls.notificationsCreate.length, 0);
});

test("unknown services and malformed protection lists never become a blanket cookie deletion", async () => {
  for (const settings of [{protectedServices:["future-service"]}, {excludedSites:"example.com"}, {protectedOrigins:["javascript:alert(1)"]}]) {
    const h = createHarness({ clearHistory:false, clearCookies:true, ...settings });
    await assert.rejects(h.api.performClear("manual", {ignoreAutomationState:true}), /invalidProtection/);
    assert.equal(h.calls.browsingDataRemoveCookies.length, 0);
    assert.equal(h.state.lastCleanupReport.status, "blocked");
  }
});

test("a service plan and execution use the same origin exclusions", async () => {
  const settings = { clearCookies:true, clearLocalStorage:true, protectSiteData:true,
    protectedServices:["gmail","github"] };
  const h = createHarness(settings);
  const plan = h.api.CleanupCore.buildPlan(settings);
  await h.api.performClear("manual", {ignoreAutomationState:true});
  const cookieStep = plan.steps.find(step => step.type === "cookies");
  assert.deepEqual(h.calls.browsingDataRemoveCookies[0], clone(cookieStep.options));
  const storageCall = h.calls.browsingDataRemove.find(call => call.dataToRemove.localStorage);
  assert.ok(storageCall.options.excludeOrigins.includes("https://mail.google.com"));
  assert.ok(storageCall.options.excludeOrigins.includes("https://gist.github.com"));
  assert.equal(storageCall.options.excludeOrigins.some(origin => origin.includes("*")), false);
});

test("newly saved protections are respected even by a legacy confirmed manual snapshot", async () => {
  const h = createHarness({ clearCookies:true, clearLocalStorage:true, protectSiteData:true,
    protectedOrigins:["https://newly-protected.example"] });
  await h.api.performClear("manual", {ignoreAutomationState:true,
    settingsSnapshot:{clearCookies:true,clearLocalStorage:true,excludedSites:[]} });
  assert.ok(h.calls.browsingDataRemoveCookies[0].excludeOrigins.includes("https://newly-protected.example"));
  assert.ok(h.calls.browsingDataRemove.find(call => call.dataToRemove.localStorage).options.excludeOrigins.includes("https://newly-protected.example"));
});

test("stale manual confirmations and settings saves are rejected before deletion or mutation", async () => {
  const h = createHarness({ clearCookies:true, excludedSites:["new.example"] });
  const stale = h.api.CleanupCore.settingsToken({clearCookies:true,excludedSites:[]});
  await assert.rejects(h.api.performClear("manual", {ignoreAutomationState:true,expectedToken:stale}), /settingsChanged/);
  await assert.rejects(h.api.saveCleanupSettings({clearCookies:false}, stale), /settingsChanged/);
  assert.equal(h.calls.browsingDataRemove.length, 0);
  assert.equal(h.calls.browsingDataRemoveCookies.length, 0);
  assert.equal(h.state.clearCookies, true);
});

test("saving protection is a settings-only change and preserves unrelated preferences", async () => {
  const h = createHarness({enabled:false,paused:true,excludedSites:["example.com"],customKey:123});
  const token = h.api.CleanupCore.settingsToken(h.state);
  await h.api.saveCleanupSettings({...h.state,protectSiteData:true,protectedServices:["github"]}, token);
  assert.equal(h.state.enabled, false);
  assert.equal(h.state.paused, true);
  assert.equal(h.state.customKey, 123);
  assert.deepEqual(h.state.excludedSites, ["example.com"]);
  assert.equal(h.state.settingsRevision, 1);
  assert.equal(h.calls.browsingDataRemove.length + h.calls.browsingDataRemoveCookies.length, 0);
});

test("partial failures record successful types without a success notification or private API error", async () => {
  const h = createHarness({clearHistory:true,clearCache:true,clearCookies:true}, {
    async remove(options, types) { if(types.cache) throw new Error("https://private.example/path?token=secret"); }
  });
  await assert.rejects(h.api.performClear("manual",{ignoreAutomationState:true}),/cleanupFailed/);
  const report = h.state.lastCleanupReport;
  assert.equal(report.status,"partial");
  assert.deepEqual(report.items.map(item=>[item.type,item.state]), [["history","completed"],["cache","failed"],["cookies","completed"]]);
  assert.equal(JSON.stringify(h.state.cleanupReports).includes("private.example"),false);
  assert.equal(h.calls.notificationsCreate.length,0);
});

function interruptedReport(extra={}) {
  return {schema:1,id:"interrupted",trigger:"exit",sessionId:"old-session",startedAt:new Date().toISOString(),
    status:"running",settingsRevision:0,items:[{type:"history",state:"completed"},{type:"cookies",state:"running"}],
    protection:{serviceIds:[],hasProtection:false,siteData:false},loginChecks:{},...extra};
}

test("worker restart records unknown completion rather than falsely claiming failure or success", async () => {
  const report=interruptedReport();
  const h=createHarness({activeCleanup:report,cleanupReports:[report],lastCleanupReport:report});
  await h.api.journalReady;
  assert.equal(h.state.lastCleanupReport.status,"unknown");
  assert.deepEqual(h.state.lastCleanupReport.items.map(item=>item.state),["completed","unknown"]);
  assert.equal(h.state.activeCleanup,null);
  assert.equal(h.calls.browsingDataRemove.length+h.calls.browsingDataRemoveCookies.length,0);
});

test("startup recovery uses current protection and retains the interrupted run as unknown", async () => {
  const report=interruptedReport();
  const h=createHarness({activeCleanup:report,cleanupReports:[report],lastCleanupReport:report,
    pendingSession:{id:"old-session",markedAt:1},clearCookies:true,
    protectSiteData:true,protectedOrigins:["https://new.example"]});
  await h.api.handleStartup();
  assert.equal(h.state.cleanupReports[0].status,"unknown");
  assert.equal(h.state.lastCleanupReport.trigger,"startup");
  assert.ok(h.calls.browsingDataRemoveCookies[0].excludeOrigins.includes("https://new.example"));
});

test("a completed receipt with a pending session is acknowledged without deleting again", async () => {
  const report=interruptedReport({status:"completed",completedAt:new Date().toISOString()});
  const h=createHarness({cleanupReports:[report],lastCleanupReport:report,pendingSession:{id:"old-session",markedAt:1}});
  await h.api.handleStartup();
  assert.equal(h.calls.browsingDataRemove.length+h.calls.browsingDataRemoveCookies.length,0);
  assert.notEqual(h.state.pendingSession.id,"old-session");
});

test("inability to persist the start record prevents destructive operations", async () => {
  const h=createHarness({}, {async storageSet(){throw new Error("storage unavailable");}});
  await assert.rejects(h.api.performClear("manual",{ignoreAutomationState:true}),/storage unavailable/);
  assert.equal(h.calls.browsingDataRemove.length,0);
});

test("an interrupted receipt write leaves a recoverable unknown state", async () => {
  let failed=false;
  const h=createHarness({}, {async storageSet(update){
    if(!failed&&update.activeCleanup?.items.some(item=>item.state==="completed")){
      failed=true;throw new Error("interrupted write");
    }
  }});
  await assert.rejects(h.api.performClear("manual",{ignoreAutomationState:true}),/interrupted write/);
  assert.equal(h.calls.browsingDataRemove.length,1);
  const resumed=createHarness(h.state);
  await resumed.api.journalReady;
  assert.equal(resumed.state.lastCleanupReport.status,"unknown");
  assert.equal(resumed.state.lastClearTime,undefined);
});

test("detailed records are bounded and contain no protected addresses", async () => {
  const h=createHarness({clearCookies:true,protectedOrigins:["https://private.example:8443"]});
  for(let i=0;i<23;i++) await h.api.performClear("manual",{ignoreAutomationState:true});
  assert.equal(h.state.cleanupReports.length,20);
  assert.equal(JSON.stringify(h.state.cleanupReports).includes("private.example"),false);
  const old=interruptedReport({id:"old",status:"completed",startedAt:new Date(Date.now()-8*86400000).toISOString()});
  const resumed=createHarness({cleanupReports:[old],lastCleanupReport:old});
  await resumed.api.journalReady;
  assert.deepEqual(resumed.state.cleanupReports,[]);
  assert.equal(resumed.state.lastCleanupReport,null);
});

test("login checks are explicitly user-confirmed and bound to the completed settings revision", async () => {
  const h=createHarness({protectedServices:["github"],protectSiteData:true,settingsRevision:2});
  await h.api.performClear("manual",{ignoreAutomationState:true});
  const id=h.state.lastCleanupReport.id;
  await h.api.recordLoginCheck(id,"github","kept");
  assert.equal(h.state.lastCleanupReport.loginChecks.github.confirmedBy,"user");
  assert.equal(h.state.lastCleanupReport.residualCheck,"not_performed");
  h.state.settingsRevision=3;
  await assert.rejects(h.api.recordLoginCheck(id,"github","signed_out"),/settingsChanged/);
});

test("site parsing strips paths and rejects unsafe or ambiguous protection input", () => {
  const core=createHarness().api.CleanupCore;
  assert.equal(core.normalizeOrigin("https://APP.Example.com:8443/path?q=secret#fragment"),"https://app.example.com:8443");
  for(const value of ["https://user:password@example.com","file:///private/file","*.example.com","bad host","javascript:alert(1)","com"]) {
    assert.equal(core.normalizeOrigin(value),"",value);
  }
});

test("settings saves serialize after in-flight cleanup and invalidate queued stale confirmations", async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const h = createHarness({ clearHistory: false, clearCookies: true, settingsRevision: 0 }, {
    async removeCookies() { await gate; }
  });
  const send = message => new Promise(resolve => h.events.message.listeners[0](message, {}, resolve));
  const settings = h.api.CleanupCore.normalizeSettings(h.state);
  const token = h.api.CleanupCore.settingsToken(settings);
  const cleanup = send({ action: "clearNow", settings, expectedToken: token });
  await flushAsyncWork();
  assert.equal(h.calls.browsingDataRemoveCookies.length, 1);
  const save = send({ action: "saveSettings", settings: { ...settings, protectedOrigins: ["https://kept.example"], protectSiteData: true }, expectedToken: token });
  const stale = send({ action: "clearNow", settings, expectedToken: token });
  await flushAsyncWork();
  assert.equal(h.state.protectSiteData, undefined, "queued save must not change an in-flight deletion plan");
  release();
  assert.equal((await cleanup).ok, true);
  assert.equal((await save).ok, true);
  assert.equal((await stale).error, "settingsChanged");
  assert.equal(h.calls.browsingDataRemoveCookies.length, 1);
  assert.equal(h.state.lastCleanupReport.settingsRevision, 0);
  assert.equal(h.state.settingsRevision, 1);
  assert.deepEqual(h.state.protectedOrigins, ["https://kept.example"]);
});

test("a new cleanup reconciles a lost receipt even when the worker did not restart", async () => {
  let failOnce = true;
  const h = createHarness({}, { async storageSet(update) {
    if (failOnce && update.activeCleanup?.items.some(item => item.state === "completed")) {
      failOnce = false;
      throw new Error("receipt unavailable");
    }
  }});
  await assert.rejects(h.api.requestClear("manual", { ignoreAutomationState: true }), /receipt unavailable/);
  assert.equal(h.state.lastCleanupReport.status, "unknown", "settled requests must not remain in progress");
  await h.api.requestClear("manual", { ignoreAutomationState: true });
  assert.deepEqual(h.state.cleanupReports.map(report => report.status), ["unknown", "completed"]);
  assert.equal(h.state.activeCleanup, null);
});

test("retention removes expired active receipts and tolerates malformed stored journals", async () => {
  const old = interruptedReport({ startedAt: new Date(Date.now() - 8 * 86400000).toISOString() });
  const h = createHarness({ activeCleanup: old, cleanupReports: [null, old], lastCleanupReport: old });
  await h.api.journalReady;
  assert.equal(h.state.lastCleanupReport, null);
  assert.equal(h.state.activeCleanup, null);
  assert.deepEqual(h.state.cleanupReports, []);
  const malformed = createHarness({ cleanupReports: null });
  await malformed.api.journalReady;
  assert.deepEqual(malformed.state.cleanupReports, []);
});

test("the retention alarm prunes records without running cleanup", async () => {
  const report = interruptedReport({ status: "completed" });
  const h = createHarness({ cleanupReports: [report], lastCleanupReport: report });
  await h.api.journalReady;
  assert.ok(h.calls.alarmsCreate.some(alarm => alarm.name === "expire-cleanup-reports" && alarm.info.when > Date.now()));
  h.state.cleanupReports[0].startedAt = new Date(Date.now() - 8 * 86400000).toISOString();
  await h.events.alarm.listeners[0]({ name: "expire-cleanup-reports" });
  assert.deepEqual(h.state.cleanupReports, []);
  assert.equal(h.state.lastCleanupReport, null);
  assert.equal(h.calls.browsingDataRemove.length + h.calls.browsingDataRemoveCookies.length, 0);
});

test("automatic cleanup shows only the first three notifications by default, and none stay on screen", async () => {
  const h = createHarness({ clearHistory: true });
  for (let run = 0; run < 4; run += 1) {
    await h.api.performClear("exit");
    await flushAsyncWork();
  }
  assert.equal(h.calls.notificationsCreate.length, 3);
  assert.equal(h.calls.notificationsCreate[0].options.contextMessage, "desktopNotifContext");
  assert.equal(h.calls.notificationsCreate[2].options.contextMessage, "desktopNotifAutoLast");
  assert.ok(h.calls.notificationsCreate.every(call => call.options.requireInteraction === false));
  assert.equal(h.state.autoNotificationsShown, 3);
  assert.equal(h.state.pendingClearNotification, null);
  assert.equal(h.state.successfulClearCount, 4);
});

test("manual results stay in the popup unless every-time notifications are chosen", async () => {
  const quiet = createHarness({ clearHistory: true });
  await quiet.api.performClear("manual", { ignoreAutomationState: true });
  await flushAsyncWork();
  assert.equal(quiet.calls.notificationsCreate.length, 0);
  assert.equal(quiet.state.pendingClearNotification, null);

  const always = createHarness({ clearHistory: true, completionNotifications: "always", autoNotificationsShown: 3 });
  for (const trigger of ["manual", "exit"]) {
    await always.api.performClear(trigger, { ignoreAutomationState: true });
    await flushAsyncWork();
  }
  assert.equal(always.calls.notificationsCreate.length, 2);
  assert.equal(always.state.autoNotificationsShown, 3, "every-time mode does not use the introductory count");
});

test("turning notifications off also drops an exit receipt waiting for startup", async () => {
  const receipt = {
    id: "receipt-waiting",
    trigger: "exit",
    time: "2026-07-01T00:00:00.000Z",
    clearedTypeKeys: ["history"]
  };
  const h = createHarness({ completionNotifications: "off", pendingClearNotification: receipt, pendingSession: null });
  await h.api.handleStartup();
  assert.equal(h.calls.notificationsCreate.length, 0);
  assert.equal(h.state.pendingClearNotification, null);
});

test("an unknown notification preference falls back to the quiet default", async () => {
  const h = createHarness({ clearHistory: true, completionNotifications: "loud", autoNotificationsShown: 3 });
  await h.api.performClear("exit");
  await flushAsyncWork();
  assert.equal(h.calls.notificationsCreate.length, 0);
});

test("updating keeps people who already saw notifications quiet; new installs see the introduction", async () => {
  const upgraded = createHarness({ installDate: "2026-07-01T00:00:00.000Z", successfulClearCount: 12, clearHistory: true });
  await upgraded.events.installed.listeners[0]({ reason: "update" });
  assert.equal(upgraded.state.autoNotificationsShown, 3);
  assert.equal(upgraded.state.completionNotifications, "auto");

  const fresh = createHarness({});
  await fresh.events.installed.listeners[0]({ reason: "install" });
  assert.equal(fresh.state.autoNotificationsShown, 0);

  const chosen = createHarness({ successfulClearCount: 12, autoNotificationsShown: 1, completionNotifications: "always" });
  await chosen.events.installed.listeners[0]({ reason: "update" });
  assert.equal(chosen.state.autoNotificationsShown, 1);
  assert.equal(chosen.state.completionNotifications, "always");
});

test("the uninstall survey receives only version, language and coarse usage buckets", async () => {
  const h = createHarness({
    installDate: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(),
    successfulClearCount: 0,
    clearHistory: true,
    excludedSites: ["private.example"]
  });
  await h.events.installed.listeners[0]({ reason: "update" });
  let url = new URL(h.calls.uninstallUrls.at(-1));
  assert.equal(url.origin + url.pathname, "https://kuuloa.com/auto-clear-history/uninstalled");
  assert.deepEqual([...url.searchParams.keys()].sort(), ["age", "lang", "runs", "v"]);
  assert.equal(url.searchParams.get("v"), "9.8.7");
  assert.equal(url.searchParams.get("lang"), "ja");
  assert.equal(url.searchParams.get("age"), "1-6d");
  assert.equal(url.searchParams.get("runs"), "0");
  assert.equal(url.toString().includes("private.example"), false);

  await h.api.performClear("exit");
  await flushAsyncWork();
  url = new URL(h.calls.uninstallUrls.at(-1));
  assert.equal(url.searchParams.get("runs"), "1-2");

  const before = h.calls.uninstallUrls.length;
  await h.api.handleStartup();
  assert.ok(h.calls.uninstallUrls.length > before, "startup refreshes the survey URL");
});

test("localized store names keep the English name and fit the store limit", async () => {
  for (const locale of (await readdir(new URL("_locales/", ROOT), { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name)) {
    const { extName } = JSON.parse(await readFile(new URL(`_locales/${locale}/messages.json`, ROOT), "utf8"));
    assert.ok(extName.message.includes("Auto Clear History on Exit"), `${locale}: English name kept`);
    assert.ok(extName.message.length <= 75, `${locale}: name length`);
  }
});

test("toolbar popup keeps a fixed width instead of following the viewport", async () => {
  const popupHtml = await readFile(new URL("popup.html", ROOT), "utf8");
  const popupJs = await readFile(new URL("popup.js", ROOT), "utf8");
  // Chrome sizes the toolbar popup from its content; a vw-based body width
  // there collapses the popup to a sliver (2.1.0-2.2.0).
  const bodyRule = popupHtml.match(/\n\s*body\s*\{([^}]*)\}/);
  assert.ok(bodyRule, "popup.html has a body rule");
  assert.match(bodyRule[1], /width:\s*360px;/);
  assert.doesNotMatch(bodyRule[1], /vw/);
  assert.match(popupHtml, /html\.fluid-width body \{ width: min\(360px, 100vw\); \}/);
  assert.match(popupJs, /getViews\(\{ type: "popup" \}\)\.includes\(window\)/);
  assert.match(popupJs, /classList\.add\("fluid-width"\)/);
});
