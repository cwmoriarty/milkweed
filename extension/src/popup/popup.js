/**
 * Popup Controller for Milkweed Extension.
 * Handles multi-retailer authentication, order-to-transaction matching,
 * itemized splitting, inline categories, search filtering, undo history, and audit export.
 */

import { ConnectorRegistry } from "../connectors/registry.js";
import { MonarchClient } from "../clients/monarchClient.js";
import {
  matchDirect,
  matchSplitShipments,
  matchRefunds,
  findMatchingCategory,
  buildSplitsForOrder,
} from "../engine/matcher.js";

const browserAPI = globalThis.browser || globalThis.chrome;

const registry = new ConnectorRegistry();
const monarchClient = new MonarchClient();

let currentMatches = [];
let availableCategories = [];
let availableTags = [];

// DOM Elements
const monarchStatusEl = document.getElementById("monarch-status");
const retailersStatusEl = document.getElementById("retailers-status");
const scanBtn = document.getElementById("scan-btn");
const applyBtn = document.getElementById("apply-btn");
const exportCsvBtn = document.getElementById("export-csv-btn");
const statusMessageEl = document.getElementById("status-message");
const filterBarEl = document.getElementById("filter-bar");
const searchInput = document.getElementById("search-input");
const tableContainerEl = document.getElementById("table-container");
const matchesTbody = document.getElementById("matches-tbody");
const selectAllCheckbox = document.getElementById("select-all");
const tokenInput = document.getElementById("monarch-token-input");
const saveTokenBtn = document.getElementById("save-token-btn");
const lookbackSelect = document.getElementById("lookback-days");
const toleranceSelect = document.getElementById("tolerance-cents");
const customTagSelect = document.getElementById("custom-tag-select");
const splitModeSelect = document.getElementById("split-mode-select");
const undoBtn = document.getElementById("undo-btn");
const settingsDrawer = document.getElementById("settings-drawer");

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeHttpUrl(url) {
  if (!url) return "";
  try {
    const parsed = new URL(String(url));
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : "";
  } catch (_) {
    return "";
  }
}

document.addEventListener("DOMContentLoaded", async () => {
  await initSettings();
  await checkSessions();
  await checkUndoState();
  setupEventListeners();
});

async function initSettings() {
  const data = await browserAPI.storage.local.get([
    "monarch_token",
    "lookback_days",
    "tolerance",
    "split_mode",
    "custom_tag",
    "enabled_connectors",
  ]);
  if (data.monarch_token) {
    tokenInput.value = data.monarch_token;
    await monarchClient.setToken(data.monarch_token);
  } else {
    const autoToken = await monarchClient.autoDetectToken();
    if (autoToken) {
      tokenInput.value = autoToken;
    }
  }

  if (data.lookback_days !== undefined) lookbackSelect.value = String(data.lookback_days);
  if (data.tolerance !== undefined) toleranceSelect.value = Number(data.tolerance).toFixed(2);
  if (data.split_mode) splitModeSelect.value = data.split_mode;

  // Initialize connector checkboxes and verify granted host permissions
  const storedIds = Array.isArray(data.enabled_connectors)
    ? data.enabled_connectors
    : ["amazon"];

  const verifiedIds = [];
  for (const id of storedIds) {
    const connector = registry.get(id);
    if (!connector) continue;
    if (id === "amazon" || (await connector.hasPermissions())) {
      verifiedIds.push(id);
    }
  }
  if (verifiedIds.length === 0) {
    verifiedIds.push("amazon");
  }
  await registry.setEnabledConnectorIds(verifiedIds);

  const checkboxes = document.querySelectorAll(".retailer-checkbox input");
  checkboxes.forEach(cb => {
    cb.checked = verifiedIds.includes(cb.value);
  });
}

