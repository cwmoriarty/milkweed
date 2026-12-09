/**
 * Early document_start loader for app.monarch.com / app.monarchmoney.com.
 * Injects monarchMainHook.js into the page's MAIN world via web_accessible_resources
 * so Safari, Chrome, and Firefox all execute the hook before deferred app bundles run,
 * without triggering unsupported manifest key warnings in Safari's converter.
 */

(function injectMilkweedMonarchMainHook() {
  const browserAPI = globalThis.browser || globalThis.chrome;
  const hookUrl = browserAPI?.runtime?.getURL?.("src/content/monarchMainHook.js");
  if (!hookUrl) return;

  const root = document.head || document.documentElement;
  if (!root) return;
  if (document.getElementById("milkweed-monarch-main-hook")) return;

  const script = document.createElement("script");
  script.id = "milkweed-monarch-main-hook";
  script.src = hookUrl;
  script.async = false;
  script.addEventListener("load", () => {
    script.remove();
  });
  script.addEventListener("error", () => {
    script.remove();
  });
  root.appendChild(script);
})();
