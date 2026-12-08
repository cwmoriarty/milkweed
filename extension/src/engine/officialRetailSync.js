/**
 * Ingestion & normalization for unmatched orders from Monarch's official Retail Sync
 * extension (`retailOrdersConnection` on `api.monarch.com/graphql`) plus a manual
 * copy/paste table or HTML import fallback.
 */

import { NormalizedReceipt, NormalizedItem, parseValidDate } from "./models.js";

const VENDOR_PLATFORM_MAP = {
  amazon: { sourcePlatform: "amazon", merchantName: "Amazon" },
  amazon_fresh: { sourcePlatform: "amazon", merchantName: "Amazon Fresh" },
  whole_foods: { sourcePlatform: "amazon", merchantName: "Whole Foods" },
  target: { sourcePlatform: "target", merchantName: "Target" },
  target_circle: { sourcePlatform: "target", merchantName: "Target" },
  walmart: { sourcePlatform: "walmart", merchantName: "Walmart" },
  costco: { sourcePlatform: "costco", merchantName: "Costco" },
  shop: { sourcePlatform: "shop_app", merchantName: "Shop Pay" },
  shopify: { sourcePlatform: "shop_app", merchantName: "Shop Pay" },
  shop_app: { sourcePlatform: "shop_app", merchantName: "Shop Pay" },
};

export function mapOfficialVendorToPlatform(vendor) {
  const key = String(vendor || "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (VENDOR_PLATFORM_MAP[key]) return VENDOR_PLATFORM_MAP[key];
  if (key.includes("amazon")) return VENDOR_PLATFORM_MAP.amazon;
  if (key.includes("target")) return VENDOR_PLATFORM_MAP.target;
  if (key.includes("walmart")) return VENDOR_PLATFORM_MAP.walmart;
  if (key.includes("costco")) return VENDOR_PLATFORM_MAP.costco;
  if (key.includes("shop")) return VENDOR_PLATFORM_MAP.shop_app;
  const cleanName = String(vendor || "Retail").trim() || "Retail";
  return { sourcePlatform: key || "monarch_retail_sync", merchantName: cleanName };
}

/**
 * Determine whether an official Monarch RetailOrder is still unmatched and eligible
 * for Milkweed reconciliation.
 */
export function isOfficialRetailOrderUnmatched(orderNode) {
  if (!orderNode || typeof orderNode !== "object") return false;
  const status = String(orderNode.displayStatus || "").trim().toLowerCase();
  if (status.includes("unmatched")) return true;

  const txs = Array.isArray(orderNode.retailTransactions) ? orderNode.retailTransactions : [];
  if (txs.length === 0) return true;

  // If every retailTransaction either lacks a linked Monarch transaction or was skipped, treat as unmatched.
  const hasActiveLinkedTx = txs.some(rt => rt?.transaction?.id && !rt.transactionUpdateSkipped);
  return !hasActiveLinkedTx;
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
    const quantity = Math.max(1, Number(li.quantity || 1));
    const unitPrice = Number(li.price ?? (li.total != null ? Number(li.total) / quantity : 0)) || 0;
    const lineTotal = Number(li.total ?? unitPrice * quantity) || 0;
    if (li.refunded) {
      refundedTotal += Math.abs(lineTotal);
    }
    const item = new NormalizedItem({
      title,
      price: Math.abs(unitPrice),
      quantity,
      inferredCategory: li.category?.name || null,
    });
    items.push(item);
  }

  // Extract any individual shipment/charge amounts from retailTransactions if multiple exist
  const retailTxs = Array.isArray(orderNode.retailTransactions) ? orderNode.retailTransactions : [];
  const shipments = retailTxs
    .filter(rt => Math.abs(Number(rt?.total ?? 0)) > 0.005)
    .map(rt => ({
      amount: Math.abs(Number(rt.total)),
      date: parseValidDate(rt.date) || orderDate,
    }));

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
    giftCardAmount: giftCardApplied || null,
    refundAmount: refundedTotal || null,
    items,
    shipments: shipments.length > 1 ? shipments : [],
    orderUrl: typeof orderNode.orderUrl === "string" ? orderNode.orderUrl : (typeof orderNode.url === "string" ? orderNode.url : ""),
    rawRef: `monarch-retail-sync:${orderNode.id || orderId}`,
  });
}

/**
 * Deduplicate and merge receipts from Milkweed's direct connectors and Monarch's
 * official Retail Sync extension. Direct connector receipts take precedence.
 */
export function mergeAndDeduplicateReceipts(directReceipts = [], officialReceipts = []) {
  const seen = new Set();
  const merged = [];

  const makeKey = (r) => {
    const plat = String(r?.sourcePlatform || "").trim().toLowerCase();
    const oid = String(r?.orderId || "").trim().toLowerCase().replace(/^#/, "");
    return `${plat}::${oid}`;
  };

  for (const r of directReceipts || []) {
    if (!r) continue;
    const k = makeKey(r);
    if (!seen.has(k)) {
      seen.add(k);
      merged.push(r);
    }
  }

  for (const r of officialReceipts || []) {
    if (!r) continue;
    const k = makeKey(r);
    if (!seen.has(k)) {
      seen.add(k);
      merged.push(r);
    }
  }

  return merged;
}

/**
 * Parse pasted TSV/CSV rows or HTML table exported from
 * `chrome-extension://imfcckkmcklambpijbgcebggegggkgla/options.html?tab=orders`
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
    } catch (_) {}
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
        cells.push(td.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
      }
      if (cells.length > 0) rows.push(cells.join("\t"));
    }
    text = rows.join("\n");
  }

  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const receipts = [];

  for (const line of lines) {
    // Skip header lines
    if (/^(vendor|merchant|store)\b/i.test(line) && /\b(order|date|total|amount|status)\b/i.test(line)) {
      continue;
    }

    const cols = line.includes("\t")
      ? line.split("\t").map(c => c.trim())
      : line.split(",").map(c => c.replace(/^"|"$/g, "").trim());

    if (cols.length < 3) continue;

    // Heuristically locate vendor, orderId, date, amount, and optional item title
    let vendor = "Amazon";
    let orderId = "";
    let dateStr = "";
    let amount = 0;
    let itemTitle = "";

    for (const col of cols) {
      if (!col) continue;
      if (/^(amazon|target|walmart|costco|shop|shopify|whole foods)/i.test(col) && col.length < 30) {
        vendor = col;
      } else if (/^\$?-?\d[\d,]*\.\d{2}$/.test(col)) {
        const parsedAmt = Math.abs(parseFloat(col.replace(/[$,]/g, "")));
        if (parsedAmt > 0) amount = parsedAmt;
      } else if (/^\d{4}-\d{2}-\d{2}$/.test(col) || /^[A-Z][a-z]{2,8}\s+\d{1,2},?\s+\d{4}$/.test(col) || /^\d{1,2}\/\d{1,2}\/\d{2,4}$/.test(col)) {
        dateStr = col;
      } else if (/^#?[A-Z0-9]{2,}-\d{4,}/i.test(col) || /^\d{3}-\d{7}-\d{7}$/.test(col) || /^#?\d{7,}$/.test(col)) {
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
    const finalOrderId = orderId || `imported-${sourcePlatform}-${isoDate}-${Math.round(amount * 100)}`;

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
