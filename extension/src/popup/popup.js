/**
 * Milkweed Browser Access & Monarch Launcher Helper.
 *
 * Milkweed's full workspace (Reconcile, Map, Analytics, Settings) lives directly inside
 * Monarch Money (`app.monarch.com`). This minimal extension-origin page exists solely for:
 *   1. MV3 optional host permission prompts (`permissions.request({ origins })`, which
 *      browsers require to run from a direct click inside an extension page).
 *   2. The `options_ui` entry point in browser extension managers.
 */

import { ConnectorRegistry } from "../connectors/registry.js";
import { logDiag } from "../utils/diag.js";

const browserAPI = globalThis.browser || globalThis.chrome;

export const MAP_OPTIONAL_ORIGINS = Object.freeze([
  "https://tile.openstreetmap.org/*",
  "https://server.arcgisonline.com/*",
  "https://nominatim.openstreetmap.org/*",
]);

function formatHostLabel(originPattern) {
  return String(originPattern || "").replace(/^https?:\/\//i, "").replace(/\/\*$/, "");
}

function getPermissionGroups() {
  const registry = new ConnectorRegistry();
  const retailerGroups = registry
    .getAll()
    .filter((c) => c.id !== "amazon")
    .map((c) => ({
      id: c.id,
      kind: "connector",
      label: c.displayName,
      origins: [...c.requiredOrigins],
      description: `Allow Milkweed to read your ${c.displayName} orders directly in your browser. Nothing leaves your device.`,
    }));

  return [
    ...retailerGroups,
    {
      id: "maps",
      kind: "maps",
      label: "Map tiles & OpenStreetMap",
      origins: [...MAP_OPTIONAL_ORIGINS],
      description:
        "Allow Milkweed to load street map tiles (ArcGIS, OpenStreetMap) and run optional place lookups. Amounts and dates are never sent.",
    },
  ];
}

function containsOrigins(origins) {
  if (!browserAPI?.permissions?.contains) return Promise.resolve(true);
  try {
    if (globalThis.browser?.permissions?.contains) {
      return globalThis.browser.permissions.contains({ origins }).then(Boolean).catch(() => false);
    }
    return new Promise((resolve) => {
      browserAPI.permissions.contains({ origins }, (granted) => {
        if (browserAPI.runtime?.lastError) {
          resolve(false);
          return;
        }
        resolve(Boolean(granted));
      });
    });
  } catch (e) {
    logDiag("popup.containsOrigins", e);
    return Promise.resolve(false);
  }
}

/**
 * Must be called synchronously inside a user-gesture click handler before any `await`
 * so Safari, Firefox, and Chrome preserve transient user activation.
 */
function requestOriginsSync(origins) {
  if (!browserAPI?.permissions?.request) return Promise.resolve(true);
  try {
    if (globalThis.browser?.permissions?.request) {
      return globalThis.browser.permissions.request({ origins }).then(Boolean).catch(() => false);
    }
    return new Promise((resolve) => {
      browserAPI.permissions.request({ origins }, (granted) => {
        if (browserAPI.runtime?.lastError) {
          resolve(false);
          return;
        }
        resolve(Boolean(granted));
      });
    });
  } catch (e) {
    logDiag("popup.requestOrigins", e);
    return Promise.resolve(false);
  }
}

function removeOriginsSync(origins) {
  if (!browserAPI?.permissions?.remove) return Promise.resolve(false);
  try {
    if (globalThis.browser?.permissions?.remove) {
      return globalThis.browser.permissions.remove({ origins }).then(Boolean).catch(() => false);
    }
    return new Promise((resolve) => {
      browserAPI.permissions.remove({ origins }, (removed) => {
        if (browserAPI.runtime?.lastError) {
          resolve(false);
          return;
        }
        resolve(Boolean(removed));
      });
    });
  } catch (e) {
    logDiag("popup.removeOrigins", e);
    return Promise.resolve(false);
  }
}

async function sendRuntimeMessage(payload) {
  try {
    const res = browserAPI?.runtime?.sendMessage?.(payload);
    if (res && typeof res.then === "function") return await res.catch(() => null);
    return res || null;
  } catch (e) {
    logDiag("popup.sendRuntimeMessage", e);
    return null;
  }
}

async function markPermissionsUpdated(grantedConnectorIds = []) {
  const registry = new ConnectorRegistry();
  if (grantedConnectorIds.length > 0) {
    const current = await registry.getEnabledConnectorIds();
    const next = Array.from(new Set([...current, ...grantedConnectorIds]));
    await registry.setEnabledConnectorIds(next);
    await browserAPI?.storage?.local?.remove?.("last_scan_state")?.catch?.(() => {});
  }
  try {
    await browserAPI?.storage?.local?.set?.({ milkweed_permissions_updated_at: Date.now() });
  } catch (e) {
    logDiag("popup.markPermissionsUpdated", e);
  }
}

async function disableRevokedConnector(connectorId) {
  const registry = new ConnectorRegistry();
  const current = await registry.getEnabledConnectorIds();
  const next = current.filter((id) => id !== connectorId);
  await registry.setEnabledConnectorIds(next);
  await browserAPI?.storage?.local?.remove?.("last_scan_state")?.catch?.(() => {});
  try {
    await browserAPI?.storage?.local?.set?.({ milkweed_permissions_updated_at: Date.now() });
  } catch (e) {
    logDiag("popup.disableRevokedConnector", e);
  }
}

async function returnToMonarchTab(returnTabId, route = "/transactions/retail-sync") {
  if (Number.isInteger(returnTabId) && returnTabId >= 0) {
    await sendRuntimeMessage({ type: "FOCUS_RETURN_TAB", tabId: returnTabId });
  } else {
    await sendRuntimeMessage({ type: "OPEN_MONARCH_MILKWEED", route, preserveMilkweedRoute: false });
  }
  try {
    window.close();
  } catch (e) {
    logDiag("popup.closeHelper", e);
  }
}

function showStatus(el, text, isError = false) {
  if (!el) return;
  el.textContent = text;
  el.classList.toggle("is-err", Boolean(isError));
  el.hidden = !text;
}

async function initGrantMode(grantKey, returnTabId, groups) {
  const grantCard = document.getElementById("grant-card");
  const launcherBody = document.getElementById("launcher-body");
  const titleEl = document.getElementById("grant-title");
  const descEl = document.getElementById("grant-desc");
  const hostsEl = document.getElementById("grant-hosts");
  const allowBtn = document.getElementById("grant-allow-btn");
  const cancelBtn = document.getElementById("grant-cancel-btn");
  const statusEl = document.getElementById("grant-status");

  let targetGroups = [];
  if (grantKey === "all") {
    const retailers = groups.filter((g) => g.kind === "connector");
    const checks = await Promise.all(retailers.map((g) => containsOrigins(g.origins)));
    targetGroups = retailers.filter((_, i) => !checks[i]);
    if (targetGroups.length === 0) targetGroups = retailers;
  } else {
    const match = groups.find((g) => g.id === grantKey);
    if (match) targetGroups = [match];
  }

  if (targetGroups.length === 0) return false;

  const origins = Array.from(new Set(targetGroups.flatMap((g) => g.origins)));
  const connectorIds = targetGroups.filter((g) => g.kind === "connector").map((g) => g.id);

  launcherBody.hidden = true;
  grantCard.hidden = false;

  if (targetGroups.length === 1) {
    titleEl.textContent = `Allow ${targetGroups[0].label}`;
    descEl.textContent = targetGroups[0].description;
  } else {
    titleEl.textContent = `Allow ${targetGroups.map((g) => g.label).join(", ")}`;
    descEl.textContent =
      "Allow Milkweed to read order history from your selected retailers directly in your browser. Nothing leaves your device.";
  }

  hostsEl.replaceChildren();
  for (const origin of origins) {
    const li = document.createElement("li");
    li.className = "mw-host-chip";
    li.textContent = formatHostLabel(origin);
    hostsEl.appendChild(li);
  }

  const fallbackRoute = grantKey === "maps" ? "/transactions?view=milkweed-map" : "/settings/referrals";

  allowBtn.addEventListener("click", () => {
    // Synchronous call preserves transient user activation across Chrome, Firefox, and Safari
    const reqPromise = requestOriginsSync(origins);
    allowBtn.disabled = true;
    reqPromise.then(async (granted) => {
      allowBtn.disabled = false;
      if (granted) {
        await markPermissionsUpdated(connectorIds);
        await returnToMonarchTab(returnTabId, fallbackRoute);
      } else {
        showStatus(statusEl, "Browser permission was not granted.", true);
      }
    });
  });

  cancelBtn.addEventListener("click", () => {
    returnToMonarchTab(returnTabId, fallbackRoute);
  });

  return true;
}

async function renderPermissionsList(groups) {
  const listEl = document.getElementById("permissions-list");
  const statusEl = document.getElementById("launcher-status");
  if (!listEl) return;

  const states = await Promise.all(groups.map((g) => containsOrigins(g.origins)));
  const nodes = [];

  groups.forEach((group, idx) => {
    const granted = Boolean(states[idx]);
    const row = document.createElement("div");
    row.className = "mw-perm-row";

    const info = document.createElement("div");
    info.className = "mw-perm-info";
    const name = document.createElement("span");
    name.className = "mw-perm-name";
    name.textContent = group.label;
    const hosts = document.createElement("span");
    hosts.className = "mw-perm-hosts";
    const hostsText = group.origins.map(formatHostLabel).join(" · ");
    hosts.textContent = hostsText;
    hosts.title = hostsText;
    info.append(name, hosts);

    const right = document.createElement("div");
    right.className = "mw-perm-right";

    const badge = document.createElement("span");
    badge.className = `mw-badge${granted ? " is-ok" : ""}`;
    badge.textContent = granted ? "Allowed" : "Not granted";

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = granted ? "mw-btn mw-btn-sm" : "mw-btn mw-btn-primary mw-btn-sm";
    btn.textContent = granted ? "Revoke" : "Allow";
    btn.setAttribute("aria-label", `${granted ? "Revoke" : "Allow"} ${group.label}`);
    btn.addEventListener("click", () => {
      showStatus(statusEl, "");
      if (granted) {
        const p = removeOriginsSync(group.origins);
        btn.disabled = true;
        p.then(async (removed) => {
          btn.disabled = false;
          if (removed) {
            if (group.kind === "connector") await disableRevokedConnector(group.id);
            else await markPermissionsUpdated([]);
            await renderPermissionsList(groups);
          } else {
            showStatus(statusEl, `Could not revoke permission for ${group.label}.`, true);
          }
        });
      } else {
        const p = requestOriginsSync(group.origins);
        btn.disabled = true;
        p.then(async (ok) => {
          btn.disabled = false;
          if (ok) {
            await markPermissionsUpdated(group.kind === "connector" ? [group.id] : []);
            await renderPermissionsList(groups);
          } else {
            showStatus(statusEl, `Permission not granted for ${group.label}.`, true);
          }
        });
      }
    });

    right.append(badge, btn);
    row.append(info, right);
    nodes.push(row);
  });

  listEl.replaceChildren(...nodes);
}

async function initManualTokenSection() {
  const input = document.getElementById("manual-token-input");
  const saveBtn = document.getElementById("save-token-btn");
  const clearBtn = document.getElementById("clear-token-btn");
  const statusEl = document.getElementById("token-status");
  if (!input || !saveBtn || !clearBtn) return;

  try {
    const stored = await browserAPI?.storage?.local?.get?.("monarch_token");
    const hasToken = Boolean(stored?.monarch_token);
    clearBtn.hidden = !hasToken;
    if (hasToken) input.placeholder = "Saved (paste to replace)";
  } catch (e) {
    logDiag("popup.readManualToken", e);
  }

  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !saveBtn.disabled) {
      event.preventDefault();
      saveBtn.click();
    }
  });

  saveBtn.addEventListener("click", async () => {
    const token = String(input.value || "").trim();
    if (!token) return;
    saveBtn.disabled = true;
    const res = await sendRuntimeMessage({ type: "MONARCH_RS_SET_MANUAL_TOKEN", token });
    saveBtn.disabled = false;
    if (res?.ok && res.monarchConnected) {
      input.value = "";
      input.placeholder = "Saved (paste to replace)";
      clearBtn.hidden = false;
      showStatus(statusEl, "Token saved and connected.");
    } else {
      clearBtn.hidden = !res?.hasStoredMonarchToken;
      showStatus(statusEl, res?.error || "Could not verify token.", true);
    }
  });

  clearBtn.addEventListener("click", async () => {
    clearBtn.disabled = true;
    const res = await sendRuntimeMessage({ type: "MONARCH_RS_SET_MANUAL_TOKEN", token: "" });
    clearBtn.disabled = false;
    if (res?.ok) {
      input.placeholder = "Paste Monarch token";
      clearBtn.hidden = true;
      showStatus(statusEl, "Manual token cleared.");
    } else {
      showStatus(statusEl, res?.error || "Could not clear token.", true);
    }
  });
}