async function checkSessions() {
  // 1. Monarch Session
  if (!monarchClient.token) {
    await monarchClient.autoDetectToken();
  }

  if (monarchClient.token) {
    monarchStatusEl.innerHTML = `<span class="status-dot dot-ready"></span> Monarch`;
    loadMetadata();
  } else {
    monarchStatusEl.innerHTML = `<span class="status-dot dot-alert"></span> Monarch`;
    monarchStatusEl.title = "No active Monarch session token found";
    settingsDrawer.open = true;
  }

  // 2. Retailer Sessions
  try {
    const activeConnectors = await registry.getActiveConnectors();
    const checks = await Promise.all(activeConnectors.map(c => c.checkAuthStatus()));
    const authedCount = checks.filter(c => c.authenticated).length;

    if (authedCount > 0) {
      retailersStatusEl.innerHTML = `<span class="status-dot dot-ready"></span> ${authedCount} Retailers`;
      retailersStatusEl.title = `${authedCount} of ${activeConnectors.length} active retail sources authenticated`;
    } else {
      retailersStatusEl.innerHTML = `<span class="status-dot dot-warning"></span> Retailers (0)`;
      retailersStatusEl.title = "No retail sessions currently logged in";
    }
  } catch (_) {
    retailersStatusEl.innerHTML = `<span class="status-dot dot-neutral"></span> Retailers`;
  }
}

async function loadMetadata() {
  try {
    availableCategories = await monarchClient.loadCategoriesList();
    availableTags = await monarchClient.loadHouseholdTags();

    const data = await browserAPI.storage.local.get("custom_tag");
    customTagSelect.innerHTML = '<option value="">None</option>';
    availableTags.forEach(tag => {
      const opt = document.createElement("option");
      opt.value = tag.name;
      opt.textContent = tag.name;
      if (data.custom_tag && data.custom_tag === tag.name) {
        opt.selected = true;
      }
      customTagSelect.appendChild(opt);
    });
  } catch (_) {
    // Non-fatal if metadata query fails
  }
}

async function checkUndoState() {
  const data = await browserAPI.storage.local.get("last_sync_backup");
  if (data.last_sync_backup && data.last_sync_backup.items?.length > 0) {
    const ageHours = (Date.now() - data.last_sync_backup.timestamp) / (1000 * 60 * 60);
    if (ageHours < 24) {
      undoBtn.textContent = `Undo last sync (${data.last_sync_backup.items.length} items)`;
      undoBtn.hidden = false;
      return;
    }
  }
  undoBtn.hidden = true;
}

function setupEventListeners() {
  saveTokenBtn.addEventListener("click", async () => {
    const token = tokenInput.value.trim();
    await browserAPI.storage.local.set({ monarch_token: token });
    await monarchClient.setToken(token);
    await checkSessions();
    statusMessageEl.textContent = "Monarch token saved.";
  });

  scanBtn.addEventListener("click", handleScan);
  applyBtn.addEventListener("click", handleApply);
  exportCsvBtn.addEventListener("click", handleExportCsv);
  undoBtn.addEventListener("click", handleUndo);

  selectAllCheckbox.addEventListener("change", (e) => {
    const checkboxes = matchesTbody.querySelectorAll("tr:not([hidden]) input.match-checkbox:not(:disabled)");
    checkboxes.forEach(cb => { cb.checked = e.target.checked; });
    updateApplyButton();
  });

  searchInput.addEventListener("input", handleFilter);

  lookbackSelect.addEventListener("change", async (e) => {
    await browserAPI.storage.local.set({ lookback_days: parseInt(e.target.value, 10) });
    browserAPI.runtime.sendMessage?.({ type: "UPDATE_BADGE" });
  });

  toleranceSelect.addEventListener("change", async (e) => {
    await browserAPI.storage.local.set({ tolerance: parseFloat(e.target.value) });
  });

  customTagSelect.addEventListener("change", async (e) => {
    await browserAPI.storage.local.set({ custom_tag: e.target.value });
  });

  splitModeSelect.addEventListener("change", async (e) => {
    await browserAPI.storage.local.set({ split_mode: e.target.value });
  });

  // Connector Checkbox Listeners
  const connectorCheckboxes = document.querySelectorAll(".retailer-checkbox input");
  connectorCheckboxes.forEach(cb => {
    cb.addEventListener("change", async () => {
      // Request permissions first if enabling a connector with optional host permissions
      if (cb.checked) {
        const connector = registry.get(cb.value);
        if (connector) {
          const hasPerms = await connector.hasPermissions();
          if (!hasPerms) {
            const granted = await connector.requestPermissions();
            if (!granted) {
              cb.checked = false;
              statusMessageEl.textContent = `Host permission for ${connector.displayName} was declined.`;
              return;
            }
          }
        }
      }

      const checkedBoxes = Array.from(connectorCheckboxes).filter(c => c.checked).map(c => c.value);
      await registry.setEnabledConnectorIds(checkedBoxes);
      await checkSessions();
      browserAPI.runtime.sendMessage?.({ type: "UPDATE_BADGE" });
    });
  });
}

