/**
 * Ingestion, normalization, and reconciliation ledger for Monarch's official Retail Sync
 * (`retailOrdersConnection` on `api.monarch.com/graphql`, backing `/transactions/retail-sync`)
 * plus a manual copy/paste table or HTML import fallback.
 */

import { NormalizedReceipt, NormalizedItem, parseValidDate } from "./models.js";

export const RECONCILED_ORDERS_STORAGE_KEY = "milkweed_reconciled_orders";
const MAX_RECONCILED_LEDGER_ENTRIES = 2000;
const GENERIC_SHOP_MERCHANTS = new Set(["shop pay", "shop", "shopify", "shop.com", "shop.app"]);

const VENDOR_PLATFORM_MAP = {
  amazon: { sourcePlatform: "amazon", merchantName: "Amazon" },
  amazon_fresh: { sourcePlatform: "amazon", merchantName: "Amazon Fresh" },
  whole_foods: { sourcePlatform: "amazon", merchantName: "Whole Foods" },
  whole_foods_market: { sourcePlatform: "amazon", merchantName: "Whole Foods" },
  target: { sourcePlatform: "target", merchantName: "Target" },
  target_circle: { sourcePlatform: "target", merchantName: "Target" },
  walmart: { sourcePlatform: "walmart", merchantName: "Walmart" },
  costco: { sourcePlatform: "costco", merchantName: "Costco" },
  costco_wholesale: { sourcePlatform: "costco", merchantName: "Costco" },
  shop: { sourcePlatform: "shop_app", merchantName: "Shop Pay" },
  shop_pay: { sourcePlatform: "shop_app", merchantName: "Shop Pay" },
  shopify: { sourcePlatform: "shop_app", merchantName: "Shop Pay" },
  shop_app: { sourcePlatform: "shop_app", merchantName: "Shop Pay" },
};

export function mapOfficialVendorToPlatform(vendor) {
  const key = String(vendor || "").trim().toLowerCase().replace(/[\s&/-]+/g, "_").replace(/_+/g, "_");
  if (VENDOR_PLATFORM_MAP[key]) return VENDOR_PLATFORM_MAP[key];
  if (key.includes("amazon") || key.includes("amzn") || key.includes("whole_foods")) return VENDOR_PLATFORM_MAP.amazon;
  if (key.includes("target")) return VENDOR_PLATFORM_MAP.target;
  if (key.includes("walmart") || key.includes("wal_mart")) return VENDOR_PLATFORM_MAP.walmart;
  if (key.includes("costco")) return VENDOR_PLATFORM_MAP.costco;
  if (key.includes("shop")) return VENDOR_PLATFORM_MAP.shop_app;
  const cleanName = String(vendor || "Retail").trim() || "Retail";
  return { sourcePlatform: key || "monarch_retail_sync", merchantName: cleanName };
}

