# Auto Clear History on Exit

Manifest V3 Chrome extension that clears selected local browsing data when the
last Chrome window closes.

- Install: [Chrome Web Store](https://chromewebstore.google.com/detail/auto-clear-history-on-exit/hfdaikgklefacppkadgkncadaoehnlla)
- Guides: [kuuloa.com/auto-clear-history](https://kuuloa.com/auto-clear-history)
- Support: support@kuuloa.com

Chrome's own "Delete data sites have saved to your device when you close all
windows" setting removes site data such as cookies, but not browsing history.
This extension fills that gap. It uses only the `browsingData`, `storage`,
`alarms`, `notifications` and `background` permissions and has no host
permissions, so it cannot read the pages you visit. Visited URLs are never
stored or sent. The only page it opens on its own is an optional survey after
uninstall (see 2.2.0 below).

This repository contains the code that is published to the Chrome Web Store.
`npm run package` builds the same archive that is uploaded.

## Cleanup behavior

- The last-window event starts cleanup immediately. The `background` permission
  keeps the profile available after its last window closes so cleanup and its
  completion notification can finish. Chrome background-mode settings still apply.
  On supported platforms this permission can keep Chrome running without windows
  and may enable launch at login; macOS 109+ does not add a login item automatically.
- Chrome does not expose a guaranteed browser-shutdown event. If Chrome exits
  before cleanup completes, a persisted session marker retries cleanup on the
  next startup.
- Cookie cleanup is off by default. When enabled, cookies are removed through
  `chrome.browsingData.removeCookies()` separately from other data. This also
  clears the Google Sync account cookie and may pause Chrome Sync.
- Domains in **Keep login** are passed through `excludeOrigins`, so their
  cookies are excluded atomically rather than deleted and restored afterward.
- Existing installations keep their cookie-only exclusions. Explicitly saving
  **Also protect cache and local storage** extends protection to selected cache
  and local-storage deletion. History remains global. Storage exceptions match
  exact origins; cookie exceptions can cover a whole registrable domain.
- Cookie cleanup does not remove the Google account from the Chrome profile or
  delete Google Account activity stored on Google's servers.
- Chrome 144 and later no longer allow extensions to delete saved passwords,
  so passwords are not offered as a cleanup type.

Chrome API references:

- <https://developer.chrome.com/docs/extensions/reference/api/browsingData>
- <https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle>

## Development

```sh
npm test
npm run check
npm run test:browser
npm run package
npm run release
```

Install development dependencies with `npm install`. Browser tests use Playwright
and a separate, temporary Chrome for Testing profile, never your personal profile.
Install its browser with `npx playwright install chromium`, or set
`CHROME_FOR_TESTING` to a compatible Chromium executable supporting unpacked
extensions. On macOS, the test also looks for cached Chrome for Testing builds.
Set `TEST_ARTIFACT_DIR` to keep screenshots and `browser-verification.json` in a
chosen directory. Tests intercept fixture requests and do not sign in to services.

`npm run package` writes a minimal Web Store archive to `dist/` using the
version in `manifest.json`. `npm run release` runs the unit and syntax checks,
then rebuilds that archive. Run the browser smoke test separately before release.
The archive excludes development dependencies, tests, and documentation.

## 2.2.1

- The toolbar popup no longer collapses to a narrow strip. Since 2.1.0 its
  width followed the viewport, which Chrome sizes from the popup content; the
  popup now has a fixed width, and only the settings window and options tab
  follow the viewport.
- Notifications are shown after every cleanup again, as before 2.2.0, with a
  single on/off switch under **Notifications**. 2.2.0's *First 3 times only*
  default becomes *on*; people who chose *Off* stay off.

## 2.2.0

- Completion notifications no longer stay on screen until clicked. A new
  **Notifications** setting offers *First 3 times only* (default), *Every time*
  and *Off*. In the default mode, Clear Now results stay in the popup. People
  updating from 2.1.x who have already had three or more cleanups are not
  shown the introductory notifications again.
- On uninstall, Chrome opens an optional survey at
  `https://kuuloa.com/auto-clear-history/uninstalled`. The URL carries only
  the extension version, the Chrome UI language, and two coarse buckets: days
  since install (`0d`, `1-6d`, `7-29d`, `30d+`) and successful cleanups (`0`,
  `1-2`, `3-9`, `10+`). No sites, settings, history or identifiers are sent.
- Localized store names for Japanese, Korean, Portuguese (Brazil) and
  Indonesian. Every name keeps the English "Auto Clear History on Exit".
- No new permissions. 51 unit tests and the native Chrome smoke test pass.

## 2.1.1

- Add Polish, Dutch, Hindi and Thai: 19 locales with all 164 messages.
- Existing executable code and 15 catalogs are unchanged from 2.1.0.
- 44 unit tests and native Chrome checks for all 19 locale layouts pass.
- Store assets: 95 screenshots and 19 localized descriptions.

## 2.1.0

- A shared deletion plan drives both confirmation previews and manual/exit/startup
  execution. Invalid protection settings block cookie/cache/storage removal
  instead of silently dropping an exception.
- Changes to deletion types and protection lists are drafts until **Review
  changes → Save settings**. Saving does not delete data. Automatic enable/pause
  controls remain immediate. An outdated confirmation is rejected.
- Gmail and GitHub configuration templates, explicit origin additions, and a
  warning for cookie-only protection when cache/local storage is being deleted.
  Templates are not live-account authentication certifications. Enterprise SSO
  and additional origins may require explicit configuration.
- Per-type reports distinguish Chrome API completion, partial failure, skipped
  operations, and unknown completion after interruption. Login results are
  explicitly confirmed by the user; remaining data is not independently scanned.
- Reports remain local, contain no visited URLs/titles/cookie values, and are
  limited to 20 runs and 7 days. Expiry is processed by an alarm, worker startup,
  or the next cleanup; an offline browser prunes overdue data when it runs again.
  The existing last-success timestamp/counters remain for compatibility.
- Existing enabled/pause choices, deletion flags and excluded domains are
  preserved. Site-data protection is off until explicitly saved. No new
  permissions, host access, or network reporting were added.
- New controls are translated for all 15 existing locales. Translation keys
  and substitution placeholders are checked automatically.


## 2.0.9

- Add the `background` permission. Without it, the tested macOS Chrome profile
  unloaded after its last window closed and cleanup waited until next startup.
- In Chrome 155 on macOS 26.6.2, the test profile history was verified on disk
  before reopening: 1 entry before closing, 0 afterward with this permission.
- Explicit Quit, force quit, crashes, and OS shutdown can still interrupt cleanup;
  the persisted startup retry remains necessary.

## 2.0.8

- Record completion timestamps after all removal APIs succeed.
- Distinguish immediate exit notifications, delayed notifications for a completed
  exit cleanup, and cleanup retried at startup. Delayed notices include the date.
- Support 15 locales: en, ja, es, ar, de, fr, id, it, ko, pt_BR, pt_PT,
  tr, vi, zh_CN, zh_TW. All 104 message keys and placeholders are validated.
- Apply UI language and text direction to settings and review pages. Use logical
  alignment and wrapping for RTL and longer translations.
- 22 mocked API tests pass. Real Chrome shutdown timing and native speaker review
  of all new translations have not been completed. Notification delivery remains
  dependent on Chrome and OS notification behavior.

## License

MIT. See [LICENSE](LICENSE).
