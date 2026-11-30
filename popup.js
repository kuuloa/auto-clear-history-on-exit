// The toolbar popup keeps its fixed width; windows and tabs can be narrower.
(() => {
  let isToolbarPopup = true;
  try { isToolbarPopup = chrome.extension.getViews({ type: "popup" }).includes(window); } catch { /* keep fixed */ }
  if (!isToolbarPopup) document.documentElement.classList.add("fluid-width");
})();

const TOGGLE_KEYS = [
  "enabled", "clearHistory", "clearCache", "clearCookies",
  "clearDownloads", "clearFormData", "clearLocalStorage"
];

const CLEAR_TYPE_MESSAGE_KEYS = {
  history: "browsingHistory",
  cache: "cache",
  cookies: "cookies",
  downloads: "downloadHistory",
  formData: "formData",
  localStorage: "localStorage"
};

const PRESETS = {
  safe: {
    clearHistory: true,
    clearCache: false,
    clearCookies: false,
    clearDownloads: false,
    clearFormData: false,
    clearLocalStorage: false
  },
  standard: {
    clearHistory: true,
    clearCache: true,
    clearCookies: false,
    clearDownloads: false,
    clearFormData: false,
    clearLocalStorage: false
  },
  strong: {
    clearHistory: true,
    clearCache: true,
    clearCookies: true,
    clearDownloads: true,
    clearFormData: true,
    clearLocalStorage: true
  }
};

const msg = chrome.i18n.getMessage;
let savedSettings = CleanupCore.normalizeSettings();
let draftSettings = CleanupCore.normalizeSettings();
let savedToken = CleanupCore.settingsToken(savedSettings);
let settingsRevision = 0;
let confirmation = null;
let busy = false;
let saving = false;
let latestReport = null;
let reportRequestId = 0;

function applyI18n() {
  document.documentElement.lang = chrome.i18n.getUILanguage();
  document.documentElement.dir = msg("@@bidi_dir") || "ltr";
  document.querySelectorAll("[data-i18n]").forEach(el => {
    const key = el.getAttribute("data-i18n");
    const text = msg(key);
    if (text) el.textContent = text;
  });
  document.querySelectorAll("[data-i18n-placeholder]").forEach(el => {
    const key = el.getAttribute("data-i18n-placeholder");
    const text = msg(key);
    if (text) el.placeholder = text;
  });

}

document.addEventListener("DOMContentLoaded", async () => {
  applyI18n();
  await loadSettings();
  setupToggleListeners();
  setupTabs();
  setupPresets();
  setupPause();
  setupExclude();
  setupClearNow();
  setupProtection();
  setupConfirmation();
  await setupNotificationMode();
  await showLastClearSummary();
  await showNotification();
  await setupOnboarding();
  await loadExcludedSites();
  chrome.storage.onChanged.addListener(async (changes, area) => {
    if (area !== "local") return;
    if (changes.lastCleanupReport || changes.lastClearTime || changes.lastClearErrorAt) {
      await showLastClearSummary();
      await showNotification();
    }
    if (!saving && CleanupCore.CONFIG_KEYS.some(key => key in changes)) {
      closeConfirmation();
      if (isDirty()) showStatus("settingsChanged", 0);
      else await loadSettings();
      await showLastClearSummary();
    }
  });
});

async function loadSettings() {
  const settings = await chrome.storage.local.get({ ...CleanupCore.DEFAULTS, enabled: true, settingsRevision: 0 });
  savedSettings = CleanupCore.normalizeSettings(settings);
  draftSettings = CleanupCore.normalizeSettings(settings);
  savedToken = CleanupCore.settingsToken(settings);
  settingsRevision = settings.settingsRevision;
  for (const key of TOGGLE_KEYS) {
    const el = document.getElementById(key);
    if (el) el.checked = settings[key] ?? (key === "enabled" || key === "clearHistory");
  }
  updatePresetSelection();
  renderSettings();
  renderReport();
}