async function handleScan() {
  scanBtn.disabled = true;
  scanBtn.textContent = "Scanning...";
  statusMessageEl.textContent = "Ingesting active retail sources and querying Monarch transactions...";
  tableContainerEl.hidden = true;
  filterBarEl.hidden = true;
  exportCsvBtn.hidden = true;
  matchesTbody.innerHTML = "";
  currentMatches = [];

  try {
    const lookback = parseInt(lookbackSelect.value, 10);
    const tolerance = parseFloat(toleranceSelect.value);

    // 1. Ingest receipts first so dynamic merchant names (e.g. Shop Pay DTC stores) inform pattern filtering
    const receipts = await registry.fetchAllReceipts({ lookbackDays: lookback });
    const basePatterns = await registry.getActiveMerchantPatterns();
    const discoveredMerchants = receipts
      .map(r => (r.merchantName || "").toLowerCase().trim())
      .filter(Boolean);
    const patterns = Array.from(new Set([...basePatterns, ...discoveredMerchants]));

    // 2. Fetch relevant untagged retail transactions from Monarch
    statusMessageEl.textContent = `Fetching untagged retail transactions (${lookback} days)...`;
    const transactions = await monarchClient.fetchUntaggedRetailTransactions({
      daysBack: lookback,
      merchantPatterns: patterns,
    });

    browserAPI.runtime.sendMessage?.({ type: "UPDATE_BADGE", count: transactions.length });

    if (transactions.length === 0) {
      statusMessageEl.textContent = "All supported retail transactions in Monarch are tagged.";
      return;
    }

    // 3. Multi-tier Matching Engine
    statusMessageEl.textContent = "Running reconciliation engine...";
    const tier1 = matchDirect(receipts, transactions, tolerance, 14);
    const tier2 = matchSplitShipments(receipts, transactions, tier1.matchedOrderIds, tier1.matchedTxIds, tolerance, 28);
    const tier3 = matchRefunds(receipts, transactions, tier2.matchedOrderIds, tier2.matchedTxIds, tolerance);

    currentMatches = [...tier1.matches, ...tier2.matches, ...tier3.matches];

    if (currentMatches.length === 0) {
      statusMessageEl.textContent = `Found ${transactions.length} untagged charges across ${receipts.length} receipts, but none matched within tolerance.`;
    } else {
      statusMessageEl.textContent = `Matched ${currentMatches.length} orders (${tier1.matches.length} direct, ${tier2.matches.length} split, ${tier3.matches.length} refund).`;
      renderMatchesTable(currentMatches);
      selectAllCheckbox.checked = true;
      tableContainerEl.hidden = false;
      filterBarEl.hidden = false;
      exportCsvBtn.hidden = false;
    }
  } catch (err) {
    statusMessageEl.textContent = `Reconciliation error: ${err.message}`;
  } finally {
    scanBtn.disabled = false;
    scanBtn.textContent = "Scan receipts";
    updateApplyButton();
  }
}