export function normalizeOrderIdKey(orderId) {
  return String(orderId || "").trim().toLowerCase().replace(/^#/, "");
}

export function makeReconciledLedgerKey(sourcePlatform, orderId) {
  const oid = normalizeOrderIdKey(orderId);
  if (!oid) return "";
  const plat = String(sourcePlatform || "").trim().toLowerCase() || "retail";
  return `${plat}::${oid}`;
}

const ledgerOrderIdIndex = new WeakMap();

function getLedgerOrderIdIndex(ledger) {
  let byOid = ledgerOrderIdIndex.get(ledger);
  const keyCount = Object.keys(ledger).length;
  if (byOid && byOid._size === keyCount) return byOid;
  byOid = new Map();
  byOid._size = keyCount;
  for (const entry of Object.values(ledger)) {
    if (!entry || typeof entry !== "object") continue;
    const norm = normalizeOrderIdKey(entry.orderId);
    if (!norm) continue;
    let list = byOid.get(norm);
    if (!list) {
      list = [];
      byOid.set(norm, list);
    }
    list.push(entry);
  }
  ledgerOrderIdIndex.set(ledger, byOid);
  return byOid;
}

export function lookupReconciledOrder(ledger, { sourcePlatform = "", vendor = "", orderId = "" } = {}) {
  if (!ledger || typeof ledger !== "object") return null;
  const oid = normalizeOrderIdKey(orderId);
  if (!oid) return null;

  const resolvedPlat = sourcePlatform
    ? String(sourcePlatform).trim().toLowerCase()
    : vendor
      ? mapOfficialVendorToPlatform(vendor).sourcePlatform
      : "";

  if (resolvedPlat) {
    const direct = ledger[`${resolvedPlat}::${oid}`];
    if (direct && typeof direct === "object") return direct;
  }

  const matches = getLedgerOrderIdIndex(ledger).get(oid);
  if (!matches) return null;
  for (const entry of matches) {
    const entryPlat = String(entry.sourcePlatform || "").trim().toLowerCase();
    if (
      !resolvedPlat ||
      resolvedPlat === "retail" ||
      resolvedPlat === "monarch_retail_sync" ||
      !entryPlat ||
      entryPlat === "retail" ||
      entryPlat === "monarch_retail_sync" ||
      entryPlat === resolvedPlat
    ) {
      return entry;
    }
  }
  return null;
}

function pruneReconciledLedger(ledger) {
  if (!ledger || typeof ledger !== "object") return {};
  const entries = Object.entries(ledger).filter(([, v]) => v && typeof v === "object" && v.orderId);
  if (entries.length <= MAX_RECONCILED_LEDGER_ENTRIES) {
    return Object.fromEntries(entries);
  }
  entries.sort((a, b) => Number(b[1]?.syncedAt || 0) - Number(a[1]?.syncedAt || 0));
  return Object.fromEntries(entries.slice(0, MAX_RECONCILED_LEDGER_ENTRIES));
}

export function extractOrderRefsFromNote(notes, merchantHint = "") {
  const text = String(notes || "");
  if (!text) return [];
  const fallbackPlat = merchantHint ? mapOfficialVendorToPlatform(merchantHint).sourcePlatform : "retail";
  const found = [];
  const seen = new Set();

  const pushRef = (rawId, plat) => {
    const clean = String(rawId || "").trim().replace(/^#/, "").replace(/[.,;:)\]]+$/, "");
    if (clean.length < 4 || !/\d/.test(clean)) return;
    if (/^(?:details|orders|history|receipt|receipts|account|summary|invoice|purchase)$/i.test(clean)) return;
    const key = `${plat}::${clean.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    found.push({ orderId: clean, sourcePlatform: plat });
  };

  let m;
  const amzUrlRe = /amazon\.[a-z.]+\/[^\s"'<>]*?[?&]orderID=([A-Za-z0-9-]{5,})/gi;
  while ((m = amzUrlRe.exec(text)) !== null) {
    pushRef(m[1], "amazon");
  }

  const storePathRe = /https?:\/\/(?:www\.|pay\.)?(target\.com|walmart\.com|costco\.com|shop\.app|shop\.com)\/[^\s"'<>]*?\/(?:orders|receipts?)(?:\/(?:details|stores))?\/([A-Za-z0-9-]{4,})/gi;
  while ((m = storePathRe.exec(text)) !== null) {
    const host = m[1].toLowerCase();
    const plat = host.includes("target")
      ? "target"
      : host.includes("walmart")
        ? "walmart"
        : host.includes("costco")
          ? "costco"
          : "shop_app";
    pushRef(m[2], plat);
  }

  const orderHashRe = /\bOrder\s+#([A-Za-z0-9-]{4,})/gi;
  while ((m = orderHashRe.exec(text)) !== null) {
    pushRef(m[1], fallbackPlat);
  }

  return found;
}

export async function readReconciledOrdersLedger(browserAPI = null) {
  const api = browserAPI || globalThis.browser || globalThis.chrome;
  try {
    const stored = await api?.storage?.local?.get?.(RECONCILED_ORDERS_STORAGE_KEY);
    const raw = stored?.[RECONCILED_ORDERS_STORAGE_KEY];
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      return { ...raw };
    }
  } catch (_) {
    // Storage unavailable in isolated unit tests
  }
  return {};
}

let ledgerWriteChain = Promise.resolve();
function enqueueLedgerWrite(task) {
  const next = ledgerWriteChain.then(task, task);
  ledgerWriteChain = next.catch(() => {});
  return next;
}

export function recordReconciledMatches(browserAPI, appliedRecords = []) {
  return enqueueLedgerWrite(async () => {
    const api = browserAPI || globalThis.browser || globalThis.chrome;
    if (!api?.storage?.local?.set || !Array.isArray(appliedRecords) || appliedRecords.length === 0) {
      return {};
    }
    const ledger = await readReconciledOrdersLedger(api);
    const now = Date.now();
    let changed = false;

    for (const rec of appliedRecords) {
      const order = rec?.order;
      const orderId = String(order?.orderId || rec?.orderId || "").trim().replace(/^#/, "");
      if (!orderId) continue;
      const sourcePlatform =
        String(order?.sourcePlatform || rec?.sourcePlatform || "").trim().toLowerCase() ||
        mapOfficialVendorToPlatform(order?.merchantName || rec?.merchantName || "").sourcePlatform;
      const key = makeReconciledLedgerKey(sourcePlatform, orderId);
      if (!key) continue;

      const txs = Array.isArray(rec?.transactions) ? rec.transactions : [];
      const txIds = Array.from(
        new Set([
          ...(Array.isArray(ledger[key]?.transactionIds) ? ledger[key].transactionIds : []),
          ...txs.map(t => String(t?.id || "")).filter(Boolean),
          ...(rec?.transactionId ? [String(rec.transactionId)] : []),
        ])
      );
      const primaryTxId = txIds[0] || ledger[key]?.primaryTransactionId || "";
      const txAmountSum = txs.reduce((sum, t) => {
        const amt = Number(t?.absAmount ?? Math.abs(Number(t?.amount || 0)));
        return sum + (Number.isFinite(amt) ? amt : 0);
      }, 0);
      const isRefundTier = String(rec?.tier || "").toLowerCase().includes("refund") || txs.some(t => t?.isCredit || Number(t?.amount) > 0);
      const prevAmount = Number(ledger[key]?.amount || 0);
      const nextAmount = isRefundTier
        ? prevAmount
        : Math.round(Math.max(prevAmount, txAmountSum || Number(order?.netChargedAmount ?? order?.totalAmount ?? 0)) * 100) / 100;

      ledger[key] = {
        orderId,
        sourcePlatform,
        merchantName: String(order?.merchantName || rec?.merchantName || ledger[key]?.merchantName || "Retail"),
        primaryTransactionId: primaryTxId,
        transactionIds: txIds,
        amount: nextAmount,
        date:
          (order?.orderDate instanceof Date && !Number.isNaN(order.orderDate.getTime())
            ? order.orderDate.toISOString().slice(0, 10)
            : String(order?.orderDate || txs[0]?.date || ledger[key]?.date || "").slice(0, 10)),
        syncState: rec?.syncState || ledger[key]?.syncState || "synced",
        tier: rec?.tier || ledger[key]?.tier || "Direct Match",
        hasRefund: Boolean(isRefundTier || ledger[key]?.hasRefund),
        syncedAt: now,
      };
      changed = true;
    }

    const pruned = pruneReconciledLedger(ledger);
    if (changed) {
      await api.storage.local.set({ [RECONCILED_ORDERS_STORAGE_KEY]: pruned });
    }
    return pruned;
  });
}

export function removeReconciledTransactions(browserAPI, revertedTxIds = []) {
  return enqueueLedgerWrite(async () => {
    const api = browserAPI || globalThis.browser || globalThis.chrome;
    const idSet = new Set((revertedTxIds || []).map(id => String(id || "")).filter(Boolean));
    if (!api?.storage?.local?.set || idSet.size === 0) return {};

    const ledger = await readReconciledOrdersLedger(api);
    let changed = false;

    for (const [key, entry] of Object.entries(ledger)) {
      const txIds = Array.isArray(entry?.transactionIds) ? entry.transactionIds.map(String) : [];
      const remaining = txIds.filter(id => !idSet.has(id));
      if (remaining.length !== txIds.length) {
        changed = true;
        if (remaining.length === 0) {
          delete ledger[key];
        } else {
          const ratio = txIds.length > 0 ? remaining.length / txIds.length : 1;
          ledger[key] = {
            ...entry,
            transactionIds: remaining,
            primaryTransactionId: remaining[0],
            amount: Math.round(Number(entry.amount || 0) * ratio * 100) / 100,
          };
        }
      } else if (entry?.primaryTransactionId && idSet.has(String(entry.primaryTransactionId))) {
        delete ledger[key];
        changed = true;
      }
    }

    if (changed) {
      await api.storage.local.set({ [RECONCILED_ORDERS_STORAGE_KEY]: ledger });
    }
    return ledger;
  });
}

export async function syncReconciledLedgerFromMonarchTransactions(rawTransactions = [], browserAPI = null) {
  const api = browserAPI || globalThis.browser || globalThis.chrome;
  const ledger = await readReconciledOrdersLedger(api);
  if (!Array.isArray(rawTransactions) || rawTransactions.length === 0) return ledger;

  const untaggedIds = new Set();
  const syncedRows = [];
  for (const t of rawTransactions) {
    if (!t || t.pending || !t.id) continue;
    const tagNames = (t.tags || []).map(tag => tag?.name).filter(Boolean);
    if (tagNames.includes("Retail Sync")) {
      syncedRows.push(t);
    } else if (!tagNames.includes("Retail Ignored")) {
      untaggedIds.add(String(t.id));
    }
  }

  let changed = false;

  // Prune ledger entries whose linked Monarch transactions all lost their "Retail Sync" tag
  for (const [key, entry] of Object.entries(ledger)) {
    const txIds = Array.isArray(entry?.transactionIds) ? entry.transactionIds.map(String).filter(Boolean) : [];
    if (txIds.length > 0 && txIds.every(id => untaggedIds.has(id))) {
      delete ledger[key];
      changed = true;
    }
  }

  // Backfill orders from "Retail Sync"-tagged transactions' receipt notes/URLs
  // Track distinct debit transaction amounts per order key so split shipments sum accurately.
  const now = Date.now();
  const debitSumsByKey = new Map();
  for (const t of syncedRows) {
    if (Number(t.amount || 0) > 0) continue;
    const merchantLabel = t.merchant?.name || t.plaidName || "Retail";
    const refs = extractOrderRefsFromNote(t.notes, merchantLabel);
    const absAmt = Math.abs(Number(t.amount || 0));
    const txIdStr = String(t.id);
    for (const ref of refs) {
      const key = makeReconciledLedgerKey(ref.sourcePlatform, ref.orderId);
      if (!key) continue;
      if (!debitSumsByKey.has(key)) debitSumsByKey.set(key, new Map());
      debitSumsByKey.get(key).set(txIdStr, absAmt);
    }
  }

  for (const t of syncedRows) {
    const merchantLabel = t.merchant?.name || t.plaidName || "Retail";
    const refs = extractOrderRefsFromNote(t.notes, merchantLabel);
    if (refs.length === 0) continue;
    const isCredit = Number(t.amount || 0) > 0;
    const absAmt = Math.abs(Number(t.amount || 0));

    for (const ref of refs) {
      const key = makeReconciledLedgerKey(ref.sourcePlatform, ref.orderId);
      if (!key) continue;
      const prev = ledger[key];
      const prevIds = Array.isArray(prev?.transactionIds) ? prev.transactionIds.map(String) : [];
      const txIdStr = String(t.id);
      const nextIds = prevIds.includes(txIdStr) ? prevIds : [...prevIds, txIdStr];
      const nextSyncState = Boolean(t.hasSplitTransactions || t.isSplitTransaction)
        ? "split"
        : (prev?.syncState || "synced");
      const summedDebits = debitSumsByKey.has(key)
        ? Array.from(debitSumsByKey.get(key).values()).reduce((s, a) => s + a, 0)
        : absAmt;
      const nextAmount = isCredit
        ? Number(prev?.amount || 0)
        : Math.round(Math.max(Number(prev?.amount || 0), summedDebits) * 100) / 100;

      if (
        !prev ||
        nextIds.length !== prevIds.length ||
        prev.syncState !== nextSyncState ||
        (!isCredit && nextAmount > Number(prev.amount || 0)) ||
        (isCredit && !prev.hasRefund)
      ) {
        ledger[key] = {
          orderId: ref.orderId,
          sourcePlatform: ref.sourcePlatform,
          merchantName: prev?.merchantName || merchantLabel,
          primaryTransactionId: prev?.primaryTransactionId || txIdStr,
          transactionIds: nextIds,
          amount: nextAmount,
          date: prev?.date || String(t.date || "").slice(0, 10),
          syncState: nextSyncState,
          tier: prev?.tier || "Retail Sync",
          hasRefund: Boolean(prev?.hasRefund || isCredit),
          syncedAt: prev?.syncedAt || now,
        };
        changed = true;
      }
    }
  }

  const pruned = pruneReconciledLedger(ledger);
  if (changed && api?.storage?.local?.set) {
    try {
      await api.storage.local.set({ [RECONCILED_ORDERS_STORAGE_KEY]: pruned });
    } catch (_) {
      // Non-fatal quota / test fallback
    }
  }
  return pruned;
}

export function isReceiptAlreadyReconciled(receipt, ledger) {
  if (!receipt || !ledger || typeof ledger !== "object") return false;
  const entry = lookupReconciledOrder(ledger, {
    sourcePlatform: receipt.sourcePlatform,
    orderId: receipt.orderId,
  });
  if (!entry) return false;
  if (receipt.isRefund && !entry.hasRefund && !String(entry.tier || "").toLowerCase().includes("refund")) {
    return false;
  }
  if (receipt.isRefundOnly) {
    return Boolean(entry.hasRefund || String(entry.tier || "").toLowerCase().includes("refund"));
  }
  const expected =
    receipt.netChargedAmount !== null && receipt.netChargedAmount > 0
      ? Number(receipt.netChargedAmount)
      : Number(receipt.totalAmount || 0);
  const recorded = Number(entry.amount || 0);
  // Only re-open for remaining balance if the receipt explicitly has multiple shipments
  // or the shortfall is larger than typical RedCard 5% / weighted grocery variance.
  const hasMultiShipments = Array.isArray(receipt.shipments) && receipt.shipments.length > 1;
  const allowedVariance = Math.max(0.5, expected * 0.08);
  if (expected > 0 && recorded > 0 && (hasMultiShipments ? recorded + 0.5 < expected : recorded + allowedVariance < expected)) {
    return false;
  }
  return true;
}

export function computeOfficialRetailOrdersMaxPages(daysBack = 60) {
  const days = Math.max(1, Number(daysBack) || 60);
  if (days > 1825) return 60; // up to 3,000 Retail Sync orders on 10Y lookbacks
  if (days > 365) return 40;  // up to 2,000 Retail Sync orders on 3Y / 5Y lookbacks
  if (days > 90) return 16;   // up to 800 Retail Sync orders on 1Y lookback
  return 6;                   // up to 300 Retail Sync orders on 30–90d lookbacks
}

/**
 * Determine whether an official Monarch RetailOrder is still unmatched and eligible
 * for Milkweed reconciliation.
 */
export function isOfficialRetailOrderUnmatched(orderNode, reconciledLedger = null) {
  if (!orderNode || typeof orderNode !== "object") return false;

  const txs = Array.isArray(orderNode.retailTransactions) ? orderNode.retailTransactions : [];
  const nonGiftTxs = txs.filter(
    rt => !/^(gift_card|giftcard)$/i.test(String(rt?.transactionType || ""))
  );
  const unlinkedRefundTxs = nonGiftTxs.filter(
    rt =>
      /^(refund|credit)$/i.test(String(rt?.transactionType || "")) &&
      (!rt?.transaction?.id || rt.transactionUpdateSkipped)
  );

  // Skip orders paid 100% by gift card that produced zero bank charges/refunds
  const grandTotal = Number(orderNode.grandTotal ?? orderNode.totalForProducts ?? 0) || 0;
  const giftCardAmt = Math.abs(Number(orderNode.giftCardAmount ?? 0) || 0);
  if (grandTotal > 0 && giftCardAmt >= grandTotal - 0.005 && nonGiftTxs.length === 0) {
    return false;
  }

  const orderId = String(orderNode.vendorOrderId || orderNode.id || "").trim().replace(/^#/, "");
  if (reconciledLedger && orderId) {
    const reconciled = lookupReconciledOrder(reconciledLedger, {
      vendor: orderNode.vendor,
      orderId,
    });
    if (reconciled) {
      const hasPendingRefund =
        (unlinkedRefundTxs.length > 0 ||
          (Array.isArray(orderNode.retailLineItems) && orderNode.retailLineItems.some(li => li?.refunded))) &&
        !reconciled.hasRefund;
      if (!hasPendingRefund) return false;
    }
  }

  const status = String(orderNode.displayStatus || "").trim().toLowerCase();
  if (status.includes("unmatched")) return true;
  if (txs.length === 0) return true;
  if (nonGiftTxs.length === 0) return false;

  // Treat as matched only when every non-gift-card retailTransaction (purchases AND refunds) has a linked, non-skipped Monarch tx.
  const allLinked = nonGiftTxs.every(rt => rt?.transaction?.id && !rt.transactionUpdateSkipped);
  return !allLinked;
}

/**
 * Convert a Monarch `RetailOrder` GraphQL node into a Milkweed `NormalizedReceipt`.
 */
export function normalizeOfficialRetailOrder(orderNode) {
  if (!orderNode || typeof orderNode !== "object") return null;
  const orderId = String(orderNode.vendorOrderId || orderNode.id || "").trim().replace(/^#/, "");
  if (!orderId) return null;

  const { sourcePlatform, merchantName } = mapOfficialVendorToPlatform(orderNode.vendor);
  const orderDate = parseValidDate(orderNode.date);
  const grandTotal = Number(orderNode.grandTotal ?? orderNode.totalForProducts ?? 0) || 0;
  const giftCardApplied = Math.abs(Number(orderNode.giftCardAmount ?? 0) || 0);
  const tipAmount = Math.abs(Number(orderNode.tip ?? 0) || 0);
  const tax = Number(orderNode.tax ?? 0) || 0;
  const shipping = (Number(orderNode.shipping ?? 0) || 0) + (Number(orderNode.deliveryFee ?? 0) || 0);

  const rawItems = Array.isArray(orderNode.retailLineItems) ? orderNode.retailLineItems : [];
  const items = [];
  let refundedTotal = 0;

  for (const li of rawItems) {
    if (!li) continue;
    const title = String(li.title || "Item").trim();
    const rawQty = Number(li.quantity ?? 1);
    if (Number.isFinite(rawQty) && rawQty <= 0) continue;
    const quantity = Number.isFinite(rawQty) && rawQty > 0 ? rawQty : 1;

    const hasTotal = li.total !== null && li.total !== undefined && Number.isFinite(Number(li.total));
    const hasPrice = li.price !== null && li.price !== undefined && Number.isFinite(Number(li.price));
    const lineTotal = hasTotal
      ? Number(li.total)
      : hasPrice
        ? Number(li.price) * quantity
        : 0;

    if (li.refunded) {
      refundedTotal += Math.abs(lineTotal);
    }

    // Skip negative coupon / promotional adjustment lines instead of flipping them positive via Math.abs
    if (lineTotal < -0.0001 || (!hasTotal && hasPrice && Number(li.price) < -0.0001)) {
      continue;
    }

    const unitPrice = hasTotal
      ? lineTotal / quantity
      : hasPrice
        ? Number(li.price)
        : 0;

    items.push(
      new NormalizedItem({
        title,
        price: Math.round(Math.max(0, unitPrice) * 100) / 100,
        quantity,
        inferredCategory: li.category?.name || null,
      })
    );
  }

  // Extract individual debit shipment/charge amounts and detect unlinked refunds on matched purchases
  const retailTxs = Array.isArray(orderNode.retailTransactions) ? orderNode.retailTransactions : [];
  const debitTxs = [];
  const unlinkedRefundTxs = [];
  for (const rt of retailTxs) {
    const txType = String(rt?.transactionType || "").toUpperCase();
    if (txType === "GIFT_CARD" || txType === "GIFTCARD") continue;
    const amt = Math.abs(Number(rt?.total ?? 0));
    if (txType === "REFUND" || txType === "CREDIT") {
      if ((!rt?.transaction?.id || rt.transactionUpdateSkipped) && amt > 0.005) {
        unlinkedRefundTxs.push({ amount: amt, date: parseValidDate(rt.date) || orderDate });
      }
    } else if (amt > 0.005) {
      debitTxs.push({
        amount: amt,
        date: parseValidDate(rt.date) || orderDate,
        linked: Boolean(rt?.transaction?.id && !rt.transactionUpdateSkipped),
      });
    }
  }

  // Prefer exact post-tax unlinkedRefundTxs over pre-tax line-item refund sums
  if (unlinkedRefundTxs.length > 0) {
    refundedTotal = Math.round(unlinkedRefundTxs.reduce((s, r) => s + r.amount, 0) * 100) / 100;
  }

  const unlinkedDebits = debitTxs.filter(d => !d.linked);
  const allDebitsLinked = debitTxs.length > 0 && unlinkedDebits.length === 0;
  const isRefundOnly = allDebitsLinked && refundedTotal > 0;
  const shipments = unlinkedDebits.map(({ amount, date }) => ({ amount, date }));
  const singleUnlinkedDebit =
    unlinkedDebits.length === 1 && unlinkedDebits[0].amount > 0
      ? Math.round(unlinkedDebits[0].amount * 100) / 100
      : null;

  return new NormalizedReceipt({
    orderId,
    sourcePlatform,
    merchantName,
    orderDate,
    totalAmount: Math.abs(grandTotal),
    subtotal: Number(orderNode.totalForProducts ?? orderNode.totalBeforeTax ?? 0) || null,
    tax: tax || null,
    shipping: shipping || null,
    tip: tipAmount || null,
    tipIncludedInTotal: tipAmount > 0,
    giftCardAmount: giftCardApplied || null,
    netChargedAmount: singleUnlinkedDebit,
    refundAmount: refundedTotal || null,
    refunds: unlinkedRefundTxs,
    items,
    shipments: shipments.length > 1 ? shipments : [],
    orderUrl: typeof orderNode.orderUrl === "string" ? orderNode.orderUrl : (typeof orderNode.url === "string" ? orderNode.url : ""),
    rawRef: `monarch-retail-sync:${orderNode.id || orderId}`,
    status: isRefundOnly ? "REFUND" : "COMPLETE",
  });
}

/**
 * Deduplicate and merge receipts from Milkweed's direct connectors and Monarch's
 * official Retail Sync extension. Direct connector receipts take precedence, while
 * enriching missing items/refunds/tips from matching official receipts.
 */
export function mergeAndDeduplicateReceipts(directReceipts = [], officialReceipts = []) {
  const byKey = new Map();
  const directShopOrderIds = new Set();
  const merged = [];

  const makeKey = (r) => {
    const plat = String(r?.sourcePlatform || "").trim().toLowerCase();
    const oid = normalizeOrderIdKey(r?.orderId);
    if (plat === "shop_app") {
      const merch = String(r?.merchantName || "").trim().toLowerCase();
      return `${plat}::${merch}::${oid}`;
    }
    return `${plat}::${oid}`;
  };

  const enrichDirectFromOfficial = (target, official) => {
    if (!target || !official) return;
    if ((!target.items || target.items.length === 0) && Array.isArray(official.items) && official.items.length > 0) {
      target.lineItems = official.items;
      target.items = official.items;
    }
    if ((target.refundAmount === null || target.refundAmount <= 0) && official.refundAmount > 0) {
      target.refundAmount = official.refundAmount;
    }
    if ((!Array.isArray(target.refunds) || target.refunds.length === 0) && Array.isArray(official.refunds) && official.refunds.length > 0) {
      target.refunds = official.refunds;
    }
    if ((target.tip === null || target.tip <= 0) && official.tip > 0) {
      target.tip = official.tip;
      target.tipIncludedInTotal = Boolean(official.tipIncludedInTotal);
    }
    if ((target.giftCardAmount === null || target.giftCardAmount <= 0) && official.giftCardAmount > 0) {
      target.giftCardAmount = official.giftCardAmount;
      if (target.totalAmount !== null && target.totalAmount > 0) {
        const computedNet = Math.max(0, Math.round((Number(target.totalAmount) - Number(official.giftCardAmount)) * 100) / 100);
        if (target.netChargedAmount === null || Math.abs(Number(target.netChargedAmount) - Number(target.totalAmount)) < 0.01) {
          target.netChargedAmount = computedNet;
        }
      }
    }
    if ((!Array.isArray(target.shipments) || target.shipments.length === 0) && Array.isArray(official.shipments) && official.shipments.length > 0) {
      target.shipments = official.shipments;
    }
    if (target.subtotal === null && official.subtotal !== null) target.subtotal = official.subtotal;
    if (target.tax === null && official.tax !== null) target.tax = official.tax;
    if (target.shipping === null && official.shipping !== null) target.shipping = official.shipping;
  };

  for (const r of directReceipts || []) {
    if (!r) continue;
    const plat = String(r?.sourcePlatform || "").trim().toLowerCase();
    const oid = normalizeOrderIdKey(r?.orderId);
    if (plat === "shop_app" && oid) {
      directShopOrderIds.add(oid);
    }
    const k = makeKey(r);
    if (!byKey.has(k)) {
      byKey.set(k, r);
      merged.push(r);
    }
  }

  for (const r of officialReceipts || []) {
    if (!r) continue;
    const plat = String(r?.sourcePlatform || "").trim().toLowerCase();
    const oid = normalizeOrderIdKey(r?.orderId);
    const merch = String(r?.merchantName || "").trim().toLowerCase();
    if (plat === "shop_app" && oid && (!merch || GENERIC_SHOP_MERCHANTS.has(merch)) && directShopOrderIds.has(oid)) {
      continue;
    }
    const k = makeKey(r);
    if (byKey.has(k)) {
      enrichDirectFromOfficial(byKey.get(k), r);
    } else {
      byKey.set(k, r);
      merged.push(r);
    }
  }

  return merged;
}

function decodePasteEntities(str) {
  return String(str || "").replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (m, ent) => {
    const low = ent.toLowerCase();
    if (low === "amp") return "&";
    if (low === "lt") return "<";
    if (low === "gt") return ">";
    if (low === "quot") return '"';
    if (low === "apos") return "'";
    if (low === "nbsp") return " ";
    if (low.startsWith("#x")) {
      const cp = parseInt(low.slice(2), 16);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    if (low.startsWith("#")) {
      const cp = parseInt(low.slice(1), 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    return m;
  });
}

function splitCsvRow(line) {
  const out = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      out.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

const KNOWN_PASTE_VENDOR_RE =
  /^(?:amazon(?:\s+fresh)?|whole\s+foods(?:\s+market)?|target(?:\s*(?:&|and)\s*target\s*circle|\s+circle)?|walmart|costco(?:\s+wholesale)?|shop(?:\s+pay|\s+app)?|shopify)$/i;

/**
 * Parse pasted TSV/CSV rows, JSON, or HTML table exported from `/transactions/retail-sync`
 * or `chrome-extension://imfcckkmcklambpijbggegggkgla/options.html?tab=orders`
 * into `NormalizedReceipt[]`.
 */
export function parseOfficialRetailSyncPaste(input) {
  const raw = String(input || "").trim();
  if (!raw) return [];

  // 1. If JSON array or GraphQL response was pasted directly
  if (raw.startsWith("{") || raw.startsWith("[")) {
    try {
      const parsed = JSON.parse(raw);
      const nodes = Array.isArray(parsed)
        ? parsed
        : parsed?.data?.retailOrdersConnection?.edges?.map(e => e?.node) ||
          parsed?.edges?.map(e => e?.node) ||
          parsed?.retailOrders ||
          [];
      return nodes
        .filter(Boolean)
        .filter(n => isOfficialRetailOrderUnmatched(n))
        .map(n => normalizeOfficialRetailOrder(n))
        .filter(Boolean);
    } catch (_) {
      // Fall through to tabular parser
    }
  }

  // 2. Strip HTML tags into row lines if HTML table markup was pasted
  let text = raw;
  if (/<tr[\s>]/i.test(raw)) {
    const rows = [];
    const trMatches = raw.match(/<tr[\s\S]*?<\/tr>/gi) || [];
    for (const tr of trMatches) {
      const cells = [];
      const tdMatches = tr.match(/<t[dh][\s\S]*?<\/t[dh]>/gi) || [];
      for (const td of tdMatches) {
        cells.push(decodePasteEntities(td.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()));
      }
      if (cells.length > 0) rows.push(cells.join("\t"));
    }
    text = rows.join("\n");
  }

  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const receipts = [];
  const syntheticCounts = new Map();

  for (const line of lines) {
    if (/^(vendor|merchant|store)\b/i.test(line) && /\b(order|date|total|amount|status)\b/i.test(line)) {
      continue;
    }

    const cols = line.includes("\t")
      ? line.split("\t").map(c => c.trim())
      : splitCsvRow(line);

    if (cols.length < 3) continue;
    if (cols.some(c => /^matched$/i.test(c))) continue;

    let vendor = "Amazon";
    let vendorLocked = false;
    let orderId = "";
    let dateStr = "";
    let amount = 0;
    let itemTitle = "";

    for (const col of cols) {
      if (!col) continue;
      if (!vendorLocked && KNOWN_PASTE_VENDOR_RE.test(col)) {
        vendor = col;
        vendorLocked = true;
      } else if (amount <= 0 && /^-?\$?-?\d[\d,]*\.\d{2}$/.test(col)) {
        const parsedAmt = Math.abs(parseFloat(col.replace(/[$,]/g, "")));
        if (parsedAmt > 0) amount = parsedAmt;
      } else if (
        !dateStr &&
        (/^\d{4}-\d{2}-\d{2}$/.test(col) ||
          /^[A-Z][a-z]{2,8}\s+\d{1,2},?\s+\d{4}$/.test(col) ||
          /^\d{1,2}\/\d{1,2}\/\d{2,4}$/.test(col))
      ) {
        dateStr = col;
      } else if (
        !orderId &&
        (/^\d{3}-\d{7}-\d{7}$/.test(col) ||
          /^#[A-Z0-9-]{4,}$/i.test(col) ||
          /^[A-Z0-9]{2,}-\d{4,}[A-Z0-9-]*$/i.test(col) ||
          /^\d{7,}$/.test(col))
      ) {
        orderId = col.replace(/^#/, "");
      } else if (!/^(unmatched|matched|pending|credits applied|skipped)$/i.test(col) && col.length > 3 && !itemTitle) {
        itemTitle = col;
      }
    }

    if (amount <= 0) continue;
    const parsedDate = parseValidDate(dateStr);
    if (!parsedDate) continue;
    const { sourcePlatform, merchantName } = mapOfficialVendorToPlatform(vendor);
    const isoDate = parsedDate.toISOString().slice(0, 10);

    let finalOrderId = orderId;
    if (!finalOrderId) {
      const baseId = `imported-${sourcePlatform}-${isoDate}-${Math.round(amount * 100)}`;
      const seenCount = (syntheticCounts.get(baseId) || 0) + 1;
      syntheticCounts.set(baseId, seenCount);
      finalOrderId = seenCount === 1 ? baseId : `${baseId}-${seenCount}`;
    }

    receipts.push(
      new NormalizedReceipt({
        orderId: finalOrderId,
        sourcePlatform,
        merchantName,
        orderDate: parsedDate,
        totalAmount: amount,
        items: itemTitle
          ? [new NormalizedItem({ title: itemTitle, price: amount, quantity: 1 })]
          : [],
        rawRef: `monarch-retail-sync-paste:${finalOrderId}`,
      })
    );
  }

  return receipts;
}