function getToggleValuesFromInputs() {
  const values = {};
  for (const key of TOGGLE_KEYS) {
    const el = document.getElementById(key);
    if (el) values[key] = el.checked;
  }
  return values;
}

function buildDataToRemove(settings) {
  return {
    history: settings.clearHistory ?? true,
    cache: settings.clearCache ?? false,
    cookies: settings.clearCookies ?? false,
    downloads: settings.clearDownloads ?? false,
    formData: settings.clearFormData ?? false,
    localStorage: settings.clearLocalStorage ?? false
  };
}

function getStoredClearTypeLabels(data) {
  if (Array.isArray(data.lastClearTypeKeys) && data.lastClearTypeKeys.length > 0) {
    return data.lastClearTypeKeys
      .map((key) => msg(CLEAR_TYPE_MESSAGE_KEYS[key]))
      .filter(Boolean);
  }
  return data.lastClearTypes || [];
}

function setupToggleListeners() {
  for (const key of TOGGLE_KEYS) {
    const el = document.getElementById(key);
    if (!el) continue;
    el.addEventListener("change", async () => {
      if (key === "clearCookies" && el.checked) {
        if (!confirm(msg("confirmCookiesEnable"))) {
          el.checked = false;
          return;
        }
      }
      if (key === "enabled") await chrome.storage.local.set({ enabled: el.checked });
      else {
        draftSettings[key] = el.checked;
        draftChanged();
      }
      updatePresetSelection();
    });
  }
}

// Notification preference is not a deletion setting: it applies immediately,
// like the enable switch, and never enters the review-and-save draft.
const NOTIFICATION_MODES = ["auto", "always", "off"];

async function setupNotificationMode() {
  const select = document.getElementById("completionNotifications");
  if (!select) return;
  const { completionNotifications } = await chrome.storage.local.get({ completionNotifications: "auto" });
  select.value = NOTIFICATION_MODES.includes(completionNotifications) ? completionNotifications : "auto";
  select.addEventListener("change", async () => {
    if (!NOTIFICATION_MODES.includes(select.value)) return;
    await chrome.storage.local.set({ completionNotifications: select.value });
    showStatus("notificationModeSaved");
  });
}

function activateTab(tabName) {
  document.querySelectorAll(".tab").forEach(tab => {
    tab.classList.toggle("active", tab.dataset.tab === tabName);
    tab.setAttribute("aria-selected", String(tab.dataset.tab === tabName));
  });
  document.querySelectorAll(".tab-content").forEach(content => {
    content.classList.toggle("active", content.id === "tab-" + tabName);
  });
}

function setupTabs() {
  document.querySelectorAll(".tab").forEach(tab => {
    tab.addEventListener("click", () => activateTab(tab.dataset.tab));
  });
}

function setupPresets() {
  document.querySelectorAll(".preset-btn").forEach(button => {
    button.addEventListener("click", () => applyPreset(button.dataset.preset));
  });
  updatePresetSelection();
}

async function applyPreset(presetName) {
  const preset = PRESETS[presetName];
  if (!preset) return;

  if (preset.clearCookies) {
    if (!confirm(msg("confirmStrongPreset"))) return;
  }

  for (const [key, value] of Object.entries(preset)) {
    const el = document.getElementById(key);
    if (el) el.checked = value;
  }

  Object.assign(draftSettings, preset);
  draftChanged();
  updatePresetSelection();
  showStatus("unsavedChanges");
}

function detectPreset(settings) {
  for (const [presetName, preset] of Object.entries(PRESETS)) {
    const matches = Object.entries(preset).every(([key, value]) => {
      const fallback = key === "clearHistory";
      return (settings[key] ?? fallback) === value;
    });
    if (matches) return presetName;
  }
  return "";
}

function updatePresetSelection() {
  const settings = getToggleValuesFromInputs();
  const activePreset = detectPreset(settings);
  document.querySelectorAll(".preset-btn").forEach(button => {
    button.classList.toggle("active", button.dataset.preset === activePreset);
  });
}

