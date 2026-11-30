import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const extension = process.env.EXTENSION_DIR
  ? path.resolve(process.env.EXTENSION_DIR) : fileURLToPath(new URL("../", import.meta.url));
const profile = await mkdtemp(path.join(tmpdir(), "ach-release-test-"));
const artifacts = process.env.TEST_ARTIFACT_DIR || await mkdtemp(path.join(tmpdir(), "ach-qa-"));
await mkdir(artifacts, { recursive: true });
let executablePath = process.env.CHROME_FOR_TESTING || chromium.executablePath();
if (!existsSync(executablePath)) {
  const cache = path.join(homedir(), "Library/Caches/ms-playwright");
  for (const version of (existsSync(cache) ? await readdir(cache) : []).filter(name => /^chromium-/.test(name)).sort().reverse()) {
    const candidate = path.join(cache, version, "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing");
    if (existsSync(candidate)) { executablePath = candidate; break; }
  }
}
const context = await chromium.launchPersistentContext(profile, {
  executablePath, headless: true, viewport: { width: 380, height: 680 },
  args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  ignoreDefaultArgs: ["--disable-extensions"]
});
const errors = [];
context.on("page", page => page.on("pageerror", error => errors.push(error.message)));
let browserVersion = "";
async function waitForState(predicate) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error("Timed out waiting for persisted extension state");
}
try {
  await context.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.protocol === "chrome-extension:") return route.continue();
    if (["kept.test", "cleared.test"].includes(url.hostname)) {
      return route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Cleanup fixture</title><p>Local test fixture</p>" });
    }
    return route.abort();
  });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker", { timeout: 15000 });
  const id = new URL(worker.url()).host;
  browserVersion = await worker.evaluate(() => navigator.userAgent);
  await worker.evaluate(async () => {
    await journalReady;
    await chrome.storage.local.set({
      enabled: false, paused: true, pauseUntil: null,
      clearHistory: true, clearCache: false, clearCookies: true,
      clearDownloads: false, clearFormData: false, clearLocalStorage: true,
      excludedSites: ["kept.test"], protectSiteData: false, protectedServices: [], protectedOrigins: [],
      onboardingCompleted: true, customLegacyKey: { untouched: true }
    });
  });
  const kept = await context.newPage();
  const cleared = await context.newPage();
  await kept.goto("https://kept.test/");
  await cleared.goto("https://cleared.test/");
  async function seedFixtures() {
    for (const page of [kept, cleared]) {
      await page.evaluate(() => {
        localStorage.setItem("session_fixture", "fixture-value");
        document.cookie = "session_fixture=fixture-value; Secure; SameSite=Lax; Path=/";
      });
    }
  }
  const ui = await context.newPage();
  await ui.goto(`chrome-extension://${id}/popup.html`);
  await ui.locator("#clearNow").waitFor({ state: "visible" });
  await ui.waitForFunction(() => document.querySelectorAll("[data-service]").length === 2);
  assert.ok((await ui.locator("#settingsDiagnostics").innerText()).includes(await ui.evaluate(() => chrome.i18n.getMessage("diagnosisCookieOnlyProtection"))));
  async function runFromUI() {
    const previous = await worker.evaluate(async () => (await chrome.storage.local.get("lastCleanupReport")).lastCleanupReport?.id);
    await ui.locator("#clearNow").click();
    await ui.locator("#confirmAction").click();
    await waitForState(() => worker.evaluate(async previousId => {
      const { lastCleanupReport } = await chrome.storage.local.get("lastCleanupReport");
      return lastCleanupReport && lastCleanupReport.id !== previousId && lastCleanupReport.status !== "running";
    }, previous));
    await ui.waitForFunction(() => !busy);
    const report = await worker.evaluate(async () => (await chrome.storage.local.get("lastCleanupReport")).lastCleanupReport);
    assert.equal(report.status, "completed");
    return report;
  }
  await seedFixtures();
  await runFromUI();
  assert.match(await kept.evaluate(() => document.cookie), /session_fixture=/);
  assert.equal(await cleared.evaluate(() => document.cookie), "");
  assert.equal(await kept.evaluate(() => localStorage.getItem("session_fixture")), null, "legacy cookie-only behavior must remain unchanged");

  await seedFixtures();
  await ui.locator('[data-tab="exclude"]').click();
  await ui.locator("#protectSiteData").check();
  assert.equal(await worker.evaluate(async () => (await chrome.storage.local.get("protectSiteData")).protectSiteData), false);
  await ui.locator("#reviewChanges").click();
  assert.ok((await ui.locator("#previewDeletes").innerText()).includes(await ui.evaluate(() => chrome.i18n.getMessage("previewExceptProtected"))));
  await ui.locator("#confirmAction").click();
  await waitForState(() => worker.evaluate(async () => (await chrome.storage.local.get("protectSiteData")).protectSiteData === true));
  await ui.waitForFunction(() => !busy);
  assert.equal(await kept.evaluate(() => localStorage.getItem("session_fixture")), "fixture-value", "saving must not delete data");
  assert.match(await cleared.evaluate(() => document.cookie), /session_fixture=/);
  const protectedReport = await runFromUI();
  assert.equal(await kept.evaluate(() => localStorage.getItem("session_fixture")), "fixture-value");
  assert.equal(await cleared.evaluate(() => localStorage.getItem("session_fixture")), null);
  assert.match(await kept.evaluate(() => document.cookie), /session_fixture=/);
  assert.equal(await cleared.evaluate(() => document.cookie), "");
  assert.equal(protectedReport.residualCheck, "not_performed");
  assert.equal(protectedReport.items.find(item => item.type === "localStorage").protectionApplied, true);
  await ui.screenshot({ path: path.join(artifacts, "results-native.png"), fullPage: true, animations: "disabled" });

  // A stale confirmation is both invalidated in the UI and rejected by the worker.
  await ui.locator("#clearNow").click();
  const oldToken = await ui.evaluate(() => savedToken);
  const oldSettings = await worker.evaluate(async () => CleanupCore.normalizeSettings(await chrome.storage.local.get(null)));
  await worker.evaluate(async () => chrome.storage.local.set({ clearDownloads: true }));
  await ui.waitForFunction(() => !document.getElementById("confirmationDialog").open);
  const stale = await ui.evaluate(async data => chrome.runtime.sendMessage({ action: "clearNow", settings: data.oldSettings, expectedToken: data.oldToken }), { oldSettings, oldToken });
  assert.equal(stale.ok, false);
  assert.equal(stale.error, "settingsChanged");

  // Service selection is staged, then a user confirmation is recorded separately.
  await ui.locator('[data-tab="exclude"]').click();
  await ui.locator('[data-service="github"]').check();
  assert.deepEqual(await worker.evaluate(async () => (await chrome.storage.local.get("protectedServices")).protectedServices), []);
  await ui.locator("#reviewChanges").click();
  await ui.locator("#confirmAction").click();
  await waitForState(() => worker.evaluate(async () => (await chrome.storage.local.get("protectedServices")).protectedServices.includes("github")));
  await ui.waitForFunction(() => !busy);
  await runFromUI();
  await ui.getByRole("button", { name: await ui.evaluate(() => chrome.i18n.getMessage("loginKept")), exact: true }).click();
  await waitForState(() => worker.evaluate(async () => (await chrome.storage.local.get("lastCleanupReport")).lastCleanupReport.loginChecks.github?.confirmedBy === "user"));
  // Saving another setting invalidates the old login check in the visible UI.
  await ui.locator('[data-tab="basic"]').click();
  await ui.locator("label:has(#clearCache)").click();
  await ui.locator("#reviewChanges").click();
  await ui.locator("#confirmAction").click();
  await ui.waitForFunction(() => !busy && savedSettings.clearCache === true);
  await ui.locator('[data-tab="results"]').click();
  assert.ok((await ui.locator("#loginChecks").innerText()).includes(await ui.evaluate(() => chrome.i18n.getMessage("reportChangedSettings"))));
  assert.equal(await ui.locator("#loginChecks button").count(), 0);
  await runFromUI();
  const state = await worker.evaluate(async () => chrome.storage.local.get(null));
  assert.equal(state.paused, true);
  assert.equal(state.enabled, false);
  assert.deepEqual(state.customLegacyKey, { untouched: true });
  assert.deepEqual(state.excludedSites, ["kept.test"]);
  const journal = JSON.stringify(state.cleanupReports);
  for (const privateText of ["kept.test", "cleared.test", "fixture-value", "session_fixture"]) assert.equal(journal.includes(privateText), false);
  const manifest = JSON.parse(await readFile(path.join(extension, "manifest.json"), "utf8"));
  assert.equal(manifest.permissions.includes("history"), false);
  assert.equal(manifest.permissions.includes("cookies"), false);
  assert.equal("host_permissions" in manifest, false);

  for (const locale of (await readdir(path.join(extension, "_locales"))).filter(name => !name.startsWith("."))) {
    const catalog = JSON.parse(await readFile(path.join(extension, "_locales", locale, "messages.json"), "utf8"));
    const localized = await context.newPage();
    await localized.addInitScript(({ catalog, locale }) => {
      chrome.i18n.getUILanguage = () => locale;
      chrome.i18n.getMessage = (key, args = []) => {
        if (key === "@@bidi_dir") return locale === "ar" ? "rtl" : "ltr";
        const entry = catalog[key];
        if (!entry) return "";
        const values = Array.isArray(args) ? args : [args];
        return entry.message.replace(/\$([A-Z_]+)\$/g, (_, name) => values[Number(entry.placeholders[name].content.slice(1))-1] ?? "");
      };
    }, { catalog, locale });
    await localized.setViewportSize({ width: 320, height: 680 });
    await localized.goto(`chrome-extension://${id}/popup.html`);
    await localized.waitForFunction(() => document.querySelectorAll("[data-service]").length === 2);
    assert.equal(await localized.locator("#enabled").isChecked(), false, `${locale}: saved automation preference`);
    assert.equal(await localized.locator("#completionNotifications").isChecked(), true, `${locale}: notification default`);
    const basicOverflow = await localized.evaluate(() => document.body.scrollWidth > document.body.clientWidth + 1);
    assert.equal(basicOverflow, false, `${locale}: basic tab horizontal overflow`);
    if (["en", "ja", "ar", "de", "hi", "th"].includes(locale)) await localized.screenshot({ path: path.join(artifacts, `basic-${locale}.png`), fullPage: true, animations: "disabled" });
    await localized.locator('[data-tab="exclude"]').click();
    const overflow = await localized.evaluate(() => document.body.scrollWidth > document.body.clientWidth + 1);
    assert.equal(overflow, false, `${locale}: horizontal overflow`);
    await localized.screenshot({ path: path.join(artifacts, `protection-${locale}.png`), fullPage: true, animations: "disabled" });
    assert.equal(await localized.locator('[data-i18n]').evaluateAll(elements => elements.some(el => !el.textContent.trim())), false, `${locale}: empty localized labels`);
    await localized.locator('[data-service="gmail"]').check();
    await localized.locator("#reviewChanges").click();
    await localized.waitForFunction(() => document.getElementById("confirmationDialog").open);
    const dialogOverflow = await localized.locator("#confirmationDialog").evaluate(el => el.scrollWidth > el.clientWidth + 1);
    assert.equal(dialogOverflow, false, `${locale}: confirmation dialog overflow`);
    if (["en", "ja", "ar", "pl", "nl", "hi", "th"].includes(locale)) await localized.screenshot({ path: path.join(artifacts, `preview-${locale}.png`), fullPage: true, animations: "disabled" });
    await localized.locator("#confirmCancel").click();
    await localized.locator("#discardChanges").click();
  }
  // The notification preference applies immediately and is not a deletion setting.
  const deletionStateBefore = await worker.evaluate(async () => {
    const state = await chrome.storage.local.get(null);
    return { token: CleanupCore.settingsToken(state), revision: state.settingsRevision };
  });
  const notificationsUi = await context.newPage();
  await notificationsUi.goto(`chrome-extension://${id}/popup.html`);
  // Click the visible slider, as a person would; the checkbox itself is hidden.
  await notificationsUi.locator("label.switch:has(#completionNotifications)").click();
  assert.equal(await notificationsUi.locator("#completionNotifications").isChecked(), false);
  await waitForState(() => worker.evaluate(async () => (await chrome.storage.local.get("completionNotifications")).completionNotifications === "off"));
  assert.equal(await notificationsUi.locator("#saveBar").isHidden(), true, "notification preference must not create an unsaved draft");
  assert.deepEqual(await worker.evaluate(async () => {
    const state = await chrome.storage.local.get(null);
    return { token: CleanupCore.settingsToken(state), revision: state.settingsRevision };
  }), deletionStateBefore);
  // Exercise the actual final-window event, with the same native deletion plan.
  await seedFixtures();
  await worker.evaluate(async () => chrome.storage.local.set({ enabled: true, paused: false }));
  for (const page of context.pages()) await page.close();
  await waitForState(() => worker.evaluate(async () => {
    const state = await chrome.storage.local.get(["lastCleanupReport", "pendingSession"]);
    return state.lastCleanupReport?.trigger === "exit" && state.lastCleanupReport.status === "completed" && !state.pendingSession;
  }));
  const exitReport = await worker.evaluate(async () => (await chrome.storage.local.get("lastCleanupReport")).lastCleanupReport);
  assert.equal(exitReport.items.find(item => item.type === "cookies").protectionApplied, true);
  assert.equal(exitReport.items.find(item => item.type === "localStorage").protectionApplied, true);
  const quietState = await worker.evaluate(async () => chrome.storage.local.get(["completionNotifications", "pendingClearNotification"]));
  assert.equal(quietState.completionNotifications, "off", "notifications off survives the exit cleanup");
  assert.equal(quietState.pendingClearNotification, null, "notifications off: no receipt waits for startup");
  await worker.evaluate(async () => chrome.storage.local.set({ enabled: false }));
  assert.deepEqual(errors, []);
  console.log("PASS: real extension UI, native cookie/storage exclusions, unchanged legacy mode, save without deletion, stale confirmation rejection, manual login checks, local-only reports, all 19 locale layouts, immediate notification preference, native last-window cleanup.");
} catch (error) {
  console.error('Page errors:', errors);
  for (const page of context.pages().filter(page => page.url().startsWith('chrome-extension://'))) {
    console.error(await page.evaluate(() => ({ready:document.readyState,services:document.querySelectorAll('[data-service]').length,text:document.body.innerText.slice(0,1200)})));
    await page.screenshot({path:path.join(artifacts,'failure.png'),fullPage:true});
  }
  throw error;
} finally {
  await context.close();
}
const history = path.join(profile, "Default/History");
if (existsSync(history)) {
  const count = Number(execFileSync("python3", ["-c", "import sqlite3,sys; c=sqlite3.connect('file:'+sys.argv[1]+'?mode=ro',uri=True); print(c.execute(\"select count(*) from urls where url like 'https://kept.test/%' or url like 'https://cleared.test/%'\").fetchone()[0])", history], { encoding: "utf8" }).trim());
  assert.equal(count, 0, "history for both protected and unprotected fixture sites must be deleted");
  console.log("PASS: fixture browsing history is absent from the isolated Chrome profile database.");
}
await writeFile(path.join(artifacts, "browser-verification.json"), JSON.stringify({ browserVersion, completedAt: new Date().toISOString(), isolatedProfile: profile, liveAccountAuthenticationTested: false }, null, 2) + "\n");
console.log(`Artifacts: ${artifacts}`);