function renderMatchesTable(matches) {
  matchesTbody.innerHTML = "";

  matches.forEach((match, index) => {
    let tierTagClass = "type-tag";
    if (match.tier === "Split Shipment") tierTagClass = "type-tag split";
    else if (match.tier === "Refund Match") tierTagClass = "type-tag refund";

    const txDates = match.transactions
      .map(t => (t.date ? t.date.toISOString().split("T")[0] : ""))
      .filter(Boolean)
      .join("<br>");
    const txAmts = match.transactions.map(t => {
      const sign = t.isCredit ? "+" : "-";
      return `${sign}$${t.absAmount.toFixed(2)}`;
    }).join("<br>");

    // Resolve category selection consistently against loaded Monarch categories
    const fallbackCatId = match.transactions[0]?.categoryId || null;
    const matchedCat = findMatchingCategory(availableCategories, match.categoryId, fallbackCatId);
    if (matchedCat) {
      match.selectedCategoryId = matchedCat.id;
      match.selectedCategoryName = matchedCat.name;
    }

    let categorySelectHtml = `<select class="category-select" data-match-index="${index}" aria-label="Category for order ${escapeHtml(match.order.orderId)}">`;
    if (availableCategories.length > 0) {
      availableCategories.forEach(c => {
        const selected = matchedCat && c.id === matchedCat.id ? "selected" : "";
        categorySelectHtml += `<option value="${escapeHtml(c.id)}" ${selected}>${escapeHtml(c.name)}</option>`;
      });
    } else {
      const catLabel = escapeHtml(match.categoryId || "Shopping");
      categorySelectHtml += `<option value="${catLabel}" selected>${catLabel}</option>`;
    }
    categorySelectHtml += `</select>`;

    const merchantName = match.order.merchantName || "Retail";
    const safeUrl = safeHttpUrl(match.order.orderUrl);
    const orderIdText = `#${escapeHtml(match.order.orderId)}`;
    const orderLinkHtml = safeUrl
      ? `<a href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer" class="order-link">${orderIdText}</a>`
      : `<span class="order-link">${orderIdText}</span>`;

    // Main Row
    const tr = document.createElement("tr");
    tr.dataset.index = String(index);
    tr.dataset.search = `${merchantName} ${match.order.orderId} ${match.transactions.map(t => t.absAmount).join(" ")} ${match.order.items.map(i => i.name || i.title).join(" ")} ${matchedCat?.name || match.categoryId}`.toLowerCase();

    tr.innerHTML = `
      <td class="th-check">
        <input type="checkbox" class="match-checkbox" data-index="${index}" checked aria-label="Select match for order ${escapeHtml(match.order.orderId)}">
      </td>
      <td class="tabular">
        <span class="charge-amount">${txAmts}</span><br>
        <span class="charge-date">${txDates}</span>
      </td>
      <td>
        <span class="chevron-toggle" data-target="drawer-${index}" title="View items">›</span>
        <span class="merchant-badge">${escapeHtml(merchantName)}</span>
        ${orderLinkHtml}<br>
        <span class="items-count" data-target="drawer-${index}">${match.order.items.length} item(s)</span>
      </td>
      <td id="status-cell-${index}"><span class="${tierTagClass}">${escapeHtml(match.tier)}</span></td>
      <td>${categorySelectHtml}</td>
    `;

    // Line Item Drawer Row
    const drawerTr = document.createElement("tr");
    drawerTr.id = `drawer-${index}`;
    drawerTr.className = "drawer-row";
    drawerTr.hidden = true;

    let itemsHtml = `<div class="items-drawer">`;
    if (match.order.items.length > 0) {
      match.order.items.forEach(item => {
        const priceVal = item.unitPrice !== null ? item.unitPrice : item.price;
        const priceStr = priceVal !== null ? `$${Number(priceVal).toFixed(2)}` : "";
        itemsHtml += `
          <div class="item-line">
            <span>${escapeHtml(item.quantity)}× ${escapeHtml(item.name || item.title)}</span>
            <span class="item-price">${escapeHtml(priceStr)}</span>
          </div>`;
      });
    } else {
      const totalStr = match.order.totalAmount != null ? `$${match.order.totalAmount.toFixed(2)}` : "";
      itemsHtml += `<div class="item-line"><span>${escapeHtml(merchantName)} item</span><span class="item-price">${escapeHtml(totalStr)}</span></div>`;
    }
    itemsHtml += `</div>`;
    drawerTr.innerHTML = `<td colspan="5" style="padding:0;">${itemsHtml}</td>`;

    // Event listeners
    tr.querySelector("input.match-checkbox").addEventListener("change", updateApplyButton);

    tr.querySelector("select.category-select").addEventListener("change", (e) => {
      match.selectedCategoryId = e.target.value;
      match.selectedCategoryName = e.target.options[e.target.selectedIndex].text;
    });

    const toggleAccordion = () => {
      const isHidden = drawerTr.hidden;
      drawerTr.hidden = !isHidden;
      const chevron = tr.querySelector(".chevron-toggle");
      if (chevron) chevron.classList.toggle("expanded", !drawerTr.hidden);
    };

    tr.querySelector(".chevron-toggle").addEventListener("click", toggleAccordion);
    tr.querySelector(".items-count").addEventListener("click", toggleAccordion);

    matchesTbody.appendChild(tr);
    matchesTbody.appendChild(drawerTr);
  });
}