async function showLastClearSummary() {
  const requestId = ++reportRequestId;
  try {
    const response = await chrome.runtime.sendMessage({ action: "getCleanupReport" });
    if (requestId !== reportRequestId) return;
    if (response?.ok) {
      latestReport = response.report;
      settingsRevision = response.settingsRevision;
      renderReport();
      if (latestReport) {
        const summary = document.getElementById("lastClearSummary");
        summary.classList.toggle("empty", latestReport.status === "running");
        summary.classList.toggle("error", !["running", "completed"].includes(latestReport.status));
        document.getElementById("lastClearTitle").textContent = reportStatusLabel(latestReport.status);
        document.getElementById("lastClearDetail").textContent = formatTime(latestReport.completedAt || latestReport.startedAt);
        return;
      }
    }
  } catch { /* Older completion fields remain available if the worker is unavailable. */ }
  const data = await chrome.storage.local.get([
    "lastClearTime", "lastClearTypeKeys", "lastClearTypes", "lastClearReason", "lastClearErrorAt"
  ]);
  if (requestId !== reportRequestId) return;
  const summaryEl = document.getElementById("lastClearSummary");
  const titleEl = document.getElementById("lastClearTitle");
  const detailEl = document.getElementById("lastClearDetail");
  if (!summaryEl || !titleEl || !detailEl) return;

  const lastSuccessMs = data.lastClearTime ? new Date(data.lastClearTime).getTime() : 0;
  const lastErrorMs = data.lastClearErrorAt ? new Date(data.lastClearErrorAt).getTime() : 0;
  if (Number.isFinite(lastErrorMs) && lastErrorMs > lastSuccessMs) {
    const errorTime = new Date(lastErrorMs).toLocaleString(undefined, {
      month: "short", day: "numeric", hour: "2-digit", minute: "2-digit"
    });
    summaryEl.classList.remove("empty");
    summaryEl.classList.add("error");
    titleEl.textContent = msg("lastClearFailedTitle", [errorTime]);
    detailEl.textContent = msg("lastClearFailedDetail");
    return;
  }

  summaryEl.classList.remove("error");

  if (!data.lastClearTime) {
    summaryEl.classList.add("empty");
    titleEl.textContent = msg("lastClearEmptyTitle");
    detailEl.textContent = msg("lastClearEmptyDetail");
    return;
  }

  const date = new Date(data.lastClearTime);
  const timeStr = date.toLocaleString(undefined, {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit"
  });
  const reasonMap = {
    exit: msg("notifExit"),
    startup: msg("notifStartup"),
    startup_fallback: msg("notifStartup"),
    manual: msg("notifManual")
  };
  const reason = reasonMap[data.lastClearReason] || msg("notifAuto");
  const types = getStoredClearTypeLabels(data).join(", ");

  summaryEl.classList.remove("empty");
  titleEl.textContent = msg("lastClearTitle", [timeStr]);
  detailEl.textContent = types
    ? msg("lastClearDetail", [reason, types])
    : reason;
}

async function showNotification() {
  const data = await chrome.storage.local.get([
    "lastClearTime", "lastClearTypeKeys", "lastClearTypes", "lastClearReason", "lastClearErrorAt", "notifDismissed"
  ]);
  const successMs = data.lastClearTime ? new Date(data.lastClearTime).getTime() : 0;
  const errorMs = data.lastClearErrorAt ? new Date(data.lastClearErrorAt).getTime() : 0;
  if (
    (latestReport && latestReport.status !== "completed") ||
    !data.lastClearTime ||
    data.notifDismissed === data.lastClearTime ||
    (Number.isFinite(errorMs) && errorMs > successMs)
  ) {
    const notifEl = document.getElementById("notification");
    if (notifEl) notifEl.style.display = "none";
    return;
  }

  const date = new Date(data.lastClearTime);
  const timeStr = date.toLocaleString(undefined, {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit"
  });

  const reasonMap = {
    exit: msg("notifExit"),
    startup: msg("notifStartup"),
    startup_fallback: msg("notifStartup"),
    manual: msg("notifManual")
  };
  const reason = reasonMap[data.lastClearReason] || msg("notifAuto");
  const types = getStoredClearTypeLabels(data).join(", ");

  const notifEl = document.getElementById("notification");
  const titleEl = document.getElementById("notifTitle");
  const detailEl = document.getElementById("notifDetail");
  const closeEl = document.getElementById("notifClose");
  if (!notifEl || !titleEl || !detailEl || !closeEl) return;

  titleEl.textContent = `${reason} (${timeStr})`;
  detailEl.textContent = types ? msg("notifDeleted", [types]) : "";
  notifEl.style.display = "block";

  closeEl.onclick = () => {
    notifEl.style.display = "none";
    chrome.storage.local.set({ notifDismissed: data.lastClearTime });
  };
}

