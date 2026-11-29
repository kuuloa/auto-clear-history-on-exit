const msg = chrome.i18n.getMessage;
const STORE_REVIEW_URL = "https://chromewebstore.google.com/detail/auto-clear-history-on-exit/hfdaikgklefacppkadgkncadaoehnlla/reviews";
const FEEDBACK_EMAIL = "contact@kuuloa.com";
const REVIEW_PROMPT_SNOOZE_DAYS = 14;

function applyI18n() {
  document.documentElement.lang = chrome.i18n.getUILanguage();
  document.documentElement.dir = msg("@@bidi_dir") || "ltr";
  document.querySelectorAll("[data-i18n]").forEach((el) => {
    const key = el.getAttribute("data-i18n");
    const text = msg(key);
    if (text) el.textContent = text;
  });
}

async function snoozeReviewPrompt() {
  const snoozedUntil = new Date(
    Date.now() + REVIEW_PROMPT_SNOOZE_DAYS * 24 * 60 * 60 * 1000
  ).toISOString();

  await chrome.storage.local.set({
    reviewPromptPending: false,
    reviewPromptSnoozedUntil: snoozedUntil
  });
}

async function dismissReviewPrompt(response) {
  const update = {
    reviewPromptDismissed: true,
    reviewPromptPending: false,
    reviewPromptSnoozedUntil: null,
    reviewPromptLastResponse: response,
    reviewPromptRespondedAt: new Date().toISOString()
  };

  await chrome.storage.local.set(update);
}

function feedbackMailtoUrl() {
  const subject = encodeURIComponent("Auto Clear History on Exit feedback");
  const body = encodeURIComponent(msg("feedbackEmailBody"));
  return `mailto:${FEEDBACK_EMAIL}?subject=${subject}&body=${body}`;
}

document.addEventListener("DOMContentLoaded", () => {
  applyI18n();

  document.getElementById("reviewPromptReview")?.addEventListener("click", async () => {
    await dismissReviewPrompt("review_clicked");
    chrome.tabs.create({ url: STORE_REVIEW_URL });
    window.close();
  });

  document.getElementById("reviewPromptFeedback")?.addEventListener("click", async () => {
    await dismissReviewPrompt("feedback_clicked");
    chrome.tabs.create({ url: feedbackMailtoUrl() });
    window.close();
  });

  document.getElementById("reviewPromptLater")?.addEventListener("click", async () => {
    await snoozeReviewPrompt();
    window.close();
  });

  document.getElementById("reviewPromptDismiss")?.addEventListener("click", async () => {
    await dismissReviewPrompt("dismissed");
    window.close();
  });
});