function handleFilter() {
  const query = searchInput.value.toLowerCase().trim();
  const rows = matchesTbody.querySelectorAll("tr[data-search]");

  rows.forEach(row => {
    const text = row.dataset.search || "";
    const matches = query === "" || text.includes(query);
    row.hidden = !matches;
    const drawer = document.getElementById(`drawer-${row.dataset.index}`);
    if (drawer && !matches) drawer.hidden = true;
  });

  updateApplyButton();
}

function updateApplyButton() {
  const selected = matchesTbody.querySelectorAll("tr:not([hidden]) input.match-checkbox:checked:not(:disabled)");
  applyBtn.textContent = `Apply matches (${selected.length})`;
  applyBtn.disabled = selected.length === 0;
}

function handleExportCsv() {
  if (currentMatches.length === 0) return;

  const headers = ["Bank Date", "Bank Amount", "Merchant", "Order ID", "Tier", "Category", "Items", "Order URL"];
  const rows = [headers.join(",")];

  currentMatches.forEach(match => {
    const dateStr = match.transactions.map(t => (t.date ? t.date.toISOString().split("T")[0] : "")).join("; ");
    const amtStr = match.transactions.map(t => (t.isCredit ? "+" : "-") + t.absAmount.toFixed(2)).join("; ");
    const itemsStr = match.order.items
      .map(i => `${i.quantity}x ${(i.name || i.title || "").replace(/"/g, '""')} ($${i.unitPrice ?? i.price ?? 0})`)
      .join("; ");
    const cat = (match.selectedCategoryName || match.categoryId || "Shopping").replace(/"/g, '""');
    const merch = (match.order.merchantName || "Retail").replace(/"/g, '""');

    rows.push([
      `"${dateStr}"`,
      `"${amtStr}"`,
      `"${merch}"`,
      `"${String(match.order.orderId).replace(/"/g, '""')}"`,
      `"${match.tier}"`,
      `"${cat}"`,
      `"${itemsStr}"`,
      `"${safeHttpUrl(match.order.orderUrl)}"`
    ].join(","));
  });

  const blob = new Blob([rows.join("\n")], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  const dateStr = new Date().toISOString().split("T")[0];
  a.href = url;
  a.download = `milkweed-sync-${dateStr}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

async function handleApply() {
  const selectedCheckboxes = matchesTbody.querySelectorAll("tr:not([hidden]) input.match-checkbox:checked:not(:disabled)");
  if (selectedCheckboxes.length === 0) return;

  applyBtn.disabled = true;
  scanBtn.disabled = true;
  exportCsvBtn.disabled = true;

  const customTag = customTagSelect.value || null;
  const shouldSplit = splitModeSelect.value === "split";
  const backupItems = [];
  let appliedCount = 0;
  let failedCount = 0;
  let lastErrorMsg = "";

  for (const cb of selectedCheckboxes) {
    const idx = parseInt(cb.dataset.index, 10);
    const match = currentMatches[idx];

    statusMessageEl.textContent = `Applying updates for #${match.order.orderId} (${appliedCount + failedCount + 1}/${selectedCheckboxes.length})...`;

    try {
      let rowSplitApplied = false;
      const pendingBackups = [];

      for (const update of match.updates) {
        const tx = match.transactions.find(t => t.id === update.transactionId);
        const categoryIdToApply = match.selectedCategoryId || update.categoryId;

        const canSplit =
          shouldSplit &&
          match.order.items.length > 1 &&
          match.transactions.length === 1 &&
          match.tier !== "Split Shipment" &&
          tx &&
          !tx.hasSplitTransactions;

        let splits = [];
        if (canSplit) {
          const fallbackCatId = await monarchClient.resolveCategoryId(categoryIdToApply);
          splits = buildSplitsForOrder(match.order, tx, availableCategories, fallbackCatId);
        }

        if (canSplit && splits.length > 1) {
          await monarchClient.splitTransaction({
            transactionId: tx.id,
            splits,
          });
          await monarchClient.updateTransaction({
            transactionId: tx.id,
            notes: update.notes,
            syncTag: match.tier,
            customTag: customTag,
            existingTags: tx.tags,
          });
          rowSplitApplied = true;
        } else {
          await monarchClient.updateTransaction({
            transactionId: update.transactionId,
            categoryId: categoryIdToApply,
            categoryName: match.selectedCategoryName || update.categoryId,
            notes: update.notes,
            syncTag: match.tier,
            customTag: customTag,
            existingTags: tx ? tx.tags : [],
          });
        }

        if (tx) {
          pendingBackups.push({
            transactionId: tx.id,
            previousNotes: tx.notes || "",
            previousCategoryId: tx.categoryId || null,
            previousTags: Array.isArray(tx.tags) ? [...tx.tags] : [],
            wasSplit: rowSplitApplied,
          });
        }
      }

      backupItems.push(...pendingBackups);
      appliedCount++;
      cb.checked = false;
      cb.disabled = true;

      const statusCell = document.getElementById(`status-cell-${idx}`);
      if (statusCell && match.transactions[0]) {
        const splitLabel = rowSplitApplied ? "Split" : "Synced";
        const txUrl = `https://app.monarchmoney.com/transactions?transactionId=${encodeURIComponent(match.transactions[0].id)}`;
        statusCell.innerHTML = `
          <span class="type-tag synced">${splitLabel}</span>
          <a href="${txUrl}" target="_blank" rel="noopener noreferrer" class="view-link" title="Open in Monarch">View ↗</a>
        `;
      }
    } catch (e) {
      failedCount++;
      lastErrorMsg = e?.message || "Update error";
      console.error(`Failed to update Order #${match.order.orderId}:`, e);
      const statusCell = document.getElementById(`status-cell-${idx}`);
      if (statusCell) {
        statusCell.innerHTML = `<span class="type-tag refund" title="${escapeHtml(lastErrorMsg)}">Failed</span>`;
      }
    }
  }

  if (backupItems.length > 0) {
    await browserAPI.storage.local.set({
      last_sync_backup: {
        timestamp: Date.now(),
        items: backupItems,
      },
    });
    await checkUndoState();
  }

  browserAPI.runtime.sendMessage?.({ type: "UPDATE_BADGE" });

  if (failedCount > 0) {
    statusMessageEl.textContent = `Applied ${appliedCount} updates (${failedCount} failed: ${lastErrorMsg}).`;
  } else {
    statusMessageEl.textContent = `Applied ${appliedCount} updates to Monarch.`;
  }
  updateApplyButton();
  scanBtn.disabled = false;
  exportCsvBtn.disabled = false;
}

async function handleUndo() {
  const data = await browserAPI.storage.local.get("last_sync_backup");
  const backup = data.last_sync_backup;
  if (!backup || !backup.items || backup.items.length === 0) return;

  const confirmed = confirm(`Revert ${backup.items.length} transaction updates in Monarch Money back to their previous notes and categories?`);
  if (!confirmed) return;

  undoBtn.disabled = true;
  undoBtn.textContent = "Reverting...";
  statusMessageEl.textContent = "Reverting transactions in Monarch Money...";

  let reverted = 0;
  let failed = 0;
  for (const item of backup.items) {
    try {
      await monarchClient.restoreTransaction({
        transactionId: item.transactionId,
        categoryId: item.previousCategoryId,
        notes: item.previousNotes,
        previousTags: item.previousTags,
        wasSplit: Boolean(item.wasSplit),
      });
      reverted++;
    } catch (e) {
      failed++;
      console.error("Failed to restore transaction:", item.transactionId, e);
    }
  }

  if (failed === 0) {
    await browserAPI.storage.local.remove("last_sync_backup");
  }
  await checkUndoState();
  undoBtn.disabled = false;

  browserAPI.runtime.sendMessage?.({ type: "UPDATE_BADGE" });

  statusMessageEl.textContent =
    failed > 0
      ? `Reverted ${reverted} transactions (${failed} failed).`
      : `Reverted ${reverted} transactions to previous state.`;
  tableContainerEl.hidden = true;
  filterBarEl.hidden = true;
  exportCsvBtn.hidden = true;
}