async function setupOnboarding() {
  const onboardingEl = document.getElementById("onboarding");
  if (!onboardingEl) return;

  const { onboardingCompleted = false } = await chrome.storage.local.get({ onboardingCompleted: false });
  if (!onboardingCompleted) onboardingEl.classList.add("show");

  document.getElementById("onboardingDone")?.addEventListener("click", async () => {
    await completeOnboarding();
  });

  document.getElementById("onboardingKeepLogins")?.addEventListener("click", async () => {
    await completeOnboarding();
    activateTab("exclude");
  });
}

async function completeOnboarding() {
  await chrome.storage.local.set({ onboardingCompleted: true });
  document.getElementById("onboarding")?.classList.remove("show");
}

function setupPause() {
  const pauseToggle = document.getElementById("pauseToggle");
  const pauseMenu = document.getElementById("pauseMenu");
  const pauseRow = document.getElementById("pauseRow");
  const resumeBtn = document.getElementById("resumeBtn");
  if (!pauseToggle || !pauseMenu || !pauseRow || !resumeBtn) return;

  chrome.storage.local.get({ paused: false, pauseUntil: null }, (data) => {
    if (data.paused) {
      pauseRow.classList.add("active");
      const statusEl = document.getElementById("pauseStatus");
      if (statusEl) {
        if (data.pauseUntil) {
          const until = new Date(data.pauseUntil);
          const timeStr = until.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
          statusEl.textContent = msg("pausedUntil", [timeStr]);
        } else {
          statusEl.textContent = msg("pausedManual");
        }
      }
    }
  });

  pauseToggle.addEventListener("click", () => {
    pauseMenu.classList.toggle("show");
  });

  document.querySelectorAll(".pause-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      const duration = btn.dataset.duration === "today"
        ? minutesUntilEndOfToday()
        : parseInt(btn.dataset.duration, 10);
      chrome.runtime.sendMessage({ action: "pause", duration });
      pauseMenu.classList.remove("show");
      pauseRow.classList.add("active");
      const statusEl = document.getElementById("pauseStatus");
      if (statusEl) {
        if (duration > 0) {
          const until = new Date(Date.now() + duration * 60 * 1000);
          const timeStr = until.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
          statusEl.textContent = msg("pausedUntil", [timeStr]);
        } else {
          statusEl.textContent = msg("pausedManual");
        }
      }
    });
  });

  resumeBtn.addEventListener("click", () => {
    chrome.runtime.sendMessage({ action: "resume" });
    pauseRow.classList.remove("active");
  });
}

function minutesUntilEndOfToday() {
  const now = new Date();
  const tomorrow = new Date(
    now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 0, 0
  );
  return Math.max(1, Math.ceil((tomorrow.getTime() - now.getTime()) / (60 * 1000)));
}

function setupExclude() {
  const addBtn = document.getElementById("addExclude");
  const input = document.getElementById("excludeInput");
  if (!addBtn || !input) return;

  addBtn.addEventListener("click", addSite);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") addSite();
  });

  document.querySelectorAll(".quick-keep-btn").forEach(button => {
    button.addEventListener("click", async () => {
      const domains = (button.dataset.domains || "").split(",").map(normalizeDomain).filter(Boolean);
      const changed = await addSites(domains);
      showStatus(changed ? "keepAdded" : "keepAlreadyAdded");
    });
  });
}

