/* Shared by the service worker and settings UI. No browser access or I/O. */
(() => {
  const DATA_KEYS = Object.freeze({
    history: "clearHistory", cache: "clearCache", cookies: "clearCookies",
    downloads: "clearDownloads", formData: "clearFormData", localStorage: "clearLocalStorage"
  });
  const DEFAULTS = Object.freeze({
    clearHistory: true, clearCache: false, clearCookies: false,
    clearDownloads: false, clearFormData: false, clearLocalStorage: false,
    excludedSites: [], protectSiteData: false, protectedServices: [], protectedOrigins: []
  });
  // Configuration templates, not a claim that a real account is signed in.
  // Enterprise SSO and additional application origins must be added explicitly.
  const SERVICES = Object.freeze([
    Object.freeze({
      id: "gmail", name: "Gmail", version: 1,
      cookieDomains: ["google.com"],
      origins: ["https://accounts.google.com", "https://mail.google.com", "https://www.google.com"],
      url: "https://mail.google.com/", noteKey: "serviceGoogleNote"
    }),
    Object.freeze({
      id: "github", name: "GitHub", version: 1,
      cookieDomains: ["github.com"],
      origins: ["https://github.com", "https://gist.github.com"],
      url: "https://github.com/", noteKey: "serviceGitHubNote"
    })
  ]);
  const SERVICE_MAP = new Map(SERVICES.map(service => [service.id, service]));
  const CONFIG_KEYS = Object.keys(DEFAULTS);
  const REPORT_LIMIT = 20;
  const REPORT_MAX_AGE = 7 * 24 * 60 * 60 * 1000;

  function normalizeSettings(raw = {}) {
    const result = {};
    for (const [key, fallback] of Object.entries(DEFAULTS)) {
      if (Array.isArray(fallback)) {
        // Preserve malformed values as an invalid entry, rather than silently
        // dropping a protection the user might be relying on.
        result[key] = raw[key] === undefined ? [] : Array.isArray(raw[key]) ? [...raw[key]] : [null];
      } else {
        result[key] = raw[key] === undefined ? fallback : raw[key] === true;
      }
    }
    return result;
  }

  function parseSite(value) {
    if (typeof value !== "string" || !value.trim() || /\s|\*/.test(value.trim())) return null;
    try {
      const candidate = value.trim();
      const url = new URL(candidate.includes("://") ? candidate : `https://${candidate}`);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || !url.hostname) return null;
      const host = url.hostname.toLowerCase().replace(/^\.+|\.+$/g, "");
      if (!host || (!host.includes(".") && host !== "localhost" && !host.startsWith("["))) return null;
      if (host.includes("..")) return null;
      url.hostname = host;
      return { domain: host, origin: url.origin };
    } catch {
      return null;
    }
  }

  function normalizeDomain(value) { return parseSite(value)?.domain || ""; }
  function normalizeOrigin(value) { return parseSite(value)?.origin || ""; }
  function unique(values) { return [...new Set(values)].sort(); }

  function settingsToken(raw) {
    const settings = normalizeSettings(raw);
    for (const key of ["excludedSites", "protectedServices", "protectedOrigins"]) {
      settings[key] = unique(settings[key].map(value => JSON.stringify(value)));
    }
    return JSON.stringify(settings);
  }

  function resolveProtection(raw) {
    const settings = normalizeSettings(raw);
    const cookieOrigins = new Set();
    const siteOrigins = new Set();
    const invalid = [];
    const addDomain = (value, includeSiteData) => {
      const domain = normalizeDomain(value);
      if (!domain) { invalid.push("invalid_domain"); return; }
      for (const scheme of ["https", "http"]) {
        const origin = new URL(`${scheme}://${domain}`).origin;
        cookieOrigins.add(origin);
        if (includeSiteData) siteOrigins.add(origin);
      }
    };
    for (const domain of settings.excludedSites) addDomain(domain, true);
    for (const value of settings.protectedOrigins) {
      const origin = normalizeOrigin(value);
      if (!origin) { invalid.push("invalid_origin"); continue; }
      cookieOrigins.add(origin);
      siteOrigins.add(origin);
    }
    for (const id of settings.protectedServices) {
      const service = SERVICE_MAP.get(id);
      if (!service) { invalid.push("unknown_service"); continue; }
      service.cookieDomains.forEach(domain => addDomain(domain, false));
      service.origins.forEach(origin => siteOrigins.add(origin));
    }
    return {
      cookieOrigins: [...cookieOrigins].sort(), siteOrigins: [...siteOrigins].sort(),
      invalid: unique(invalid), hasProtection: cookieOrigins.size > 0,
      serviceIds: unique(settings.protectedServices.filter(id => SERVICE_MAP.has(id))),
      customSiteCount: unique([...settings.excludedSites, ...settings.protectedOrigins]
        .map(normalizeDomain).filter(Boolean)).length,
      protectSiteData: settings.protectSiteData
    };
  }

  function buildPlan(raw) {
    const settings = normalizeSettings(raw);
    const protection = resolveProtection(settings);
    const diagnostics = [];
    if (protection.invalid.length) diagnostics.push({ code: "invalidProtection", severity: "error" });
    if (protection.hasProtection && !settings.protectSiteData && (settings.clearLocalStorage || settings.clearCache)) {
      diagnostics.push({ code: "cookieOnlyProtection", severity: "warning" });
    }
    if (settings.protectSiteData && protection.hasProtection) {
      diagnostics.push({ code: "exactOriginsOnly", severity: "info" });
    }
    const steps = [];
    // Cookies must remain last and use their dedicated API (Google Sync).
    for (const type of ["history", "downloads", "formData", "cache", "localStorage", "cookies"]) {
      if (!settings[DATA_KEYS[type]]) continue;
      const supportsProtection = ["cookies", "cache", "localStorage"].includes(type);
      const excluded = type === "cookies" ? protection.cookieOrigins
        : supportsProtection && settings.protectSiteData ? protection.siteOrigins : [];
      const options = { since: 0 };
      if (excluded.length) options.excludeOrigins = excluded;
      steps.push({
        type, method: type === "cookies" ? "removeCookies" : "remove", options,
        blocked: supportsProtection && protection.invalid.length > 0,
        protectionApplied: excluded.length > 0 && protection.invalid.length === 0
      });
    }
    return { settings, protection, diagnostics, steps, since: 0 };
  }

  // A newer protection can only make an already-confirmed manual cleanup less
  // destructive. Never broaden data types beyond the confirmed snapshot.
  function withCurrentProtection(snapshot, current) {
    const requested = normalizeSettings(snapshot);
    const latest = normalizeSettings(current);
    return {
      ...requested,
      protectSiteData: requested.protectSiteData || latest.protectSiteData,
      excludedSites: [...new Set([...requested.excludedSites, ...latest.excludedSites])],
      protectedOrigins: [...new Set([...requested.protectedOrigins, ...latest.protectedOrigins])],
      protectedServices: [...new Set([...requested.protectedServices, ...latest.protectedServices])]
    };
  }

  function pruneReports(reports, now = Date.now()) {
    if (!Array.isArray(reports)) return [];
    return reports.filter(report => report && typeof report.id === "string"
      && Number.isFinite(Date.parse(report.startedAt))
      && Date.parse(report.startedAt) >= now - REPORT_MAX_AGE)
      .slice(-REPORT_LIMIT);
  }

  globalThis.CleanupCore = Object.freeze({
    DATA_KEYS, DEFAULTS, CONFIG_KEYS, SERVICES, REPORT_LIMIT, REPORT_MAX_AGE,
    normalizeSettings, normalizeDomain, normalizeOrigin, settingsToken,
    resolveProtection, buildPlan, withCurrentProtection, pruneReports
  });
})();
