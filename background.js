importScripts("cleanup-core.js");

// ====== デフォルト設定 ======
const DEFAULT_SETTINGS = {
  enabled: true,
  clearHistory: true,
  clearCache: false,
  clearCookies: false,
  clearDownloads: false,
  clearFormData: false,
  clearLocalStorage: false,
  excludedSites: [],
  protectSiteData: false,
  protectedServices: [],
  protectedOrigins: [],
  settingsRevision: 0,
  activeCleanup: null,
  lastCleanupReport: null,
  cleanupReports: [],
  pendingSession: null,
  pendingClearNotification: null,
  lastClearTime: null,
  lastClearTypeKeys: [],
  lastClearTypes: [],
  paused: false,
  pauseUntil: null,
  installDate: null,
  firstSuccessfulClearAt: null,
  successfulClearCount: 0,
  lastSuccessfulClearAt: null,
  lastClearErrorAt: null,
  onboardingCompleted: false,
  completionNotifications: "auto",
  autoNotificationsShown: 0,
  reviewPromptDismissed: false,
  reviewPromptSnoozedUntil: null,
  reviewPromptNegativeUntil: null,
  reviewPromptShownCount: 0,
  reviewPromptPending: false,
  reviewPromptLastShownAt: null,
  reviewPromptLastResponse: null,
  reviewPromptRespondedAt: null
};

const REVIEW_PROMPT_MIN_CLEARS = 5;
const REVIEW_PROMPT_MIN_DAYS = 7;
const REVIEW_PROMPT_RECENT_SUCCESS_DAYS = 14;
const REVIEW_PROMPT_MAX_SHOWS = 2;
const REVIEW_PROMPT_ALARM = "show-review-survey";
const REPORT_RETENTION_ALARM = "expire-cleanup-reports";
const CLEAR_NOTIFICATION_PREFIX = "clear-done-";
// "auto" shows the first few automatic cleanups so people can see the
// extension working, then stays quiet. Manual results are shown in the popup.
const NOTIFICATION_MODES = ["auto", "always", "off"];
const AUTO_NOTIFICATION_LIMIT = 3;
const UNINSTALL_SURVEY_URL = "https://kuuloa.com/auto-clear-history/uninstalled";
const SETTINGS_WINDOW_IDS_KEY = "settingsWindowIds";
const SETTINGS_WINDOW = {
  width: 380,
  height: 620
};
let pendingSettingsWindowCreates = 0;
let clearQueue = Promise.resolve();
const pendingSessionClears = new Map();
const journalReady = initializeCleanupJournal();

function getTypeLabels() {
  const m = chrome.i18n.getMessage;
  return {
    history: m("browsingHistory"), cache: m("cache"), cookies: m("cookies"),
    downloads: m("downloadHistory"), formData: m("formData"),
    localStorage: m("localStorage")
  };
}

// ====== 削除対象の構築 ======
function buildDataToRemove(settings) {
  return {
    history: settings.clearHistory,
    cache: settings.clearCache,
    cookies: settings.clearCookies,
    downloads: settings.clearDownloads,
    formData: settings.clearFormData,
    localStorage: settings.clearLocalStorage
  };
}

function normalizeManualSettings(snapshot) {
  if (!snapshot || typeof snapshot !== "object") return null;
  return CleanupCore.normalizeSettings(snapshot);
}

function normalizeExcludedDomain(value) {
  return CleanupCore.normalizeDomain(value);
}

// Cookieは専用APIで削除する。汎用remove()ではChrome Sync用Cookieが
// 再生成される場合がある。excludeOriginsはCookieに対し登録可能ドメイン単位で効く。
function buildCookieRemovalOptions(excludedSites) {
  const protection = CleanupCore.resolveProtection({ excludedSites });
  if (protection.invalid.length) throw new Error("invalidProtection");
  const options = { since: 0 };
  if (protection.cookieOrigins.length) options.excludeOrigins = protection.cookieOrigins;
  return options;
}

async function writeCleanupReport(report, update = {}) {
  const { cleanupReports = [] } = await chrome.storage.local.get({ cleanupReports: [] });
  const reports = CleanupCore.pruneReports([
    ...(Array.isArray(cleanupReports) ? cleanupReports : []).filter(item => item?.id !== report.id), report
  ]);
  await chrome.storage.local.set({
    cleanupReports: reports,
    lastCleanupReport: reports.at(-1) || null,
    activeCleanup: report.status === "running" ? report : null,
    ...update
  });
  await scheduleReportRetention(reports);
}