async function loadExcludedSites() {
  renderExcludeList(draftSettings.excludedSites);
}

function renderExcludeList(sites) {
  const list = document.getElementById("excludeList");
  const emptyMsg = document.getElementById("emptyMsg");
  if (!list || !emptyMsg) return;
  list.innerHTML = "";

  if (sites.length === 0) {
    emptyMsg.style.display = "block";
    return;
  }
  emptyMsg.style.display = "none";

  for (const site of sites) {
    const li = document.createElement("li");
    const domain = document.createElement("span");
    domain.className = "domain";
    domain.textContent = typeof site === "string" ? site : msg("invalidDomain");
    li.appendChild(domain);

    const btn = document.createElement("button");
    btn.className = "btn-remove";
    btn.textContent = "\u00d7";
    btn.setAttribute("aria-label", msg("removeProtection", [domain.textContent]));
    btn.addEventListener("click", () => removeSite(site));
    li.appendChild(btn);

    list.appendChild(li);
  }
}

function normalizeDomain(value) {
  return CleanupCore.normalizeDomain(value);
}

async function addSite() {
  const input = document.getElementById("excludeInput");
  if (!input) return;

  const domain = normalizeDomain(input.value);
  if (!domain) {
    showStatus("invalidDomain");
    return;
  }

  const changed = await addSites([domain]);
  input.value = "";
  showStatus(changed ? "keepAdded" : "keepAlreadyAdded");
}

async function addSites(domains) {
  const normalized = domains.map(normalizeDomain).filter(Boolean);
  if (normalized.length === 0) return false;

  const { excludedSites = [] } = draftSettings;
  const updated = [...excludedSites];
  let changed = false;

  for (const domain of normalized) {
    if (!updated.includes(domain)) {
      updated.push(domain);
      changed = true;
    }
  }

  if (!changed) return false;
  updated.sort((a, b) => String(a).localeCompare(String(b)));
  draftSettings.excludedSites = updated;
  draftChanged();
  return true;
}

async function removeSite(domain) {
  draftSettings.excludedSites = draftSettings.excludedSites.filter(site => site !== domain);
  draftChanged();
}

function setupClearNow() {
  const clearBtn = document.getElementById("clearNow");
  if (!clearBtn) return;

  clearBtn.addEventListener("click", () => openConfirmation("clear"));
}

function isDirty() { return CleanupCore.settingsToken(draftSettings) !== savedToken; }

function draftChanged() {
  closeConfirmation();
  renderSettings();
}

function renderSettings() {
  for (const key of Object.values(CleanupCore.DATA_KEYS)) {
    const input = document.getElementById(key);
    if (input) input.checked = draftSettings[key];
  }
  const protect = document.getElementById("protectSiteData");
  if (protect) protect.checked = draftSettings.protectSiteData;
  document.getElementById("saveBar").hidden = !isDirty();
  document.getElementById("clearNow").disabled = busy || isDirty() || !CleanupCore.buildPlan(savedSettings).steps.length;
  document.getElementById("reviewChanges").disabled = busy;
  renderExcludeList(draftSettings.excludedSites);
  renderOrigins();
  renderServiceChoices();
  renderDiagnostics(document.getElementById("settingsDiagnostics"), CleanupCore.buildPlan(draftSettings));
  updatePresetSelection();
}

