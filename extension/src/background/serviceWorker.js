/**
 * Background Service Worker for Milkweed Extension.
 * Handles lifecycle events, periodic badge updates for untagged transactions, and alarms.
 */

const browserAPI = globalThis.browser || globalThis.chrome;

const GRAPHQL_URL = "https://api.monarchmoney.com/graphql";
const MAX_BADGE_SCAN = 2000;

const UNTAGGED_COUNT_QUERY = `
  query GetUntaggedRetailCount($startDate: Date, $limit: Int, $offset: Int) {
    allTransactions(
      filters: {
        startDate: $startDate
      }
      limit: $limit
      offset: $offset
    ) {
      totalCount
      results {
        id
        pending
        plaidName
        merchant {
          name
        }
        tags {
          name
        }
      }
    }
  }
`;

const CONNECTOR_PATTERNS = {
  amazon: ["amazon", "amzn", "prime video", "kindle", "audible", "whole foods", "aws"],
  target: ["target", "target.com", "tgt", "target circle", "target store", "target t-"],
  shop_app: [
    "shop pay", "shopify", "shop.app", "sp *", "sp ", "quince", "vuori", "allbirds", "brooklinen",
    "glossier", "oura", "cotopaxi", "ruggable", "rothys", "blueland", "gymshark",
    "bombas", "chubbies", "caraway", "our place"
  ],
  walmart: ["walmart", "wal-mart", "wm supercenter", "walmart.com", "walmart grocery"],
  costco: ["costco", "costco wholesale", "costco.com", "costco gas", "costco whse"],
};

browserAPI.runtime.onInstalled.addListener(async (details) => {
  if (details.reason === "install") {
    await browserAPI.storage.local.set({
      lookback_days: 60,
      tolerance: 0.01,
      enabled_connectors: ["amazon"],
    });
  }
  // Schedule alarm for checking untagged charges every 60 minutes
  if (browserAPI.alarms) {
    browserAPI.alarms.create("check_untagged_retail", { periodInMinutes: 60 });
  }
  updateBadge();
});

browserAPI.runtime.onStartup?.addListener(() => {
  updateBadge();
});

if (browserAPI.alarms) {
  browserAPI.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === "check_untagged_retail" || alarm.name === "check_untagged_amazon") {
      updateBadge();
    }
  });
}

browserAPI.runtime.onMessage?.addListener((message, _sender, sendResponse) => {
  if (message.type === "UPDATE_BADGE") {
    if (typeof message.count === "number") {
      setBadge(message.count);
      sendResponse?.({ ok: true });
    } else {
      updateBadge().then(() => sendResponse?.({ ok: true }));
    }
    return true;
  }
});

async function resolveMonarchToken(storedToken) {
  if (storedToken) return storedToken;
  if (!browserAPI?.cookies?.getAll) return null;
  try {
    const cookies = await browserAPI.cookies.getAll({ domain: "monarchmoney.com" });
    for (const c of cookies) {
      if ((c.name.includes("token") || c.name.includes("auth") || c.name === "session") && c.value && c.value.length > 20) {
        await browserAPI.storage.local.set({ monarch_token: c.value });
        return c.value;
      }
    }
  } catch (_) {}
  return null;
}

async function updateBadge() {
  try {
    const data = await browserAPI.storage.local.get(["monarch_token", "lookback_days", "enabled_connectors"]);
    const token = await resolveMonarchToken(data.monarch_token);
    if (!token) {
      setBadge(0);
      return;
    }

    const enabledIds = Array.isArray(data.enabled_connectors) && data.enabled_connectors.length > 0
      ? data.enabled_connectors
      : ["amazon"];
    const activePatterns = [];
    for (const id of enabledIds) {
      if (CONNECTOR_PATTERNS[id]) {
        activePatterns.push(...CONNECTOR_PATTERNS[id]);
      }
    }

    const daysBack = data.lookback_days || 60;
    const start = new Date();
    start.setDate(start.getDate() - daysBack);
    const startDate = start.toISOString().split("T")[0];

    const allResults = [];
    let offset = 0;

    while (offset < MAX_BADGE_SCAN) {
      const resp = await fetch(GRAPHQL_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Token ${token}`,
        },
        body: JSON.stringify({
          query: UNTAGGED_COUNT_QUERY,
          variables: { startDate, limit: 200, offset },
        }),
      });

      if (!resp.ok) return;
      const res = await resp.json();
      const block = res?.data?.allTransactions;
      const batch = block?.results || [];
      const totalCount = block?.totalCount ?? batch.length;

      allResults.push(...batch);
      offset += batch.length;

      if (batch.length === 0 || offset >= totalCount) {
        break;
      }
    }

    const untagged = allResults.filter(t => {
      if (t.pending) return false;
      const tagNames = (t.tags || []).map(tag => tag.name);
      if (tagNames.includes("Retail Sync")) return false;
      const combined = `${t.merchant?.name || ""} ${t.plaidName || ""}`.toLowerCase();
      return activePatterns.some(pat => combined.includes(pat));
    });

    setBadge(untagged.length);
  } catch (_) {
    // Fail silently in background
  }
}

function setBadge(count) {
  if (!browserAPI.action) return;
  const text = count > 0 ? String(count) : "";
  browserAPI.action.setBadgeText({ text });
  browserAPI.action.setBadgeBackgroundColor({ color: "#e0533c" });
}