async function init() {
  const verEl = document.getElementById("version-badge");
  const ver = browserAPI?.runtime?.getManifest?.()?.version || "";
  if (verEl && ver) verEl.textContent = `v${ver}`;

  const openMonarchBtn = document.getElementById("open-monarch-btn");
  openMonarchBtn?.addEventListener("click", () => {
    sendRuntimeMessage({
      type: "OPEN_MONARCH_MILKWEED",
      route: "/transactions/retail-sync",
      preserveMilkweedRoute: true,
    });
  });

  for (const btn of document.querySelectorAll("[data-route]")) {
    btn.addEventListener("click", () => {
      const route = btn.getAttribute("data-route") || "/transactions/retail-sync";
      sendRuntimeMessage({ type: "OPEN_MONARCH_MILKWEED", route, preserveMilkweedRoute: false });
    });
  }

  const groups = getPermissionGroups();
  const params = new URLSearchParams(window.location.search);
  const grantKey = (params.get("grant") || "").trim().toLowerCase();
  const rawReturnTabId = Number.parseInt(params.get("returnTabId") || "", 10);
  const returnTabId = Number.isInteger(rawReturnTabId) && rawReturnTabId >= 0 ? rawReturnTabId : null;

  if (grantKey) {
    const handled = await initGrantMode(grantKey, returnTabId, groups);
    if (handled) return;
  }

  await renderPermissionsList(groups);
  await initManualTokenSection();
}

if (typeof document !== "undefined") {
  init();
}