function renderServiceChoices() {
  const list = document.getElementById("serviceChoices");
  list.replaceChildren();
  for (const service of CleanupCore.SERVICES) {
    const wrapper = document.createElement("div");
    wrapper.className = "service-choice";
    const label = document.createElement("label");
    const input = document.createElement("input");
    input.type = "checkbox";
    input.dataset.service = service.id;
    input.checked = draftSettings.protectedServices.includes(service.id);
    input.addEventListener("change", () => {
      draftSettings.protectedServices = draftSettings.protectedServices.filter(id => id !== service.id);
      if (input.checked) {
        draftSettings.protectedServices.push(service.id);
        draftSettings.protectSiteData = true;
      }
      draftChanged();
    });
    label.append(input, document.createTextNode(service.name));
    const details = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = msg("protectionScope");
    const note = document.createElement("p");
    note.textContent = msg(service.noteKey);
    const origins = document.createElement("p");
    origins.className = "origin-text";
    origins.textContent = service.origins.join("\n");
    details.append(summary, note, origins);
    wrapper.append(label, details);
    list.append(wrapper);
  }
  for (const unknown of draftSettings.protectedServices.filter(id => !CleanupCore.SERVICES.some(s => s.id === id))) {
    const button = document.createElement("button");
    button.className = "btn-sm secondary";
    button.textContent = msg("removeInvalidProtection");
    button.addEventListener("click", () => {
      draftSettings.protectedServices = draftSettings.protectedServices.filter(id => id !== unknown);
      draftChanged();
    });
    list.append(button);
  }
}

function renderOrigins() {
  const list = document.getElementById("originList");
  list.replaceChildren();
  draftSettings.protectedOrigins.forEach((origin, index) => {
    const li = document.createElement("li");
    const text = document.createElement("span");
    text.textContent = typeof origin === "string" ? origin : msg("invalidDomain");
    const remove = document.createElement("button");
    remove.className = "btn-remove";
    remove.textContent = "×";
    remove.setAttribute("aria-label", msg("removeProtection", [text.textContent]));
    remove.addEventListener("click", () => { draftSettings.protectedOrigins.splice(index, 1); draftChanged(); });
    li.append(text, remove);
    list.append(li);
  });
}

function setupProtection() {
  document.getElementById("protectSiteData").addEventListener("change", event => {
    draftSettings.protectSiteData = event.target.checked;
    draftChanged();
  });
  const addOrigin = () => {
    const input = document.getElementById("originInput");
    const origin = CleanupCore.normalizeOrigin(input.value);
    if (!origin) { showStatus("invalidDomain"); return; }
    if (!draftSettings.protectedOrigins.includes(origin)) draftSettings.protectedOrigins.push(origin);
    draftSettings.protectSiteData = true;
    input.value = "";
    draftChanged();
  };
  document.getElementById("addOrigin").addEventListener("click", addOrigin);
  document.getElementById("originInput").addEventListener("keydown", event => { if (event.key === "Enter") addOrigin(); });
  document.getElementById("reviewChanges").addEventListener("click", () => openConfirmation("save"));
  document.getElementById("discardChanges").addEventListener("click", async () => {
    closeConfirmation();
    await loadSettings();
    showStatus("changesDiscarded");
  });
  document.getElementById("viewResults").addEventListener("click", () => activateTab("results"));
}

function renderDiagnostics(container, plan) {
  container.replaceChildren();
  for (const diagnostic of plan.diagnostics) {
    const p = document.createElement("p");
    p.className = "diagnostic " + diagnostic.severity;
    p.textContent = msg("diagnosis" + diagnostic.code[0].toUpperCase() + diagnostic.code.slice(1));
    container.append(p);
  }
  if (plan.diagnostics.some(item => item.code === "cookieOnlyProtection")) {
    const fix = document.createElement("button");
    fix.className = "btn-sm secondary";
    fix.textContent = msg("fixProtection");
    fix.addEventListener("click", () => {
      draftSettings.protectSiteData = true;
      draftChanged();
      activateTab("exclude");
    });
    container.append(fix);
  }
}

function appendListItem(list, text) {
  const li = document.createElement("li"); li.textContent = text; list.append(li);
}

