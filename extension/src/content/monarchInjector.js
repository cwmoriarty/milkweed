/**
 * Early document_start loader for app.monarch.com / app.monarchmoney.com.
 * 1. Synchronously stamps Kill Goldi state and early anti-flash CSS before Monarch bundles run.
 * 2. Injects monarchMainHook.js into the page's MAIN world via web_accessible_resources.
 * 3. Bridges kill_goldi updates from extension storage and full-tab popup messages into the page.
 */

(function injectMilkweedMonarchMainHook() {
  const browserAPI = globalThis.browser || globalThis.chrome;
  const EARLY_STYLE_ID = "milkweed-early-kill-goldi-style";
  const STORAGE_KEY_KILL_GOLDI = "milkweed_kill_goldi";
  const STORAGE_KEY_RECONCILED_ORDERS = "milkweed_reconciled_orders";
  const MONARCH_PREFS_KEY = "milkweed_monarch_prefs";

  const EARLY_KILL_GOLDI_CSS = `
    html[data-milkweed-kill-goldi="1"] {
      --goldi-corner-clearance: 0px !important;
      --goldi-corner-width: 0px !important;
      --goldi-drawer-width: 0px !important;
    }
    html[data-milkweed-kill-goldi="1"] [data-story-assistant],
    html[data-milkweed-kill-goldi="1"] [data-goldi-anchor],
    html[data-milkweed-kill-goldi="1"] [data-is-ai="true"],
    html[data-milkweed-kill-goldi="1"] [data-assistant-handoff],
    html[data-milkweed-kill-goldi="1"] [data-external-id^="assistant-"],
    html[data-milkweed-kill-goldi="1"] [data-external-id*="-assistant-"],
    html[data-milkweed-kill-goldi="1"] [data-external-id$="-assistant"],
    html[data-milkweed-kill-goldi="1"] [data-external-id="monarch-agent-route"],
    html[data-milkweed-kill-goldi="1"] [data-external-id="onboarding-attribution-ai-follow-up"],
    html[data-milkweed-kill-goldi="1"] [data-external-id="insights-button"],
    html[data-milkweed-kill-goldi="1"] [data-external-id="transaction-explain-modal"],
    html[data-milkweed-kill-goldi="1"] [data-testid^="assistant-"],
    html[data-milkweed-kill-goldi="1"] [data-testid*="-assistant"],
    html[data-milkweed-kill-goldi="1"] [data-testid*="goldi" i],
    html[data-milkweed-kill-goldi="1"] [data-resize-handle][aria-label*="assistant" i],
    html[data-milkweed-kill-goldi="1"] [data-resize-handle][aria-label*="goldi" i],
    html[data-milkweed-kill-goldi="1"] div[style*="--goldi-drawer-width"],
    html[data-milkweed-kill-goldi="1"] button[aria-label*="assistant" i],
    html[data-milkweed-kill-goldi="1"] button[title*="assistant" i],
    html[data-milkweed-kill-goldi="1"] button[aria-label*="goldi" i],
    html[data-milkweed-kill-goldi="1"] button[title*="goldi" i],
    html[data-milkweed-kill-goldi="1"] button[aria-label*="Ask AI" i],
    html[data-milkweed-kill-goldi="1"] button:has([style*="--sparkle-entrance-delay"]),
    html[data-milkweed-kill-goldi="1"] a[href="/assistant"],
    html[data-milkweed-kill-goldi="1"] a[href^="/assistant/"],
    html[data-milkweed-kill-goldi="1"] a[href="/assistant-arena"],
    html[data-milkweed-kill-goldi="1"] a[href^="/assistant-arena/"] {
      display: none !important;
    }
  `;

  function readCachedKillGoldi() {
    try {
      const direct = globalThis.localStorage?.getItem?.(STORAGE_KEY_KILL_GOLDI);
      if (direct === "1") return true;
      if (direct === "0") return false;
      const prefsRaw = globalThis.localStorage?.getItem?.(MONARCH_PREFS_KEY);
      if (prefsRaw) {
        const parsed = JSON.parse(prefsRaw);
        if (parsed && typeof parsed.killGoldi === "boolean") return parsed.killGoldi;
      }
    } catch (_) {}
    return false;
  }

  function ensureEarlyKillGoldiStyle() {
    const mount = document.head || document.documentElement;
    if (!mount || document.getElementById(EARLY_STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = EARLY_STYLE_ID;
    style.textContent = EARLY_KILL_GOLDI_CSS;
    mount.appendChild(style);
  }

  function applyEarlyKillGoldiState(killGoldi, { emitEvent = true } = {}) {
    const active = Boolean(killGoldi);
    try {
      globalThis.localStorage?.setItem?.(STORAGE_KEY_KILL_GOLDI, active ? "1" : "0");
    } catch (_) {}
    if (active) {
      ensureEarlyKillGoldiStyle();
      document.documentElement?.setAttribute?.("data-milkweed-kill-goldi", "1");
    } else {
      document.documentElement?.removeAttribute?.("data-milkweed-kill-goldi");
    }
    if (emitEvent && typeof globalThis.dispatchEvent === "function" && typeof CustomEvent === "function") {
      try {
        globalThis.dispatchEvent(
          new CustomEvent("milkweed:kill-goldi-change", { detail: { killGoldi: active } })
        );
      } catch (_) {}
    }
  }

  function isTrustedExtensionSender(sender) {
    if (!sender || typeof sender !== "object") return false;
    const myId = browserAPI?.runtime?.id;
    if (myId && sender.id && sender.id !== myId) return false;
    const rawUrl = String(sender.url || sender.origin || sender.tab?.url || "");
    if (rawUrl) {
      if (/^(?:https?|file|about|data|blob|ftp):/i.test(rawUrl)) return false;
      const extBase = String(browserAPI?.runtime?.getURL?.("") || "");
      if (extBase && !rawUrl.toLowerCase().startsWith(extBase.toLowerCase())) return false;
      return true;
    }
    if (sender.tab) return false;
    return true;
  }

  if (readCachedKillGoldi()) {
    applyEarlyKillGoldiState(true, { emitEvent: false });
  }

  const hookUrl = browserAPI?.runtime?.getURL?.("src/content/monarchMainHook.js");
  const root = document.head || document.documentElement;
  if (hookUrl && root && !document.getElementById("milkweed-monarch-main-hook")) {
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
  }

  function applyReconciledOrdersState(reconciledOrders, { emitEvent = true } = {}) {
    const clean =
      reconciledOrders && typeof reconciledOrders === "object" && !Array.isArray(reconciledOrders)
        ? reconciledOrders
        : {};
    try {
      globalThis.localStorage?.setItem?.(STORAGE_KEY_RECONCILED_ORDERS, JSON.stringify(clean));
    } catch (_) {}
    if (emitEvent && typeof globalThis.dispatchEvent === "function" && typeof CustomEvent === "function") {
      try {
        globalThis.dispatchEvent(
          new CustomEvent("milkweed:reconciled-orders-change", { detail: { reconciledOrders: clean } })
        );
      } catch (_) {}
    }
  }

  function syncFromExtensionStorage() {
    if (!browserAPI?.storage?.local?.get) return;
    const keys = ["kill_goldi", STORAGE_KEY_RECONCILED_ORDERS];
    const onRead = (data) => {
      if (data && data.kill_goldi !== undefined) {
        applyEarlyKillGoldiState(Boolean(data.kill_goldi), { emitEvent: true });
      }
      if (data && data[STORAGE_KEY_RECONCILED_ORDERS] !== undefined) {
        applyReconciledOrdersState(data[STORAGE_KEY_RECONCILED_ORDERS], { emitEvent: true });
      }
    };
    try {
      if (globalThis.browser?.storage?.local?.get) {
        Promise.resolve(globalThis.browser.storage.local.get(keys)).then(onRead).catch(() => {});
      } else {
        const res = browserAPI.storage.local.get(keys);
        if (res && typeof res.then === "function") {
          res.then(onRead).catch(() => {});
        } else {
          browserAPI.storage.local.get(keys, onRead);
        }
      }
    } catch (_) {
      try {
        globalThis.chrome?.storage?.local?.get?.(keys, onRead);
      } catch (_) {}
    }
  }

  syncFromExtensionStorage();

  try {
    browserAPI?.storage?.onChanged?.addListener?.((changes, area) => {
      if (area && area !== "local") return;
      if (changes?.kill_goldi !== undefined) {
        applyEarlyKillGoldiState(Boolean(changes.kill_goldi.newValue), { emitEvent: true });
      }
      if (changes?.[STORAGE_KEY_RECONCILED_ORDERS] !== undefined) {
        applyReconciledOrdersState(changes[STORAGE_KEY_RECONCILED_ORDERS].newValue || {}, { emitEvent: true });
      }
    });
  } catch (_) {}

  try {
    browserAPI?.runtime?.onMessage?.addListener?.((message, sender, sendResponse) => {
      if (!isTrustedExtensionSender(sender)) return false;
      if (message?.type === "MILKWEED_SET_KILL_GOLDI" && message.killGoldi !== undefined) {
        applyEarlyKillGoldiState(Boolean(message.killGoldi), { emitEvent: true });
        sendResponse?.({ ok: true, killGoldi: Boolean(message.killGoldi) });
      } else if (message?.type === "SYNC_RECONCILED_ORDERS" && message.reconciledOrders !== undefined) {
        applyReconciledOrdersState(message.reconciledOrders, { emitEvent: true });
        sendResponse?.({ ok: true });
      }
      return false;
    });
  } catch (_) {}
})();