async function scheduleReportRetention(reports) {
  // A sleeping/offline browser processes overdue alarms when it next runs.
  // Scheduling must not turn a completed deletion into a failed deletion.
  try {
    if (!reports.length) await chrome.alarms.clear(REPORT_RETENTION_ALARM);
    else await chrome.alarms.create(REPORT_RETENTION_ALARM, {
      when: Math.max(Date.now() + 1000,
        Math.min(...reports.map(report => Date.parse(report.startedAt))) + CleanupCore.REPORT_MAX_AGE + 1000)
    });
  } catch { /* The next worker start or cleanup also prunes the journal. */ }
}

async function initializeCleanupJournal() {
  const { activeCleanup = null, cleanupReports = [], lastCleanupReport = null } =
    await chrome.storage.local.get({ activeCleanup: null, cleanupReports: [], lastCleanupReport: null });
  if (activeCleanup?.id && activeCleanup.status === "running") {
    // A missing completion receipt is not proof that Chrome did not delete data.
    await writeCleanupReport({
      ...activeCleanup, status: "unknown", interruptedAt: new Date().toISOString(),
      items: (Array.isArray(activeCleanup.items) ? activeCleanup.items : []).map(item => ({
        ...item, state: ["pending", "running"].includes(item.state) ? "unknown" : item.state
      }))
    });
  } else {
    const reports = CleanupCore.pruneReports(cleanupReports);
    if (!Array.isArray(cleanupReports) || reports.length !== cleanupReports.length ||
        (lastCleanupReport && !reports.some(item => item.id === lastCleanupReport.id))) {
      await chrome.storage.local.set({ cleanupReports: reports, lastCleanupReport: reports.at(-1) || null });
    }
    await scheduleReportRetention(reports);
  }
}

function enqueueOperation(task) {
  const operation = clearQueue.catch(() => undefined).then(() => journalReady).then(task);
  clearQueue = operation.catch(() => undefined);
  return operation;
}

async function saveCleanupSettings(snapshot, expectedToken) {
  const current = await chrome.storage.local.get(DEFAULT_SETTINGS);
  if (typeof expectedToken !== "string" || CleanupCore.settingsToken(current) !== expectedToken) {
    throw new Error("settingsChanged");
  }
  const settings = normalizeManualSettings(snapshot);
  if (!settings || CleanupCore.resolveProtection(settings).invalid.length) throw new Error("invalidProtection");
  const settingsRevision = (Number.isSafeInteger(current.settingsRevision) ? current.settingsRevision : 0) + 1;
  await chrome.storage.local.set({ ...settings, settingsRevision });
  return { settings, settingsRevision, token: CleanupCore.settingsToken(settings) };
}

async function recordLoginCheck(reportId, serviceId, outcome) {
  const current = await chrome.storage.local.get(DEFAULT_SETTINGS);
  const report = current.lastCleanupReport;
  if (!report || report.id !== reportId || report.status !== "completed" ||
      report.settingsRevision !== current.settingsRevision ||
      !report.protection.serviceIds.includes(serviceId) ||
      !["kept", "signed_out"].includes(outcome)) throw new Error("settingsChanged");
  const updated = {
    ...report, loginChecks: { ...report.loginChecks,
      [serviceId]: { outcome, confirmedBy: "user", checkedAt: new Date().toISOString() }
    }
  };
  await writeCleanupReport(updated);
  return updated;
}