async function openConfirmation(kind) {
  if (busy || (kind === "clear" && isDirty())) return;
  try {
    const current = await chrome.storage.local.get(CleanupCore.DEFAULTS);
    if (CleanupCore.settingsToken(current) !== savedToken) {
      showStatus("settingsChanged", 0); return;
    }
    const snapshot = CleanupCore.normalizeSettings(kind === "save" ? draftSettings : current);
    const plan = CleanupCore.buildPlan(snapshot);
    confirmation = { kind, snapshot, expectedToken: savedToken };
    document.getElementById("confirmTitle").textContent = msg(kind === "save" ? "previewSaveTitle" : "previewClearTitle");
    document.getElementById("confirmAction").textContent = msg(kind === "save" ? "confirmSave" : "confirmClear");
    document.getElementById("confirmAction").disabled = kind === "save"
      ? plan.protection.invalid.length > 0 : !plan.steps.some(step => !step.blocked);
    document.getElementById("saveOnlyNote").hidden = kind !== "save";
    const deletes = document.getElementById("previewDeletes");
    const keeps = document.getElementById("previewKeeps");
    deletes.replaceChildren(); keeps.replaceChildren();
    for (const step of plan.steps) {
      const type = msg(CLEAR_TYPE_MESSAGE_KEYS[step.type]);
      appendListItem(deletes, `${type} — ${msg(step.blocked ? "resultBlocked" : step.protectionApplied ? "previewExceptProtected" : "previewAllSites")}`);
    }
    if (!plan.steps.length) appendListItem(deletes, msg("previewNoTargets"));
    for (const [type, key] of Object.entries(CleanupCore.DATA_KEYS)) {
      if (!snapshot[key]) appendListItem(keeps, msg(CLEAR_TYPE_MESSAGE_KEYS[type]));
    }
    const protectedSteps = plan.steps.filter(step => step.protectionApplied);
    if (protectedSteps.length) appendListItem(keeps, msg("previewProtectedTypes", [protectedSteps.map(step => msg(CLEAR_TYPE_MESSAGE_KEYS[step.type])).join(", ")]));
    const scope = document.getElementById("previewOrigins");
    scope.replaceChildren();
    const addScope = (label, origins) => {
      const heading = document.createElement("strong"); heading.textContent = label;
      const addresses = document.createElement("p"); addresses.className = "origin-text";
      addresses.textContent = origins.join("\n");
      scope.append(heading, addresses);
    };
    addScope(msg("cookies"), plan.protection.cookieOrigins);
    if (snapshot.protectSiteData) addScope(`${msg("cache")} / ${msg("localStorage")}`, plan.protection.siteOrigins);
    document.getElementById("previewScope").hidden = !plan.protection.hasProtection;
    renderDiagnostics(document.getElementById("previewDiagnostics"), plan);
    document.getElementById("confirmationDialog").showModal();
  } catch { showStatus("clearFailed"); }
}

function closeConfirmation() {
  confirmation = null;
  const dialog = document.getElementById("confirmationDialog");
  if (dialog?.open) dialog.close();
}

function setupConfirmation() {
  const dialog = document.getElementById("confirmationDialog");
  document.getElementById("confirmCancel").addEventListener("click", closeConfirmation);
  dialog.addEventListener("cancel", () => { confirmation = null; });
  document.getElementById("confirmAction").addEventListener("click", async () => {
    if (!confirmation || busy) return;
    const request = confirmation;
    busy = true; saving = request.kind === "save";
    document.getElementById("confirmAction").disabled = true;
    try {
      if (saving) {
        const response = await chrome.runtime.sendMessage({ action: "saveSettings", settings: request.snapshot, expectedToken: request.expectedToken });
        if (!response?.ok) throw new Error(response?.error);
        await loadSettings();
        closeConfirmation();
        showStatus("settingsSaved");
      } else {
        closeConfirmation();
        renderSettings();
        activateTab("results");
        showStatus("clearing", 0);
        const response = await chrome.runtime.sendMessage({ action: "clearNow", settings: request.snapshot, expectedToken: request.expectedToken });
        await showLastClearSummary();
        await showNotification();
        if (!response?.ok || !response.cleared) throw new Error(response?.error);
        showStatus("reportCompleted");
      }
    } catch (error) {
      closeConfirmation();
      await showLastClearSummary();
      showStatus(error.message === "settingsChanged" ? "settingsChanged" : "clearFailed", 0);
    } finally {
      busy = false; saving = false;
      renderSettings();
    }
  });
}

function formatTime(value) {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString(undefined, {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit"
  }) : "";
}

function reportStatusLabel(status) {
  return msg({ completed: "reportCompleted", partial: "reportPartial", failed: "reportFailed",
    blocked: "reportBlocked", unknown: "reportUnknown", running: "reportRunning" }[status] || "reportUnknown");
}

function renderReport() {
  const body = document.getElementById("reportItems");
  const login = document.getElementById("loginChecks");
  body.replaceChildren(); login.replaceChildren();
  const report = latestReport;
  document.getElementById("reportTitle").textContent = report ? reportStatusLabel(report.status) : msg("lastClearEmptyTitle");
  document.getElementById("reportMeta").textContent = report
    ? `${formatTime(report.completedAt || report.startedAt)} · ${msg(report.trigger === "startup" ? "reportRetry" : report.trigger === "exit" ? "desktopNotifExit" : "desktopNotifManual")}` : "";
  document.getElementById("reportEvidence").hidden = !report;
  document.getElementById("reportProtection").textContent = report?.protection?.hasProtection
    ? msg(report.protection.siteData ? "reportSiteProtection" : "reportCookieProtection") : "";
  if (!report) return;
  for (const item of report.items) {
    const row = document.createElement("li");
    const name = document.createElement("strong"); name.textContent = msg(CLEAR_TYPE_MESSAGE_KEYS[item.type]);
    const result = document.createElement("span");
    result.textContent = msg({ completed: "resultCompleted", failed: "resultFailed", blocked: "resultBlocked",
      pending: "reportRunning", running: "reportRunning", unknown: "reportUnknown" }[item.state] || "reportUnknown");
    row.append(name, result);
    if (item.protectionApplied && item.state === "completed") {
      const note = document.createElement("small"); note.textContent = msg("reportProtectionApplied"); row.append(note);
    }
    body.append(row);
  }
  if (report.status !== "completed" || !report.protection.serviceIds.length) return;
  const heading = document.createElement("h3"); heading.textContent = msg("loginCheckTitle"); login.append(heading);
  if (report.settingsRevision !== settingsRevision) {
    const p = document.createElement("p"); p.textContent = msg("reportChangedSettings"); login.append(p); return;
  }
  for (const id of report.protection.serviceIds) {
    const service = CleanupCore.SERVICES.find(item => item.id === id);
    if (!service) continue;
    const section = document.createElement("div"); section.className = "login-check";
    const name = document.createElement("strong"); name.textContent = service.name;
    const status = document.createElement("p");
    const check = report.loginChecks?.[id];
    status.textContent = msg(check?.outcome === "kept" ? "loginUserKept" : check?.outcome === "signed_out" ? "loginUserSignedOut" : "loginNotChecked");
    const open = document.createElement("button"); open.className = "btn-sm secondary";
    open.textContent = msg("openService", [service.name]);
    open.addEventListener("click", () => chrome.tabs.create({ url: service.url }));
    const actions = document.createElement("div"); actions.className = "inline-actions";
    for (const outcome of ["kept", "signed_out"]) {
      const button = document.createElement("button"); button.className = "btn-sm secondary";
      button.textContent = msg(outcome === "kept" ? "loginKept" : "loginSignedOut");
      button.addEventListener("click", async () => {
        button.disabled = true;
        try {
          const response = await chrome.runtime.sendMessage({ action: "recordLoginCheck", reportId: report.id, serviceId: id, outcome });
          if (!response?.ok) throw new Error();
          latestReport = response.report; renderReport();
        } catch { showStatus("settingsChanged", 0); await showLastClearSummary(); }
      });
      actions.append(button);
    }
    section.append(name, status, open, actions);
    if (check?.outcome === "signed_out") {
      const help = document.createElement("p"); help.className = "diagnostic warning"; help.textContent = msg("loginTroubleshoot"); section.append(help);
    }
    login.append(section);
  }
}

function showStatus(messageKey, duration = 2000) {
  const status = document.getElementById("status");
  if (!status) return;
  status.textContent = msg(messageKey);
  status.style.display = "block";
  if (duration > 0) {
    setTimeout(() => { status.style.display = "none"; }, duration);
  }
}