function makeUniqueId(prefix) {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") {
    return `${prefix}-${globalThis.crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function getPendingSession(settings) {
  const pending = settings.pendingSession;
  if (pending && typeof pending.id === "string") {
    return {
      id: pending.id,
      markedAt: Number.isFinite(pending.markedAt) ? pending.markedAt : 0
    };
  }

  // 2.0.5以前の未完了フラグを次回の正常終了/起動で回収する。
  if (settings.pendingClear || settings.lastExitTime) {
    return {
      id: `legacy-${settings.lastExitTime || "pending"}`,
      markedAt: 0
    };
  }
  return null;
}

async function markSessionPending() {
  const pendingSession = {
    id: makeUniqueId("session"),
    markedAt: Date.now()
  };
  await chrome.storage.local.set({
    pendingSession,
    pendingClear: false,
    lastExitTime: null
  });
  return pendingSession;
}

function requestClear(trigger, options = {}) {
  return enqueueOperation(async () => {
    // A previous operation can lose its final storage write without terminating
    // this worker. Reconcile that receipt before replacing activeCleanup.
    await initializeCleanupJournal();
    try {
      return await performClear(trigger, options);
    } catch (error) {
      // If storage becomes available again, show an uncertain receipt now,
      // rather than leaving a finished request displayed as "in progress".
      await initializeCleanupJournal().catch(() => undefined);
      throw error;
    }
  });
}

// ====== メイン削除処理 ======
async function performClear(
  trigger,
  { ignoreAutomationState = false, settingsSnapshot = null, expectedToken = null, sessionId = null } = {}
) {
  await journalReady;
  const storedSettings = await chrome.storage.local.get(DEFAULT_SETTINGS);
  if (expectedToken !== null && CleanupCore.settingsToken(storedSettings) !== expectedToken) {
    throw new Error("settingsChanged");
  }
  const manualSettings = normalizeManualSettings(settingsSnapshot);
  const settings = manualSettings
    ? { ...storedSettings, ...CleanupCore.withCurrentProtection(manualSettings, storedSettings) }
    : storedSettings;
  const startedAt = Date.now();

  // 最後のウィンドウ判定後に新しいウィンドウが開かれた場合は中止する。
  if (trigger === "exit") {
    const windows = await chrome.windows.getAll();
    if (windows.length > 0) return { cleared: false, startedAt };
  }

  // 一時停止チェック
  if (!ignoreAutomationState && settings.paused) {
    if (settings.pauseUntil) {
      const until = new Date(settings.pauseUntil);
      if (until > new Date()) return { cleared: false, startedAt };
      await chrome.storage.local.set({ paused: false, pauseUntil: null });
      chrome.action.setBadgeText({ text: "" });
    } else {
      return { cleared: false, startedAt };
    }
  }

  if (!ignoreAutomationState && !settings.enabled) {
    return { cleared: false, startedAt };
  }

  const plan = CleanupCore.buildPlan(settings);
  if (!plan.steps.length) return { cleared: false, startedAt };
  const report = {
    schema: 1, id: makeUniqueId("cleanup"), trigger, sessionId,
    startedAt: new Date(startedAt).toISOString(), completedAt: null, status: "running",
    settingsRevision: storedSettings.settingsRevision, since: plan.since,
    protection: {
      siteData: plan.protection.protectSiteData, hasProtection: plan.protection.hasProtection,
      serviceIds: plan.protection.serviceIds, customSiteCount: plan.protection.customSiteCount,
      catalogVersion: 1
    },
    items: plan.steps.map(step => ({ type: step.type,
      state: step.blocked ? "blocked" : "pending", protectionApplied: step.protectionApplied })),
    loginChecks: {}, residualCheck: "not_performed"
  };
  await writeCleanupReport(report);
  for (let index = 0; index < plan.steps.length; index += 1) {
    const step = plan.steps[index];
    const item = report.items[index];
    if (step.blocked) continue;
    item.state = "running";
    await writeCleanupReport(report);
    try {
      if (step.method === "removeCookies") await chrome.browsingData.removeCookies(step.options);
      else await chrome.browsingData.remove(step.options, { [step.type]: true });
      item.state = "completed";
    } catch {
      // Do not persist API errors, which may contain private URLs or values.
      item.state = "failed";
    }
    await writeCleanupReport(report);
  }

  // Record the completion time only after every removal API has succeeded.
  const now = new Date().toISOString();
  report.completedAt = now;
  const clearedTypeKeys = report.items.filter(item => item.state === "completed").map(item => item.type);
  if (clearedTypeKeys.length !== report.items.length) {
    report.status = clearedTypeKeys.length ? "partial"
      : report.items.some(item => item.state === "failed") ? "failed" : "blocked";
    await writeCleanupReport(report, { lastClearErrorAt: now });
    throw new Error(report.status === "blocked" ? "invalidProtection" : "cleanupFailed");
  }
  report.status = "completed";
  const clearedTypes = clearedTypeKeys.map((key) => getTypeLabels()[key]);

  const notificationReceipt = {
    id: makeUniqueId("receipt"),
    trigger,
    time: now,
    clearedTypeKeys
  };

  await writeCleanupReport(report, {
    lastClearTime: now,
    lastClearTypeKeys: clearedTypeKeys,
    lastClearTypes: clearedTypes,
    lastClearReason: trigger,
    firstSuccessfulClearAt: settings.firstSuccessfulClearAt || now,
    successfulClearCount: (settings.successfulClearCount || 0) + 1,
    lastSuccessfulClearAt: now,
    lastClearErrorAt: null,
    notifDismissed: null,
    pendingClearNotification: notificationReceipt
  });

  // 削除成功と通知/レビュー表示は別物。後者の失敗で削除を失敗扱いしない。
  void deliverPendingClearNotification(notificationReceipt);
  void registerUninstallSurvey({
    installDate: settings.installDate,
    successfulClearCount: (settings.successfulClearCount || 0) + 1
  });
  void queueReviewSurveyIfEligible(trigger, {
    ...settings,
    firstSuccessfulClearAt: settings.firstSuccessfulClearAt || now,
    successfulClearCount: (settings.successfulClearCount || 0) + 1,
    lastSuccessfulClearAt: now,
    lastClearErrorAt: null
  }).catch(async (error) => {
    await chrome.storage.local.set({ lastReviewPromptErrorAt: new Date().toISOString() });
    console.error("Auto Clear History: failed to queue review survey", error);
  });

  return { cleared: true, startedAt, notificationReceipt, report };
}

async function clearPendingSession(trigger, pendingSession) {
  if (!pendingSession) return { cleared: false, startedAt: Date.now() };
  if (pendingSessionClears.has(pendingSession.id)) {
    return pendingSessionClears.get(pendingSession.id);
  }

  const operation = (async () => {
    await journalReady;
    const { lastCleanupReport = null } = await chrome.storage.local.get({ lastCleanupReport: null });
    // Completion and its session id are committed together. A restart between
    // that commit and acknowledging pendingSession must not delete data twice.
    if (lastCleanupReport?.sessionId === pendingSession.id && lastCleanupReport.status === "completed") {
      return { cleared: true, startedAt: Date.parse(lastCleanupReport.startedAt) };
    }
    return requestClear(trigger, { sessionId: pendingSession.id });
  })().then(async (result) => {
    if (!result.cleared) return result;

    const currentSettings = await chrome.storage.local.get({
      pendingSession: null,
      pendingClear: false,
      lastExitTime: null
    });
    const currentPending = getPendingSession(currentSettings);

    // 削除中に新しいウィンドウが開いた場合、新しい世代は次回用に残す。
    if (
      currentPending &&
      currentPending.id === pendingSession.id
    ) {
      await chrome.storage.local.set({
        pendingSession: null,
        pendingClear: false,
        lastExitTime: null
      });

      // storage.get() と set() の間に開かれたウィンドウの世代を
      // 上書きした可能性があるため、実際にウィンドウが残る場合は再アームする。
      const remainingWindows = await chrome.windows.getAll();
      if (remainingWindows.length > 0) await markSessionPending();
    }
    return result;
  });

  pendingSessionClears.set(pendingSession.id, operation);
  operation.then(
    () => pendingSessionClears.delete(pendingSession.id),
    () => pendingSessionClears.delete(pendingSession.id)
  );
  return operation;
}

// ====== レビュー・フィードバック用アンケート ======
function daysSince(value) {
  if (!value) return 0;
  const time = new Date(value).getTime();
  if (!Number.isFinite(time)) return 0;
  return (Date.now() - time) / (24 * 60 * 60 * 1000);
}

function isReviewSurveyEligible(settings) {
  if (settings.reviewPromptDismissed) return false;
  if (!settings.enabled || settings.paused) return false;
  if ((settings.successfulClearCount || 0) < REVIEW_PROMPT_MIN_CLEARS) return false;
  if ((settings.reviewPromptShownCount || 0) >= REVIEW_PROMPT_MAX_SHOWS) return false;
  if (settings.reviewPromptSnoozedUntil && new Date(settings.reviewPromptSnoozedUntil) > new Date()) return false;
  if (settings.reviewPromptNegativeUntil && new Date(settings.reviewPromptNegativeUntil) > new Date()) return false;
  if (settings.reviewPromptLastResponse === "needs_work" && !settings.reviewPromptNegativeUntil) return false;
  if (!settings.lastSuccessfulClearAt || daysSince(settings.lastSuccessfulClearAt) > REVIEW_PROMPT_RECENT_SUCCESS_DAYS) return false;
  if (settings.lastClearErrorAt && daysSince(settings.lastClearErrorAt) < REVIEW_PROMPT_RECENT_SUCCESS_DAYS) return false;

  const usageStart = settings.installDate || settings.firstSuccessfulClearAt;
  if (daysSince(usageStart) < REVIEW_PROMPT_MIN_DAYS) return false;
  return true;
}

async function queueReviewSurveyIfEligible(trigger, settingsSnapshot) {
  const settings = settingsSnapshot || await chrome.storage.local.get(DEFAULT_SETTINGS);
  if (!isReviewSurveyEligible(settings)) return;

  await chrome.storage.local.set({ reviewPromptPending: true });

  // 終了時に出すと、Chromeを閉じた直後に再度開いてしまうため次回起動へ回す。
  if (trigger === "exit") return;
  chrome.alarms.create(REVIEW_PROMPT_ALARM, { delayInMinutes: 0.08 });
}

async function showReviewSurveyIfPending() {
  const settings = await chrome.storage.local.get(DEFAULT_SETTINGS);
  if (!settings.reviewPromptPending && !isReviewSurveyEligible(settings)) return;

  if (!isReviewSurveyEligible(settings)) {
    await chrome.storage.local.set({ reviewPromptPending: false });
    return;
  }

  await chrome.storage.local.set({
    reviewPromptPending: false,
    reviewPromptShownCount: (settings.reviewPromptShownCount || 0) + 1,
    reviewPromptLastShownAt: new Date().toISOString()
  });

  await chrome.windows.create({
    url: chrome.runtime.getURL("review.html"),
    type: "popup",
    width: 420,
    height: 560,
    focused: true
  });
}

// ====== デスクトップ通知 ======
function normalizeNotificationMode(value) {
  return NOTIFICATION_MODES.includes(value) ? value : "auto";
}

function planClearNotification(settings, trigger) {
  const mode = normalizeNotificationMode(settings.completionNotifications);
  if (mode === "off") return { show: false };
  if (mode === "always") return { show: true, last: false, countsTowardLimit: false };
  if (trigger === "manual") return { show: false };
  const shown = Number.isSafeInteger(settings.autoNotificationsShown)
    ? Math.max(0, settings.autoNotificationsShown) : 0;
  if (shown >= AUTO_NOTIFICATION_LIMIT) return { show: false };
  return { show: true, last: shown + 1 === AUTO_NOTIFICATION_LIMIT, countsTowardLimit: true, shown };
}

async function showClearNotification(receipt, { deferred = false, last = false } = {}) {
  const m = chrome.i18n.getMessage;
  const trigger = receipt.trigger;
  const clearedTypes = Array.isArray(receipt.clearedTypeKeys)
    ? receipt.clearedTypeKeys.map((key) => getTypeLabels()[key]).filter(Boolean)
    : (receipt.clearedTypes || []);
  const triggerLabel = {
    exit: m("desktopNotifExit"),
    startup: m("desktopNotifStartup"),
    manual: m("desktopNotifManual")
  }[trigger] || trigger;

  const completedAt = new Date(receipt.time || Date.now());
  const timeStr = completedAt.toLocaleString(undefined, {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit"
  });
  const notificationId = CLEAR_NOTIFICATION_PREFIX + receipt.id;
  const isExitNotification = trigger === "exit";
  const clearedTypeText = clearedTypes.join(", ");
  const notificationOptions = {
    type: "basic",
    iconUrl: "icons/icon128.png",
    title: isExitNotification
      ? m(deferred ? "desktopNotifDeferredTitle" : "desktopNotifExitTitle")
      : m("desktopNotifTitle"),
    message: isExitNotification
      ? m(deferred ? "desktopNotifDeferredBody" : "desktopNotifExitBody", [timeStr])
      : trigger === "startup"
        ? m("desktopNotifRecoveryBody", [timeStr])
        : m("desktopNotifBody", [triggerLabel, timeStr, clearedTypeText]),
    // A completion receipt should not stay on screen until clicked.
    priority: 0,
    requireInteraction: false,
    buttons: [
      { title: m("desktopNotifSettings") }
    ]
  };

  if (last) {
    notificationOptions.contextMessage = m("desktopNotifAutoLast");
  } else if (clearedTypeText) {
    notificationOptions.contextMessage = m("desktopNotifContext", [clearedTypeText]);
  }

  await chrome.notifications.create(notificationId, notificationOptions);
}

async function acknowledgeClearNotification(receipt, update = {}) {
  const { pendingClearNotification = null } = await chrome.storage.local.get({
    pendingClearNotification: null
  });
  if (pendingClearNotification && pendingClearNotification.id === receipt.id) {
    update = { ...update, pendingClearNotification: null };
  }
  if (Object.keys(update).length) await chrome.storage.local.set(update);
}

async function deliverPendingClearNotification(receipt, options = {}) {
  if (!receipt || typeof receipt.id !== "string") return false;

  try {
    const settings = await chrome.storage.local.get({
      completionNotifications: DEFAULT_SETTINGS.completionNotifications,
      autoNotificationsShown: DEFAULT_SETTINGS.autoNotificationsShown
    });
    const plan = planClearNotification(settings, receipt.trigger);
    if (!plan.show) {
      await acknowledgeClearNotification(receipt);
      return false;
    }
    await showClearNotification(receipt, { ...options, last: plan.last });
    await acknowledgeClearNotification(receipt, {
      lastNotificationErrorAt: null,
      ...(plan.countsTowardLimit ? { autoNotificationsShown: plan.shown + 1 } : {})
    });
    return true;
  } catch (error) {
    await chrome.storage.local.set({ lastNotificationErrorAt: new Date().toISOString() });
    console.error("Auto Clear History: failed to show completion notification", error);
    return false;
  }
}

async function rememberSettingsWindowId(windowId) {
  if (typeof windowId !== "number") return;
  const data = await chrome.storage.local.get({ [SETTINGS_WINDOW_IDS_KEY]: [] });
  const ids = data[SETTINGS_WINDOW_IDS_KEY].filter((id) => typeof id === "number");
  if (!ids.includes(windowId)) ids.push(windowId);
  await chrome.storage.local.set({ [SETTINGS_WINDOW_IDS_KEY]: ids });
}

async function forgetSettingsWindowId(windowId) {
  const data = await chrome.storage.local.get({ [SETTINGS_WINDOW_IDS_KEY]: [] });
  const ids = data[SETTINGS_WINDOW_IDS_KEY].filter((id) => typeof id === "number");
  const nextIds = ids.filter((id) => id !== windowId);
  if (nextIds.length !== ids.length) {
    await chrome.storage.local.set({ [SETTINGS_WINDOW_IDS_KEY]: nextIds });
    return true;
  }
  return false;
}

async function openSettingsPopup() {
  pendingSettingsWindowCreates += 1;
  setTimeout(() => {
    pendingSettingsWindowCreates = Math.max(0, pendingSettingsWindowCreates - 1);
  }, 3000);

  try {
    const settingsWindow = await chrome.windows.create({
      url: chrome.runtime.getURL("popup.html"),
      type: "popup",
      width: SETTINGS_WINDOW.width,
      height: SETTINGS_WINDOW.height,
      focused: true
    });
    await rememberSettingsWindowId(settingsWindow.id);
  } catch (error) {
    pendingSettingsWindowCreates = Math.max(0, pendingSettingsWindowCreates - 1);
    throw error;
  }
}

async function handleClearNotificationAction(notificationId) {
  if (!notificationId.startsWith(CLEAR_NOTIFICATION_PREFIX)) return;
  await openSettingsPopup();
  await chrome.notifications.clear(notificationId);
}

chrome.notifications.onClicked.addListener((notificationId) => {
  handleClearNotificationAction(notificationId).catch((err) => {
    console.error("Auto Clear History: failed to open settings from notification", err);
  });
});

chrome.notifications.onButtonClicked.addListener((notificationId, buttonIndex) => {
  if (buttonIndex !== 0) return;
  handleClearNotificationAction(notificationId).catch((err) => {
    console.error("Auto Clear History: failed to open settings from notification button", err);
  });
});

// ====== ウィンドウ閉じ検知（ベストエフォート） ======
async function handleWindowRemoved(windowId) {
  const wasExtensionWindow = await forgetSettingsWindowId(windowId);
  // セッション世代を先に捕まえる。getAll()の後に新規ウィンドウが
  // 開いてその新世代を読むと、稼働中のセッションを削除してしまうため。
  const state = await chrome.storage.local.get({
    pendingSession: null,
    pendingClear: false,
    lastExitTime: null
  });
  let pendingSession = getPendingSession(state);

  const windows = await chrome.windows.getAll();
  if (windows.length > 0) return;

  // 通知から開いた拡張自身のウィンドだけを閉じた場合は再削除しない。
  if (wasExtensionWindow && !pendingSession) return;
  if (!pendingSession) pendingSession = await markSessionPending();

  // Chromeプロセスが先に終了した場合は、pendingSessionを
  // 残したままにし、次回起動直後に同じ削除を再試行する。
  await clearPendingSession("exit", pendingSession);
}

chrome.windows.onRemoved.addListener((windowId) => {
  handleWindowRemoved(windowId).catch(async (error) => {
    await chrome.storage.local.set({ lastClearErrorAt: new Date().toISOString() });
    console.error("Auto Clear History: exit clear failed", error);
  });
});

// ====== 起動時フォールバック ======
async function handleStartup() {
  await journalReady;
  const settings = await chrome.storage.local.get({
    ...DEFAULT_SETTINGS,
    pendingClear: false,
    lastExitTime: null
  });

  if (settings.paused) {
    await chrome.action.setBadgeText({ text: "||" });
    await chrome.action.setBadgeBackgroundColor({ color: "#ff9800" });
  }
  await registerUninstallSurvey(settings);

  // 終了中にOS通知まで到達できなかった場合は、次回起動時に再表示する。
  if (settings.pendingClearNotification) {
    await deliverPendingClearNotification(settings.pendingClearNotification, { deferred: true });
  }

  const pendingSession = getPendingSession(settings);
  try {
    if (pendingSession) await clearPendingSession("startup", pendingSession);
  } finally {
    // onCreatedと削除完了が競合しても、現セッション用の新世代を必ず残す。
    await markSessionPending();
  }

  if (settings.reviewPromptPending) {
    chrome.alarms.create(REVIEW_PROMPT_ALARM, { delayInMinutes: 0.08 });
  }
}

chrome.runtime.onStartup.addListener(() => {
  handleStartup().catch(async (error) => {
    await chrome.storage.local.set({ lastClearErrorAt: new Date().toISOString() });
    console.error("Auto Clear History: startup clear failed", error);
  });
});

// ====== ウィンドウ作成時: 現セッションの未完了世代を保存 ======
async function handleWindowCreated(createdWindow) {
  if (createdWindow.type === "popup" && pendingSettingsWindowCreates > 0) {
    pendingSettingsWindowCreates -= 1;
    return;
  }

  await markSessionPending();
  const { reviewPromptPending = false } = await chrome.storage.local.get({ reviewPromptPending: false });
  if (reviewPromptPending) {
    chrome.alarms.create(REVIEW_PROMPT_ALARM, { delayInMinutes: 0.08 });
  }
}

chrome.windows.onCreated.addListener((createdWindow) => {
  handleWindowCreated(createdWindow).catch((error) => {
    console.error("Auto Clear History: failed to mark active session", error);
  });
});

// ====== アンインストール時アンケート ======
// Only the extension version, Chrome UI language and two coarse usage buckets
// are passed. No browsing data, settings, sites or identifiers are included.
function installAgeBucket(installDate) {
  const days = daysSince(installDate);
  if (!installDate || days < 1) return "0d";
  if (days < 7) return "1-6d";
  if (days < 30) return "7-29d";
  return "30d+";
}

function cleanupRunsBucket(count) {
  const runs = Number.isSafeInteger(count) ? count : 0;
  if (runs <= 0) return "0";
  if (runs <= 2) return "1-2";
  if (runs <= 9) return "3-9";
  return "10+";
}

function buildUninstallSurveyUrl(settings) {
  const url = new URL(UNINSTALL_SURVEY_URL);
  url.searchParams.set("v", chrome.runtime.getManifest().version);
  url.searchParams.set("lang", chrome.i18n.getUILanguage?.() || "en");
  url.searchParams.set("age", installAgeBucket(settings.installDate));
  url.searchParams.set("runs", cleanupRunsBucket(settings.successfulClearCount));
  return url.toString();
}

async function registerUninstallSurvey(settingsSnapshot = null) {
  try {
    const settings = settingsSnapshot ||
      await chrome.storage.local.get({ installDate: null, successfulClearCount: 0 });
    await chrome.runtime.setUninstallURL(buildUninstallSurveyUrl(settings));
  } catch (error) {
    console.error("Auto Clear History: failed to set uninstall survey URL", error);
  }
}

// ====== インストール時 ======
chrome.runtime.onInstalled.addListener(async () => {
  await journalReady;
  const existing = await chrome.storage.local.get(null);
  const toSet = {};
  for (const [key, val] of Object.entries(DEFAULT_SETTINGS)) {
    if (!(key in existing)) toSet[key] = val;
  }
  if (!existing.installDate) {
    toSet.installDate = new Date().toISOString();
  }
  // Before 2.2.0 every cleanup showed a notification. People who have already
  // seen the introductory ones should not get them again after updating.
  if (!("autoNotificationsShown" in existing)) {
    const previousRuns = Number.isSafeInteger(existing.successfulClearCount) ? existing.successfulClearCount : 0;
    toSet.autoNotificationsShown = Math.min(Math.max(0, previousRuns), AUTO_NOTIFICATION_LIMIT);
  }
  // Chrome 144以降は拡張APIからパスワードを削除できない。
  toSet.clearPasswords = false;
  if (Object.keys(toSet).length > 0) {
    await chrome.storage.local.set(toSet);
  }
  await markSessionPending();
  await registerUninstallSurvey({ ...existing, ...toSet });
});

// ====== ポップアップからの操作 ======
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== "object") return false;
  if (msg.action === "saveSettings") {
    enqueueOperation(() => saveCleanupSettings(msg.settings, msg.expectedToken))
      .then(result => sendResponse({ ok: true, ...result }))
      .catch(error => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (msg.action === "recordLoginCheck") {
    enqueueOperation(() => recordLoginCheck(msg.reportId, msg.serviceId, msg.outcome))
      .then(report => sendResponse({ ok: true, report }))
      .catch(error => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (msg.action === "getCleanupReport") {
    journalReady.then(async () => {
      const state = await chrome.storage.local.get(DEFAULT_SETTINGS);
      const reports = CleanupCore.pruneReports(state.cleanupReports);
      const lastCleanupReport = reports.at(-1) || null;
      return { report: lastCleanupReport, settingsRevision: state.settingsRevision };
    }).then(result => sendResponse({ ok: true, ...result }))
      .catch(() => sendResponse({ ok: false, error: "reportUnavailable" }));
    return true;
  }
  if (msg.action === "pause") {
    handlePause(msg.duration)
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: String(error) }));
    return true;
  }
  if (msg.action === "resume") {
    handleResume()
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: String(error) }));
    return true;
  }
  if (msg.action === "clearNow") {
    const settingsSnapshot = normalizeManualSettings(msg.settings);
    if (!settingsSnapshot) {
      sendResponse({ ok: false, error: "Missing confirmed settings" });
      return false;
    }
    requestClear("manual", { ignoreAutomationState: true, settingsSnapshot, expectedToken: msg.expectedToken ?? null })
      .then((result) => sendResponse({ ok: true, cleared: result.cleared, report: result.report }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
});

async function handlePause(durationMinutes) {
  let pauseUntil = null;
  await chrome.alarms.clear("pause-resume");
  if (durationMinutes > 0) {
    pauseUntil = new Date(Date.now() + durationMinutes * 60 * 1000).toISOString();
    chrome.alarms.create("pause-resume", { delayInMinutes: durationMinutes });
  }
  await chrome.storage.local.set({ paused: true, pauseUntil });
  chrome.action.setBadgeText({ text: "||" });
  chrome.action.setBadgeBackgroundColor({ color: "#ff9800" });
}

async function handleResume() {
  await chrome.alarms.clear("pause-resume");
  await chrome.storage.local.set({ paused: false, pauseUntil: null });
  chrome.action.setBadgeText({ text: "" });
}

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === REPORT_RETENTION_ALARM) {
    await enqueueOperation(() => initializeCleanupJournal());
  }
  if (alarm.name === "pause-resume") {
    await chrome.storage.local.set({ paused: false, pauseUntil: null });
    chrome.action.setBadgeText({ text: "" });
  }
  if (alarm.name === REVIEW_PROMPT_ALARM) {
    await showReviewSurveyIfPending();
  }
});
