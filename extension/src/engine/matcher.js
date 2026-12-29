/**
 * Multi-Tiered Retail-to-Monarch Reconciliation Matcher.
 * Supports:
 *   - Tier 1: Direct 1:1 matching (invoice total, gift-card net charge, or order+tip total)
 *   - Tier 2: Multi-package split shipments (deterministic payment-feed swipes + subset-sum solver)
 *   - Tier 3: Standalone delivery tip matching (Walmart+, Target Shipt, Amazon Fresh/Whole Foods)
 *   - Tier 4: Refund & return credit matching
 */

import { MatchTier, MatchResult, TransactionUpdate } from "./models.js";
import { CATEGORY_ALIAS_MAP } from "../clients/monarchUtils.js";
import { mapItemToCategory } from "./categoryMapper.js";

const PLATFORM_KEYWORDS = {
  amazon: ["amazon", "amzn", "amz*", "prime video", "prime member", "kindle", "audible", "whole foods", "amazon fresh", "aws"],
  target: ["target", "tgt", "shipt"],
  walmart: ["walmart", "wal-mart", "wm supercenter"],
  costco: ["costco"],
  shop_app: ["shop pay", "shopify", "shop.com", "shop.app", "sp *"],
};

function matchesKeywordToken(text, kw) {
  if (!kw) return false;
  if (kw === "sp *") return /(?:^|[\s\-_/])sp\s*\*/i.test(text);
  if (kw.length <= 4) {
    const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:[^a-z0-9]|$)`, "i").test(text);
  }
  return text.includes(kw);
}

export function formatReceiptNote(order, items = [], shipmentNum = null, totalShipments = null, extraHeader = null) {
  const parts = [];
  if (extraHeader) {
    parts.push(extraHeader);
  } else if (shipmentNum !== null && totalShipments !== null) {
    parts.push(`Shipment ${shipmentNum} of ${totalShipments}:`);
  }

  const effectiveItems = items.length > 0 ? items : (order.lineItems || order.items || []);
  if (effectiveItems.length > 0) {
    for (const item of effectiveItems) {
      const priceVal = item.unitPrice !== null ? item.unitPrice : item.price;
      const priceStr = priceVal !== null ? ` - $${Number(priceVal).toFixed(2)}` : "";
      const title = item.name || item.title || "Item";
      parts.push(`${item.quantity} x ${title}${priceStr}`);
    }
  } else {
    const totalStr = order.totalAmount !== null ? ` - $${order.totalAmount.toFixed(2)}` : "";
    const merchant = order.merchantName || "Retail";
    parts.push(`1 x ${merchant} Order Item(s)${totalStr}`);
  }

  if (order.giftCardAmount !== null && order.giftCardAmount > 0) {
    parts.push(`(Gift card / rewards applied: -$${order.giftCardAmount.toFixed(2)})`);
  }

  const orderIdStr = String(order.orderId || "").trim().replace(/^#/, "");
  const urlHasOrderId = Boolean(order.orderUrl && orderIdStr && order.orderUrl.includes(orderIdStr));
  if (order.orderUrl) {
    parts.push("");
    if (orderIdStr && !urlHasOrderId) {
      parts.push(`Order #${orderIdStr}`);
    }
    parts.push(order.orderUrl);
  } else if (orderIdStr) {
    parts.push("");
    parts.push(`Order #${orderIdStr}`);
  }
  return parts.join("\n");
}

const MERCHANT_STOPWORDS = new Set([
  "the", "our", "new", "and", "for", "all", "pro", "inc", "llc",
  "shop", "store", "usa", "online", "order", "retail", "whole", "market",
  "home", "best", "plus", "good", "super", "fresh", "direct",
]);

const GENERIC_SHOP_NAMES = new Set(["shop pay", "shopify", "shop", "shop.com", "shop.app"]);

export function getOrderMatchKey(order) {
  const plat = String(order?.sourcePlatform || "").trim().toLowerCase();
  const merch = String(order?.merchantName || "").trim().toLowerCase();
  const oid = String(order?.orderId || "").trim().toLowerCase().replace(/^#/, "");
  return `${plat}::${merch}::${oid}`;
}

export function isOrderMatched(matchedOrderIds, order) {
  if (!matchedOrderIds || !order) return false;
  return matchedOrderIds.has(getOrderMatchKey(order)) || matchedOrderIds.has(order.orderId);
}

function toUtcDayMs(date) {
  if (!(date instanceof Date) || isNaN(date.getTime())) return NaN;
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

function calendarDayDiff(laterDate, earlierDate) {
  const a = toUtcDayMs(laterDate);
  const b = toUtcDayMs(earlierDate);
  if (isNaN(a) || isNaN(b)) return NaN;
  return Math.round((a - b) / (1000 * 60 * 60 * 24));
}

/**
 * Extract explicit 4-digit credit/debit card suffixes from a Monarch accountName only
 * (never from tx.description/plaidName, which routinely embeds 4-digit store numbers like T-1234).
 */
export function extractCardLast4FromAccount(accountName) {
  const text = String(accountName || "").trim();
  if (!text) return [];
  const found = new Set();
  const explicitRe = /(?:[•*·.xX-]{2,}|ending\s+in\s+|card\s*#?\s*|#\s*|\(\s*)(\d{4})\b/gi;
  let m;
  while ((m = explicitRe.exec(text)) !== null) {
    found.add(m[1]);
  }
  const trailing = text.match(/(?:\s|^)(\d{4})\s*\)?$/);
  if (trailing) {
    found.add(trailing[1]);
  }
  return Array.from(found);
}

/**
 * Verify that a bank transaction's merchant/description is compatible with the receipt's retailer.
 */
export function isMerchantCompatible(tx, order) {
  const txText = `${tx.merchant || ""} ${tx.description || ""}`.toLowerCase().trim();
  if (!txText || txText === "retail") return true;

  const platform = (order.sourcePlatform || "").toLowerCase();
  const merchantName = (order.merchantName || "").toLowerCase().trim();

  const brandKeywords = new Set();
  if (merchantName) {
    brandKeywords.add(merchantName);
    const words = merchantName.split(/[^a-z0-9]+/).filter(Boolean);
    const firstSignificant = words.find(w => w.length >= 4 && !MERCHANT_STOPWORDS.has(w));
    if (firstSignificant) brandKeywords.add(firstSignificant);
  }

  for (const kw of brandKeywords) {
    if (matchesKeywordToken(txText, kw)) return true;
  }

  // For Shopify/Shop Pay orders with a specific brand name, do not cross-match an
  // explicit different Shopify merchant descriptor like "SP * OTHERBRAND" or "SHOP PAY * OTHERBRAND".
  if (platform === "shop_app" && merchantName && !GENERIC_SHOP_NAMES.has(merchantName)) {
    const spMatch = txText.match(/\b(?:sp|shop\s*pay|shopify)\s*\*\s*([a-z0-9][a-z0-9\s.&'-]{2,})/i);
    if (spMatch) {
      const descriptorBrand = spMatch[1].trim();
      const matchesBrand = Array.from(brandKeywords).some(kw => matchesKeywordToken(descriptorBrand, kw));
      if (!matchesBrand) return false;
    }
  }

  // Preserve sub-brand separation: do not cross-match specialized sub-brands
  // (e.g. Whole Foods vs Amazon.com, AWS vs Kindle, Shipt vs Target) via broad platform keywords.
  const EXCLUSIVE_SUBBRANDS = ["whole foods", "audible", "kindle", "aws", "shipt", "prime video"];
  const orderSubbrand = EXCLUSIVE_SUBBRANDS.find((sb) => merchantName.includes(sb));
  const txSubbrand = EXCLUSIVE_SUBBRANDS.find((sb) => matchesKeywordToken(txText, sb));
  if (orderSubbrand && txSubbrand && orderSubbrand !== txSubbrand) return false;
  if (orderSubbrand && !matchesKeywordToken(txText, orderSubbrand)) {
    // Allow Whole Foods receipts to match "WFM" or "Amazon Fresh" descriptors, not plain "Amazon.com"
    if (orderSubbrand === "whole foods") {
      if (!matchesKeywordToken(txText, "wfm") && !matchesKeywordToken(txText, "wholefoods")) return false;
    } else if (orderSubbrand !== "prime video") {
      return false;
    }
  }

  const platformKeywords = platform && PLATFORM_KEYWORDS[platform] ? PLATFORM_KEYWORDS[platform] : [];
  if (brandKeywords.size === 0 && platformKeywords.length === 0) return true;
  for (const kw of platformKeywords) {
    if (matchesKeywordToken(txText, kw)) return true;
  }
  return false;
}

/**
 * Check card last-4 compatibility when the receipt specifies paymentMethod.last4
 * and the transaction's accountName explicitly contains a 4-digit card suffix.
 */
export function isCardCompatible(tx, order, overrideLast4 = null) {
  const orderLast4 = overrideLast4 || order.paymentMethod?.last4;
  if (!orderLast4) return true;

  const cardDigits = extractCardLast4FromAccount(tx.accountName);
  if (cardDigits.length === 0) return true;

  return cardDigits.includes(String(orderLast4));
}

export function inferItemCategory(item, learnedRules = {}, merchantName = "") {
  if (!item) return mapItemToCategory("", learnedRules, merchantName);
  const title = item.name || item.title || "";
  if (learnedRules && title && learnedRules[title.toLowerCase()]) {
    return learnedRules[title.toLowerCase()];
  }
  if (item.inferredCategory) {
    const mapped = mapItemToCategory(item.inferredCategory, learnedRules, merchantName);
    return mapped !== "Shopping" ? mapped : item.inferredCategory;
  }
  return mapItemToCategory(title, learnedRules, merchantName);
}

function pickPrimaryOrderItem(order) {
  const items = Array.isArray(order?.items) ? order.items : [];
  if (items.length === 0) return null;
  let best = items[0];
  let bestPrice = Number(best?.totalPrice ?? best?.unitPrice ?? best?.price ?? -1);
  for (const it of items.slice(1)) {
    const p = Number(it?.totalPrice ?? it?.unitPrice ?? it?.price ?? -1);
    if (Number.isFinite(p) && p > bestPrice) {
      bestPrice = p;
      best = it;
    }
  }
  return best;
}

const MATCHER_CATEGORY_ALIASES = CATEGORY_ALIAS_MAP;

/**
 * Find the best matching active category object from Monarch's categories list by exact, alias, or word-boundary prefix match.
 * Prefers non-disabled expense categories over income/transfer categories when names collide.
 */
export function findMatchingCategory(availableCategories = [], preferredNameOrId = "", fallbackCategoryId = null) {
  if (!Array.isArray(availableCategories) || availableCategories.length === 0) {
    return null;
  }
  const active = availableCategories.filter(c => c && !c.isDisabled);
  const pool = active.length > 0 ? active : availableCategories;
  const expenseFirst = [
    ...pool.filter(c => !c?.group?.type || String(c.group.type).toLowerCase() === "expense"),
    ...pool.filter(c => c?.group?.type && String(c.group.type).toLowerCase() !== "expense"),
  ];
  const target = String(preferredNameOrId || "").trim().toLowerCase();
  if (target) {
    const byId = availableCategories.find(c => c?.id && String(c.id).toLowerCase() === target);
    if (byId && !byId.isDisabled) return byId;

    const byExact = expenseFirst.find(c => c?.name && c.name.toLowerCase() === target);
    if (byExact) return byExact;

    const aliases = MATCHER_CATEGORY_ALIASES[target] || [];
    for (const alias of aliases) {
      const byAlias = expenseFirst.find(c => c?.name && c.name.toLowerCase() === alias);
      if (byAlias) return byAlias;
    }

    const byPrefix = expenseFirst.find(c => {
      const name = (c?.name || "").toLowerCase();
      const minLen = Math.min(name.length, target.length);
      if (minLen < 4) return false;
      return (
        (name.startsWith(target) && (name.length === target.length || /[\s&/-]/.test(name[target.length]))) ||
        (target.startsWith(name) && (target.length === name.length || /[\s&/-]/.test(target[name.length])))
      );
    });
    if (byPrefix) return byPrefix;
  }

  if (fallbackCategoryId) {
    const byFallback = availableCategories.find(c => c?.id === fallbackCategoryId);
    if (byFallback) return byFallback;
  }

  return null;
}

/**
 * Build penny-balanced Monarch transaction splits for a multi-item order.
 * Uses Hamilton (largest-remainder) integer-cent allocation to prevent floating-point drift,
 * negative remainder splits, or tail-item skew.
 */
export function buildSplitsForOrder(
  order,
  tx,
  availableCategories = [],
  fallbackCategoryId = null,
  learnedRules = {},
  itemCategoryOverrides = null
) {
  const items = order.items || [];
  if (items.length === 0) return [];

  const totalCents = Math.round(tx.absAmount * 100);
  if (!Number.isFinite(totalCents) || totalCents <= 0) return [];

  const sign = tx.isCredit ? 1 : -1;
  const resolvedFallbackId = fallbackCategoryId || tx.categoryId || null;
  const knownCategoryIds = new Set(
    (Array.isArray(availableCategories) ? availableCategories : [])
      .filter(c => c && !c.isDisabled)
      .map(c => c?.id)
      .filter(Boolean)
  );

  // Compute clamped item weights, skipping canceled/zero-quantity items (qty === 0)
  // and distinguishing explicitly zero-priced items from unpriced (null) items.
  const rawTotals = items.map(item => {
    const rawQty = item.quantity === null || item.quantity === undefined ? 1 : Number(item.quantity);
    if (Number.isFinite(rawQty) && rawQty <= 0) return 0;
    const qty = Number.isFinite(rawQty) && rawQty > 0 ? rawQty : 1;
    const p = item.unitPrice !== null && item.unitPrice !== undefined ? item.unitPrice : item.price;
    if (p === null || p === undefined || !Number.isFinite(Number(p))) return null;
    return Math.max(0, Number(p) * qty);
  });

  const pricedSum = rawTotals.reduce((acc, v) => acc + (v !== null ? v : 0), 0);
  const unpricedCount = rawTotals.filter(v => v === null).length;

  let weights;
  if (pricedSum > 0 && unpricedCount > 0) {
    const pricedCount = items.length - unpricedCount;
    const residual = Math.max(0, tx.absAmount - pricedSum);
    const perUnpriced = residual > 0.005 ? residual / unpricedCount : (pricedCount > 0 ? pricedSum / pricedCount : 1);
    weights = rawTotals.map(v => (v !== null ? v : perUnpriced));
  } else if (pricedSum > 0) {
    weights = rawTotals.map(v => (v !== null ? v : 0));
  } else {
    weights = items.map((item) => {
      const rawQty = item.quantity === null || item.quantity === undefined ? 1 : Number(item.quantity);
      return Number.isFinite(rawQty) && rawQty <= 0 ? 0 : 1;
    });
  }

  const totalWeight = weights.reduce((acc, w) => acc + w, 0);
  if (totalWeight <= 0) return [];

  // Hamilton (largest-remainder) cent allocation: exact sum, max rounding error <= 1 cent per item
  const exactShares = weights.map((w, idx) => {
    if (w <= 0) return { idx, floor: 0, rem: 0, weight: 0 };
    const exact = (totalCents * w) / totalWeight;
    const floor = Math.floor(exact);
    return { idx, floor, rem: exact - floor, weight: w };
  });
  let remainderCents = totalCents - exactShares.reduce((s, x) => s + x.floor, 0);
  const allocatedByIdx = exactShares.map(x => x.floor);
  if (remainderCents > 0) {
    const ranked = exactShares
      .filter(x => x.weight > 0)
      .sort((a, b) => b.rem - a.rem || b.weight - a.weight || a.idx - b.idx);
    for (let i = 0; i < ranked.length && remainderCents > 0; i++) {
      allocatedByIdx[ranked[i].idx] += 1;
      remainderCents -= 1;
    }
  }

  const splits = [];
  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx];
    const itemCents = allocatedByIdx[idx];
    if (itemCents <= 0) continue;

    const title = item.name || item.title || "Item";
    const overrideCat =
      Array.isArray(itemCategoryOverrides) && itemCategoryOverrides[idx]
        ? itemCategoryOverrides[idx]
        : null;
    const catNameOrId = overrideCat || inferItemCategory(item, learnedRules, order.merchantName || "");
    const matchedCat = findMatchingCategory(availableCategories, catNameOrId, resolvedFallbackId);
    const safeOverride =
      overrideCat && (knownCategoryIds.size === 0 || knownCategoryIds.has(overrideCat))
        ? overrideCat
        : null;
    const catId = matchedCat ? matchedCat.id : (safeOverride || resolvedFallbackId);

    const splitObj = {
      merchantName: tx.merchant || order.merchantName || "Retail",
      amount: sign * (itemCents / 100),
      categoryId: catId,
      notes: `${item.quantity || 1}× ${title}`,
    };
    Object.defineProperty(splitObj, "_itemIndex", {
      value: idx,
      enumerable: false,
      configurable: true,
    });
    splits.push(splitObj);
  }

  return splits;
}

/**
 * Check if a transaction date falls within the valid settlement window of an order date.
 */
export function isWithinWindow(tx, order, defaultDays = 14, refDateOverride = null) {
  const refDate = refDateOverride || order.orderDate;
  const diffDays = calendarDayDiff(tx.date, refDate);
  if (isNaN(diffDays)) return false;
  const windowDays = tx.isDelayedCard ? Math.max(defaultDays, 28) : defaultDays;
  // Transaction should occur on or after order placement up to windowDays (with 2-day pre-auth margin)
  return diffDays >= -2 && diffDays <= windowDays;
}

/**
 * Candidate amounts a single 1:1 charge might settle at for an order:
 *   1. netChargedAmount (after gift card / loyalty reward deduction)
 *   2. totalAmount (standard invoice total)
 *   3. totalAmount + tip (when post-checkout delivery tip settles in the same capture)
 */
function getDirectTargetAmounts(order) {
  if (order.isRefundOnly) return [];
  // 100% gift-card-paid orders produce $0 bank charge and must never match unrelated charges
  if (
    order.netChargedAmount === 0 ||
    (order.giftCardAmount !== null &&
      order.totalAmount !== null &&
      order.totalAmount > 0 &&
      order.giftCardAmount >= order.totalAmount)
  ) {
    return [];
  }
  const targets = [];
  const hasPartialGiftCard =
    order.giftCardAmount !== null &&
    order.giftCardAmount > 0 &&
    order.netChargedAmount !== null &&
    order.netChargedAmount > 0;
  const tipIncluded = Boolean(order.tipIncludedInTotal && order.tip !== null && order.tip > 0);

  if (order.netChargedAmount !== null && order.netChargedAmount > 0) {
    targets.push({ amount: order.netChargedAmount, includesTip: tipIncluded, usedNet: true });
  }
  // When a partial gift card reduced the charge to netChargedAmount, do not falsely match
  // unrelated charges against the gross pre-gift-card totalAmount in Tier 1.
  if (!hasPartialGiftCard && order.totalAmount !== null && order.totalAmount > 0) {
    targets.push({ amount: order.totalAmount, includesTip: tipIncluded, usedNet: false });
  }
  if (order.tip !== null && order.tip > 0) {
    const base = order.netChargedAmount !== null && order.netChargedAmount > 0
      ? order.netChargedAmount
      : order.totalAmount;
    if (base !== null && base > 0) {
      if (tipIncluded) {
        const preTip = Math.round((base - order.tip) * 100) / 100;
        if (preTip > 0.005) {
          targets.push({
            amount: preTip,
            includesTip: false,
            usedNet: base === order.netChargedAmount,
          });
        }
      } else {
        targets.push({
          amount: Math.round((base + order.tip) * 100) / 100,
          includesTip: true,
          usedNet: base === order.netChargedAmount,
        });
      }
    }
  }
  return targets;
}

/**
 * Tier 1: 1:1 Direct Matching Engine with tolerance threshold & gift-card net charge support.
 */
export function matchDirect(orders, transactions, tolerance = 0.01, windowDays = 14, learnedRules = {}) {
  const matches = [];
  const matchedOrderIds = new Set();
  const matchedTxIds = new Set();
  const tipConsumedOrderIds = new Set();

  // Process oldest orders first so recurring identical charges match chronologically
  const ordered = [...orders].sort((a, b) => (a.orderDate?.getTime() || 0) - (b.orderDate?.getTime() || 0));

  for (const order of ordered) {
    if (
      order.isRefundOnly ||
      (order.totalAmount === null && order.netChargedAmount === null) ||
      isOrderMatched(matchedOrderIds, order)
    ) {
      continue;
    }

    const targets = getDirectTargetAmounts(order);
    if (targets.length === 0) continue;

    const candidates = [];
    for (const tx of transactions) {
      if (tx.isCredit || matchedTxIds.has(tx.id)) continue;
      if (!isMerchantCompatible(tx, order)) continue;
      if (!isCardCompatible(tx, order)) continue;
      if (!isWithinWindow(tx, order, windowDays)) continue;

      const signedDays = calendarDayDiff(tx.date, order.orderDate);
      const dayDiff = Math.abs(signedDays);
      const preOrderPenalty = signedDays < 0 ? 1 : 0;
      const acctCards = extractCardLast4FromAccount(tx.accountName);
      const exactCardMatch =
        order.paymentMethod?.last4 && acctCards.includes(String(order.paymentMethod.last4))
          ? 0
          : 1;

      for (const tgt of targets) {
        const delta = Math.abs(tx.absAmount - tgt.amount);
        if (delta <= tolerance + 1e-6) {
          candidates.push({
            tx,
            delta,
            signedDelta: Math.round((tx.absAmount - tgt.amount) * 100) / 100,
            dayDiff,
            preOrderPenalty,
            exactCardMatch,
            usedNetRank: tgt.usedNet ? 0 : 1,
            tgt,
          });
        }
      }
    }

    if (candidates.length > 0) {
      candidates.sort(
        (a, b) =>
          a.exactCardMatch - b.exactCardMatch ||
          a.usedNetRank - b.usedNetRank ||
          a.delta - b.delta ||
          a.preOrderPenalty - b.preOrderPenalty ||
          a.dayDiff - b.dayDiff
      );
      const { tx, delta, signedDelta, dayDiff, tgt } = candidates[0];

      const key = getOrderMatchKey(order);
      matchedOrderIds.add(key);
      matchedTxIds.add(tx.id);
      if (tgt.includesTip) {
        tipConsumedOrderIds.add(key);
      }

      // Detect duplicate identical-amount ambiguity: if multiple distinct transactions tie closely
      // on amount/card/date, flag for review instead of silently auto-applying to an arbitrary charge.
      const distinctTxCandidates = new Set(
        candidates
          .filter(c => Math.abs(c.delta - delta) <= 0.01 && Math.abs(c.dayDiff - dayDiff) <= 2 && c.exactCardMatch === candidates[0].exactCardMatch)
          .map(c => c.tx.id)
      );
      const isAmbiguousDuplicate = distinctTxCandidates.size > 1;

      const merchantLower = (order.merchantName || "").toLowerCase();
      const primaryItem = pickPrimaryOrderItem(order);
      const category =
        (learnedRules && learnedRules[`merchant:${merchantLower}`]) ||
        (primaryItem ? inferItemCategory(primaryItem, learnedRules, order.merchantName) : inferItemCategory(null, learnedRules, order.merchantName));

      const extraHeader = tgt.includesTip && order.tip
        ? `Includes $${order.tip.toFixed(2)} delivery tip`
        : null;
      const note = formatReceiptNote(order, order.items, null, null, extraHeader);

      const hasCentDiff = delta >= 0.005;
      const diffSign = signedDelta >= 0 ? "+" : "-";
      const dayLabel = dayDiff === 0 ? "same day" : `${dayDiff}d apart`;
      const varianceReason = isAmbiguousDuplicate
        ? `Multiple untagged charges (${distinctTxCandidates.size}) match $${tgt.amount.toFixed(2)} within ${dayLabel}. Confirm this is the right charge before applying.`
        : hasCentDiff
          ? `Bank charged $${tx.absAmount.toFixed(2)} vs receipt $${tgt.amount.toFixed(2)} (${diffSign}$${Math.abs(signedDelta).toFixed(2)}, ${dayLabel}). Matched within your tolerance — cents can differ from tax/FX rounding or promo adjustments, or if two separate small purchases happened to be close in price. Check item before applying.`
          : "";
      const autoCheckRisky = isAmbiguousDuplicate || delta >= 0.02 || (hasCentDiff && dayDiff > 7);

      matches.push(
        new MatchResult({
          order,
          transactions: [tx],
          tier: MatchTier.DIRECT_MATCH,
          delta,
          signedDelta,
          dayDiff,
          matchedAmount: tgt.amount,
          reason: varianceReason,
          failureDetails: varianceReason,
          checked: autoCheckRisky ? false : null,
          notes: note,
          categoryId: category,
          updates: [
            new TransactionUpdate({
              transactionId: tx.id,
              categoryId: category,
              notes: note,
              tagIds: ["Retail Sync", "Direct Match"],
            }),
          ],
        })
      );
    }
  }

  return { matches, matchedOrderIds, matchedTxIds, tipConsumedOrderIds };
}

/**
 * Tier 2: Multi-Package Split Shipment Matching.
 * Method A: Deterministic per-shipment payment feed swipes (e.g. Amazon /cpe/yourpayments/transactions).
 * Method B: Combinatorial Subset-Sum solver across 2–4 charges.
 */
export function matchSplitShipments(
  orders,
  transactions,
  matchedOrderIds,
  matchedTxIds,
  tolerance = 0.01,
  windowDays = 28,
  learnedRules = {}
) {
  const matches = [];
  const availableTxs = transactions.filter(t => !t.isCredit && !matchedTxIds.has(t.id));
  const eps = tolerance + 1e-6;
  const ordered = [...orders].sort((a, b) => (a.orderDate?.getTime() || 0) - (b.orderDate?.getTime() || 0));

  for (const order of ordered) {
    if (order.isRefundOnly) continue;
    const effectiveOrderTotal = order.netChargedAmount ?? order.totalAmount;
    if (effectiveOrderTotal === null || effectiveOrderTotal <= 0 || isOrderMatched(matchedOrderIds, order)) continue;

    // Filter candidate transactions in the order window matching retailer
    // (Card compatibility is verified per-shipment in Method A so multi-card orders work)
    const merchantCandidates = availableTxs.filter(
      t =>
        !matchedTxIds.has(t.id) &&
        isMerchantCompatible(t, order) &&
        isWithinWindow(t, order, windowDays)
    );
    if (merchantCandidates.length < 2) continue;

    let combination = null;
    let usedCombinatorialGuess = false;

    // Method A: Match explicit shipment payment swipes directly if available
    const validShipments = Array.isArray(order.shipments)
      ? order.shipments.filter(s => Number.isFinite(s?.amount) && s.amount > 0)
      : [];
    if (validShipments.length >= 2) {
      const usedLocal = new Set();
      const swipeMatched = [];
      for (const ship of validShipments) {
        const best = merchantCandidates
          .filter(
            tx =>
              !usedLocal.has(tx.id) &&
              isCardCompatible(tx, order, ship.last4) &&
              Math.abs(tx.absAmount - ship.amount) <= eps
          )
          .sort((a, b) => {
            const ref = ship.date || order.orderDate;
            return Math.abs(calendarDayDiff(a.date, ref)) - Math.abs(calendarDayDiff(b.date, ref));
          })[0];
        if (best) {
          usedLocal.add(best.id);
          swipeMatched.push(best);
        }
      }
      if (swipeMatched.length === validShipments.length) {
        combination = swipeMatched;
      }
    }

    // Method B: Check combinations of 2 to 4 transactions summing to effectiveOrderTotal
    if (!combination) {
      const combWindow = Math.min(windowDays, 21);
      const cardCandidates = merchantCandidates.filter(
        t => isCardCompatible(t, order) && isWithinWindow(t, order, combWindow)
      );
      if (cardCandidates.length >= 2) {
        combination = findSubsetSum(cardCandidates, effectiveOrderTotal, tolerance, order.orderDate);
        if (combination) usedCombinatorialGuess = true;
      }
    }

    if (combination) {
      matchedOrderIds.add(getOrderMatchKey(order));
      const updates = [];
      const totalParts = combination.length;

      combination.forEach((tx, idx) => {
        matchedTxIds.add(tx.id);
        const primaryItem = order.items[idx] || pickPrimaryOrderItem(order);
        const category = primaryItem ? inferItemCategory(primaryItem, learnedRules, order.merchantName) : "Shopping";
        // Include all order items on each shipment note so items beyond combination.length are never dropped
        const note = formatReceiptNote(order, order.items, idx + 1, totalParts);

        updates.push(
          new TransactionUpdate({
            transactionId: tx.id,
            categoryId: category,
            notes: note,
            tagIds: ["Retail Sync", "Split Shipment"],
          })
        );
      });

      const sumAmts = combination.reduce((acc, t) => acc + t.absAmount, 0);
      const items = Array.isArray(order.items) ? order.items : [];
      const totalItemQty = items.reduce((s, it) => s + Math.max(1, Number(it?.quantity) || 1), 0);
      const needsReviewCombo = usedCombinatorialGuess && (combination.length >= 3 || (items.length === 1 && totalItemQty === 1));
      matches.push(
        new MatchResult({
          order,
          transactions: combination,
          tier: MatchTier.SPLIT_SHIPMENT,
          delta: Math.abs(sumAmts - effectiveOrderTotal),
          checked: needsReviewCombo ? false : null,
          reason: needsReviewCombo ? `Matched ${combination.length} charges by subset-sum — verify shipments before applying.` : "",
          notes: formatReceiptNote(order, order.items),
          categoryId: updates[0]?.categoryId || "Shopping",
          updates,
        })
      );
    }
  }

  return { matches, matchedOrderIds, matchedTxIds };
}

/**
 * Find subset of 2 to 4 positive transactions summing to target within tolerance.
 * Prioritizes candidates closest in date to the order, caps to 24 to bound complexity,
 * and selects the combination with minimum (delta, dateSpread).
 */
function findSubsetSum(candidates, target, tolerance, orderDate = null) {
  const eps = tolerance + 1e-6;
  const maxAllowed = target + eps;
  const eligible = candidates.filter(c => c.absAmount > 0.005 && c.absAmount <= maxAllowed);
  if (eligible.length < 2) return null;

  // Keep the 24 candidates closest in date to the order (so high-volume accounts don't drop smaller boxes),
  // then sort descending by amount for fast pruning.
  const narrowed = orderDate
    ? eligible
        .slice()
        .sort((a, b) => Math.abs(calendarDayDiff(a.date, orderDate)) - Math.abs(calendarDayDiff(b.date, orderDate)))
        .slice(0, 24)
    : eligible.slice(0, 24);
  const sorted = narrowed.sort((a, b) => b.absAmount - a.absAmount);
  const n = sorted.length;

  let bestCombo = null;
  let bestDelta = Infinity;
  let bestSpread = Infinity;

  const consider = (combo, sum) => {
    const delta = Math.abs(sum - target);
    if (delta > eps) return;
    let minMs = Infinity;
    let maxMs = -Infinity;
    for (const t of combo) {
      const ms = toUtcDayMs(t.date);
      if (!isNaN(ms)) {
        if (ms < minMs) minMs = ms;
        if (ms > maxMs) maxMs = ms;
      }
    }
    const spread = isFinite(minMs) && isFinite(maxMs) ? maxMs - minMs : 0;
    if (delta + 1e-6 < bestDelta || (Math.abs(delta - bestDelta) <= 1e-6 && spread < bestSpread)) {
      bestDelta = delta;
      bestSpread = spread;
      bestCombo = combo;
    }
  };

  // Check 2-tuples
  for (let i = 0; i < n; i++) {
    const a = sorted[i].absAmount;
    for (let j = i + 1; j < n; j++) {
      consider([sorted[i], sorted[j]], a + sorted[j].absAmount);
    }
  }
  if (bestCombo) return bestCombo;

  // Check 3-tuples
  for (let i = 0; i < n; i++) {
    const a = sorted[i].absAmount;
    if (a * 3 < target - eps) break;
    for (let j = i + 1; j < n; j++) {
      const ab = a + sorted[j].absAmount;
      if (ab > maxAllowed) continue;
      for (let k = j + 1; k < n; k++) {
        consider([sorted[i], sorted[j], sorted[k]], ab + sorted[k].absAmount);
      }
    }
  }
  if (bestCombo) return bestCombo;

  // Check 4-tuples
  for (let i = 0; i < n; i++) {
    const a = sorted[i].absAmount;
    if (a * 4 < target - eps) break;
    for (let j = i + 1; j < n; j++) {
      const ab = a + sorted[j].absAmount;
      if (ab > maxAllowed) continue;
      for (let k = j + 1; k < n; k++) {
        const abc = ab + sorted[k].absAmount;
        if (abc > maxAllowed) continue;
        for (let l = k + 1; l < n; l++) {
          consider([sorted[i], sorted[j], sorted[k], sorted[l]], abc + sorted[l].absAmount);
        }
      }
    }
  }

  return bestCombo;
}

/**
 * Tier 3: Standalone Delivery Tip Matching (Walmart+, Target Shipt, Amazon Fresh / Whole Foods).
 * Matches separate post-delivery driver tip charges against orders that specify a tip amount.
 */
export function matchDeliveryTips(
  orders,
  transactions,
  matchedOrderIds = new Set(),
  matchedTxIds = new Set(),
  tolerance = 0.01,
  tipConsumedOrderIds = new Set(),
  learnedRules = {}
) {
  const matches = [];
  const eps = tolerance + 1e-6;

  for (const order of orders) {
    if (
      order.isRefundOnly ||
      order.tip === null ||
      order.tip <= 0 ||
      tipConsumedOrderIds.has(getOrderMatchKey(order)) ||
      tipConsumedOrderIds.has(order.orderId)
    ) {
      continue;
    }

    const candidates = [];
    for (const tx of transactions) {
      if (tx.isCredit || matchedTxIds.has(tx.id)) continue;
      if (!isMerchantCompatible(tx, order)) continue;
      if (!isCardCompatible(tx, order)) continue;
      const diffDays = calendarDayDiff(tx.date, order.orderDate);
      if (isNaN(diffDays) || diffDays < -1 || diffDays > 7) continue;

      const delta = Math.abs(tx.absAmount - order.tip);
      if (delta <= eps) {
        candidates.push({ tx, delta, preOrderPenalty: diffDays < 0 ? 1 : 0, dayDiff: Math.abs(diffDays) });
      }
    }

    if (candidates.length > 0) {
      candidates.sort(
        (a, b) => a.delta - b.delta || a.preOrderPenalty - b.preOrderPenalty || a.dayDiff - b.dayDiff
      );
      const { tx, delta } = candidates[0];
      matchedTxIds.add(tx.id);

      const category =
        order.items.length > 0 ? inferItemCategory(order.items[0], learnedRules) : "Groceries";
      const merchant = order.merchantName || "Retail";
      const urlSuffix = order.orderUrl ? `\n\n${order.orderUrl}` : "";
      const note = `Delivery Tip for ${merchant} Order #${order.orderId} - $${order.tip.toFixed(2)}${urlSuffix}`;

      matches.push(
        new MatchResult({
          order,
          transactions: [tx],
          tier: MatchTier.DELIVERY_TIP,
          delta,
          notes: note,
          categoryId: category,
          updates: [
            new TransactionUpdate({
              transactionId: tx.id,
              categoryId: category,
              notes: note,
              tagIds: ["Retail Sync", "Delivery Tip"],
            }),
          ],
        })
      );
    }
  }

  return { matches, matchedOrderIds, matchedTxIds };
}

/**
 * Tier 4: Refund & Return Credit Matching.
 * Matches positive bank credits against returned orders or item refund values.
 * Ranks explicit refundAmount matches first, validates card last-4, and prevents duplicate over-refunding.
 */
export function matchRefunds(orders, transactions, matchedOrderIds = new Set(), matchedTxIds = new Set(), tolerance = 0.01, learnedRules = {}) {
  const matches = [];
  const creditTxs = transactions.filter(t => t.isCredit && !matchedTxIds.has(t.id));
  if (creditTxs.length === 0) return { matches, matchedOrderIds, matchedTxIds };

  const eps = tolerance + 1e-6;
  const remainingRefundable = new Map();
  for (const order of orders) {
    const key = getOrderMatchKey(order);
    const cap =
      order.refundAmount !== null && order.refundAmount > 0
        ? order.refundAmount
        : order.netChargedAmount !== null && order.netChargedAmount > 0
          ? order.netChargedAmount
          : order.totalAmount !== null && order.totalAmount > 0
            ? order.totalAmount
            : Infinity;
    remainingRefundable.set(key, cap);
  }

  for (const tx of creditTxs) {
    if (matchedTxIds.has(tx.id)) continue;

    const candidates = [];
    for (const order of orders) {
      if (!isMerchantCompatible(tx, order)) continue;
      if (!isCardCompatible(tx, order)) continue;

      const key = getOrderMatchKey(order);
      const rem = remainingRefundable.get(key) ?? Infinity;
      if (rem + eps < tx.amount) continue;

      const diffDays = calendarDayDiff(tx.date, order.orderDate);
      if (isNaN(diffDays) || diffDays < -2 || diffDays > 90) continue;

      const candidateSpecs = [];
      for (const ref of order.refunds || []) {
        if (ref?.amount > 0) {
          candidateSpecs.push({ amount: ref.amount, isExplicitRefund: true, item: null, unitOnly: false });
        }
      }
      if (order.refundAmount !== null && order.refundAmount > 0) {
        candidateSpecs.push({ amount: order.refundAmount, isExplicitRefund: true, item: null, unitOnly: false });
      }
      if (order.netChargedAmount !== null && order.netChargedAmount > 0) {
        candidateSpecs.push({ amount: order.netChargedAmount, isExplicitRefund: false, item: null, unitOnly: false });
      }
      if (order.totalAmount !== null && order.totalAmount > 0) {
        candidateSpecs.push({ amount: order.totalAmount, isExplicitRefund: false, item: null, unitOnly: false });
      }
      const taxRate =
        order.tax !== null && order.tax > 0 && order.subtotal !== null && order.subtotal > 0
          ? order.tax / order.subtotal
          : 0;
      for (const item of order.items || []) {
        if (item.totalPrice !== null && item.totalPrice > 0) {
          candidateSpecs.push({ amount: item.totalPrice, isExplicitRefund: false, item, unitOnly: false });
          if (taxRate > 0) {
            candidateSpecs.push({
              amount: Math.round(item.totalPrice * (1 + taxRate) * 100) / 100,
              isExplicitRefund: false,
              item,
              unitOnly: false,
            });
          }
        }
        if (item.price !== null && item.price > 0 && item.quantity > 1) {
          candidateSpecs.push({ amount: item.price, isExplicitRefund: false, item, unitOnly: true });
          if (taxRate > 0) {
            candidateSpecs.push({
              amount: Math.round(item.price * (1 + taxRate) * 100) / 100,
              isExplicitRefund: false,
              item,
              unitOnly: true,
            });
          }
        }
      }

      for (const spec of candidateSpecs) {
        const delta = Math.abs(tx.amount - spec.amount);
        if (delta <= eps) {
          candidates.push({
            order,
            key,
            spec,
            delta,
            dayDiff: Math.abs(diffDays),
            preOrderPenalty: diffDays < 0 ? 1 : 0,
            explicitRank: spec.isExplicitRefund ? 0 : (order.isRefundOnly ? 0 : 1),
          });
        }
      }
    }

    if (candidates.length > 0) {
      candidates.sort(
        (a, b) =>
          a.explicitRank - b.explicitRank ||
          a.delta - b.delta ||
          a.preOrderPenalty - b.preOrderPenalty ||
          a.dayDiff - b.dayDiff
      );
      const best = candidates[0];
      const { order, key, spec, delta } = best;

      matchedTxIds.add(tx.id);
      const prevRem = remainingRefundable.get(key) ?? Infinity;
      if (Number.isFinite(prevRem)) {
        remainingRefundable.set(key, Math.max(0, prevRem - tx.amount));
      }
      if (order.isRefundOnly) {
        matchedOrderIds.add(key);
      }

      let matchedItem = spec.item;
      let matchedUnitOnly = spec.unitOnly;
      if (!matchedItem && Array.isArray(order.items) && order.items.length > 0) {
        const exactTotalItem = order.items.find(
          i => i.totalPrice !== null && Math.abs(i.totalPrice - spec.amount) <= eps
        );
        if (exactTotalItem) {
          matchedItem = exactTotalItem;
          matchedUnitOnly = false;
        } else {
          const exactUnitItem = order.items.find(
            i => i.price !== null && Math.abs(i.price - spec.amount) <= eps
          );
          if (exactUnitItem) {
            matchedItem = exactUnitItem;
            matchedUnitOnly = exactUnitItem.quantity > 1;
          } else {
            matchedItem = order.items[0];
            matchedUnitOnly = false;
          }
        }
      }

      const category = matchedItem ? inferItemCategory(matchedItem, learnedRules) : "Shopping";
      const merchant = order.merchantName || "Retail";
      const itemTitle = matchedItem ? (matchedItem.name || matchedItem.title) : `Returned ${merchant} Item`;
      const qty = matchedItem ? (matchedUnitOnly ? 1 : matchedItem.quantity || 1) : 1;
      const title = matchedItem ? `${qty} x ${itemTitle}` : itemTitle;
      const urlSuffix = order.orderUrl ? `\n\n${order.orderUrl}` : "";
      const note = `Refund / Return: ${title} - $${tx.amount.toFixed(2)}${urlSuffix}`;

      matches.push(
        new MatchResult({
          order,
          transactions: [tx],
          tier: MatchTier.REFUND_MATCH,
          delta,
          notes: note,
          categoryId: category,
          updates: [
            new TransactionUpdate({
              transactionId: tx.id,
              categoryId: category,
              notes: note,
              tagIds: ["Retail Sync", "Refund Match"],
            }),
          ],
        })
      );
    }
  }

  return { matches, matchedOrderIds, matchedTxIds };
}

function detectPlatformFromTx(tx) {
  const text = `${tx.merchant || ""} ${tx.description || ""}`.toLowerCase();
  for (const [platform, kws] of Object.entries(PLATFORM_KEYWORDS)) {
    if (kws.some(kw => text.includes(kw))) return platform;
  }
  return null;
}

const RETAILER_ORDERS_URLS = {
  amazon: { label: "Amazon Orders", url: "https://www.amazon.com/your-orders/orders", domain: "amazon.com" },
  target: { label: "Target Orders", url: "https://www.target.com/orders", domain: "target.com" },
  walmart: { label: "Walmart Orders", url: "https://www.walmart.com/orders", domain: "walmart.com" },
  costco: { label: "Costco Orders", url: "https://www.costco.com/myaccount/#/app/4900eb1f-0c10-4bd9-99c3-c59e6c1ecebf/ordersandpurchases", domain: "costco.com" },
  shop_app: { label: "Shop Pay Orders", url: "https://shop.com/orders", domain: "shop.com" },
};

function fmtIsoDay(d) {
  return d instanceof Date && !isNaN(d.getTime()) ? d.toISOString().split("T")[0] : "unknown date";
}

function getCandidateAmountsForTx(tx, order) {
  const cands = [];
  if (tx.isCredit) {
    if (order.refundAmount !== null) cands.push(order.refundAmount);
    if (order.netChargedAmount !== null) cands.push(order.netChargedAmount);
    if (order.totalAmount !== null) cands.push(order.totalAmount);
    for (const item of order.items || []) {
      if (item.totalPrice !== null) cands.push(item.totalPrice);
      if (item.price !== null) cands.push(item.price);
    }
  } else {
    if (order.isRefundOnly) return [];
    for (const t of getDirectTargetAmounts(order)) {
      cands.push(t.amount);
    }
    for (const s of order.shipments || []) {
      if (Number.isFinite(s?.amount) && s.amount > 0) cands.push(s.amount);
    }
  }
  return cands.filter(v => Number.isFinite(v) && v > 0);
}

function buildNearMatchFailureDetails({ tx, best, tolerance, baseWindowDays = 14 }) {
  const tol = Number.isFinite(Number(tolerance)) ? Number(tolerance) : 0.01;
  const eps = tol + 1e-6;
  const roundedDays = Math.round(best.diffDays);
  const txDateIso = fmtIsoDay(tx.date);
  const ordDateIso = fmtIsoDay(best.order.orderDate);
  const merchant = best.order.merchantName || "Retail";
  const windowDays = tx.isDelayedCard ? Math.max(28, baseWindowDays) : baseWindowDays;
  const signedCharge = `${tx.isCredit ? "+" : "-"}$${tx.absAmount.toFixed(2)}`;

  if (best.absDelta <= eps && best.diffDays > windowDays) {
    return `Amount matches $${best.targetAmt.toFixed(2)}, but charge (${txDateIso}) posted ${roundedDays} days after ${merchant} #${best.order.orderId} (${ordDateIso}), outside the ${windowDays}-day automatic settlement window. Check the box to apply anyway.`;
  }
  if (best.absDelta <= eps && best.diffDays < -2) {
    return `Amount matches $${best.targetAmt.toFixed(2)}, but charge (${txDateIso}) posted ${Math.abs(roundedDays)} days before ${merchant} #${best.order.orderId} (${ordDateIso}), outside the 2-day pre-authorization margin. Check the box to apply anyway.`;
  }
  if (best.absDelta <= eps && !isCardCompatible(tx, best.order)) {
    const last4 = best.order.paymentMethod?.last4 || "unknown";
    const acct = tx.accountName || tx.description || "this Monarch account";
    return `Amount matches $${best.targetAmt.toFixed(2)}, but ${merchant} #${best.order.orderId} was paid with card ••${last4}, which did not match "${acct}". Check the box to apply anyway.`;
  }
  const sign = best.signedDelta >= 0 ? "+" : "-";
  return `Bank charge (${signedCharge} on ${txDateIso}) differs from ${merchant} #${best.order.orderId} ($${best.targetAmt.toFixed(2)} on ${ordDateIso}) by ${sign}$${Math.abs(best.signedDelta).toFixed(2)}, exceeding your ±$${tol.toFixed(2)} tolerance. Check the box to apply anyway.`;
}

function diagnoseOrphanCharge({
  tx,
  orders,
  matchedOrderIds,
  ordersCountByPlatform,
  authedSet,
  enabledSet,
  tolerance,
}) {
  const tol = Number.isFinite(Number(tolerance)) ? Number(tolerance) : 0.01;
  const eps = tol + 1e-6;
  const platform = detectPlatformFromTx(tx);
  const storeMeta = platform ? RETAILER_ORDERS_URLS[platform] : null;
  const storeLabel = storeMeta?.label || platform || "retail";
  const domain = storeMeta?.domain || (platform ? `${platform}.com` : "your store");
  const loadedForPlatform = platform ? (ordersCountByPlatform.get(platform) || 0) : orders.length;
  const txDateIso = fmtIsoDay(tx.date);
  const signedCharge = `${tx.isCredit ? "+" : "-"}$${tx.absAmount.toFixed(2)}`;

  if (platform && loadedForPlatform === 0) {
    if (enabledSet && enabledSet.size > 0 && !enabledSet.has(platform)) {
      return {
        platform,
        storeMeta,
        reason: `${storeLabel} connector is turned off in Retailers settings`,
        failureDetails: `This ${signedCharge} charge (${txDateIso}) matches ${storeLabel}, which is currently disabled. Click Retailers in the header, enable ${storeLabel}, and run Scan receipts.`,
      };
    }
    if (authedSet.has(platform)) {
      return {
        platform,
        storeMeta,
        reason: `No matching ${storeLabel} receipt found in lookback window`,
        failureDetails: `Connected to ${storeLabel}, but 0 receipts were returned in your selected lookback window for ${signedCharge} on ${txDateIso}. The order may be on another household account, older than your lookback window, or billed through a separate subscription service.`,
      };
    }
    return {
      platform,
      storeMeta,
      reason: `0 ${storeLabel} receipts loaded — sign in to ${domain} in this browser`,
      failureDetails: `0 ${storeLabel} receipts were loaded because no active session was detected on ${domain}. Open ${domain} in this browser, sign in, and click Scan receipts.`,
    };
  }

  // Inspect compatible loaded receipts (including already-matched or out-of-window orders) to pinpoint why matching failed
  const compatibleOrders = orders.filter(o => isMerchantCompatible(tx, o));
  let sameAmountMatch = null;
  let closestCandidate = null;

  for (const order of compatibleOrders) {
    const cands = getCandidateAmountsForTx(tx, order);
    if (cands.length === 0) continue;
    const hasDates =
      tx.date && order.orderDate && !isNaN(tx.date.getTime()) && !isNaN(order.orderDate.getTime());
    const diffDays = hasDates
      ? (tx.date.getTime() - order.orderDate.getTime()) / (1000 * 60 * 60 * 24)
      : null;

    for (const amt of cands) {
      const absDelta = Math.abs(tx.absAmount - amt);
      if (absDelta <= eps) {
        const candidate = { order, amt, absDelta, diffDays };
        if (
          !sameAmountMatch ||
          Math.abs(diffDays ?? 999) < Math.abs(sameAmountMatch.diffDays ?? 999)
        ) {
          sameAmountMatch = candidate;
        }
      }
      const datePenalty = diffDays !== null ? Math.abs(diffDays) * 0.25 : 20;
      const rank = absDelta + datePenalty;
      if (!closestCandidate || rank < closestCandidate.rank) {
        closestCandidate = {
          order,
          amt,
          absDelta,
          signedDelta: tx.absAmount - amt,
          diffDays,
          rank,
        };
      }
    }
  }

  if (sameAmountMatch) {
    const { order, amt, diffDays } = sameAmountMatch;
    const ordMerchant = order.merchantName || "Order";
    const ordDateIso = fmtIsoDay(order.orderDate);
    if (isOrderMatched(matchedOrderIds, order)) {
      return {
        platform,
        storeMeta,
        reason: `Matching $${amt.toFixed(2)} receipt #${order.orderId} was already paired with another charge`,
        failureDetails: `${ordMerchant} #${order.orderId} (${ordDateIso}, $${amt.toFixed(2)}) matches ${signedCharge}, but was already claimed by an earlier $${amt.toFixed(2)} charge. This usually indicates a duplicate bank charge or two identical orders where only one receipt loaded.`,
      };
    }
    if (!isCardCompatible(tx, order)) {
      const last4 = order.paymentMethod?.last4 || "unknown";
      return {
        platform,
        storeMeta,
        reason: `Receipt #${order.orderId} ($${amt.toFixed(2)}) paid with card ••${last4}`,
        failureDetails: `${ordMerchant} #${order.orderId} (${ordDateIso}) matches $${amt.toFixed(2)}, but receipt payment card ••${last4} conflicted with Monarch account "${tx.accountName || tx.description}".`,
      };
    }
    if (diffDays !== null) {
      const rounded = Math.round(Math.abs(diffDays));
      const dir = diffDays >= 0 ? "after" : "before";
      return {
        platform,
        storeMeta,
        reason: `Same-amount receipt #${order.orderId} ($${amt.toFixed(2)}) is ${rounded}d ${dir} order`,
        failureDetails: `${ordMerchant} #${order.orderId} (${ordDateIso}) has a matching $${amt.toFixed(2)} amount, but the bank charge (${txDateIso}) posted ${rounded} days ${dir} the order date (direct match limit is 14–28 days; near-match limit is 45 days).`,
      };
    }
  }

  if (closestCandidate) {
    const { order, amt, absDelta, signedDelta, diffDays } = closestCandidate;
    const ordDateIso = fmtIsoDay(order.orderDate);
    const sign = signedDelta >= 0 ? "+" : "-";
    const dayInfo =
      diffDays !== null ? `, ${Math.round(Math.abs(diffDays))}d apart` : "";
    if (tx.isCredit) {
      return {
        platform,
        storeMeta,
        reason: `No refund or item matching +$${tx.absAmount.toFixed(2)} (closest: #${order.orderId} at $${amt.toFixed(2)})`,
        failureDetails: `Checked ${compatibleOrders.length} ${storeLabel} receipt(s) within 90 days of ${txDateIso}. None had a refund total, order total, or line-item price within ±$${tol.toFixed(2)} of +$${tx.absAmount.toFixed(2)}. Closest receipt was #${order.orderId} (${ordDateIso}) at $${amt.toFixed(2)} (Δ ${sign}$${absDelta.toFixed(2)}${dayInfo}).`,
      };
    }
    return {
      platform,
      storeMeta,
      reason: `No receipt within tolerance (closest: #${order.orderId} at $${amt.toFixed(2)})`,
      failureDetails: `Checked ${compatibleOrders.length} ${storeLabel} receipt(s). Closest receipt was #${order.orderId} (${ordDateIso}) at $${amt.toFixed(2)} — difference of ${sign}$${absDelta.toFixed(2)} vs ${signedCharge} (${txDateIso}${dayInfo}) exceeded ±$${tol.toFixed(2)} tolerance and could not be solved as a 2–4 shipment split.`,
    };
  }

  return {
    platform,
    storeMeta,
    reason: "No matching receipt within 45 days",
    failureDetails: `Checked ${orders.length} loaded receipt(s), and none matched merchant "${tx.merchant || tx.description || "Retail"}" for ${signedCharge} on ${txDateIso}. If this store is enabled, widen your lookback window or link a receipt manually with Match….`,
  };
}

/**
 * Tier 5 (Diagnostic & Manual Review): Closest Near-Matches & Unmatched Charges Inspector.
 * Surfaces the closest candidate receipt for unmatched charges (wider date window / amount delta)
 * so the user can inspect and optionally apply them, plus lists unmatched charges with store/Monarch links.
 */
export function findClosestCandidates(
  orders = [],
  transactions = [],
  matchedOrderIds = new Set(),
  matchedTxIds = new Set(),
  learnedRules = {},
  maxResults = 50,
  authenticatedPlatforms = null,
  options = {}
) {
  const tolerance =
    typeof options === "number"
      ? options
      : Number.isFinite(Number(options?.tolerance))
        ? Number(options.tolerance)
        : 0.01;
  const baseWindowDays =
    Number.isFinite(Number(options?.windowDays))
      ? Math.max(0, Math.round(Number(options.windowDays)))
      : 14;
  const enabledSet =
    options?.enabledPlatforms instanceof Set
      ? options.enabledPlatforms
      : Array.isArray(options?.enabledPlatforms)
        ? new Set(options.enabledPlatforms)
        : null;
  const authedSet =
    authenticatedPlatforms instanceof Set
      ? authenticatedPlatforms
      : Array.isArray(authenticatedPlatforms)
        ? new Set(authenticatedPlatforms)
        : new Set();
  const unmatchedTxs = transactions
    .filter(t => !matchedTxIds.has(t.id))
    .slice()
    .sort((a, b) => (b.date?.getTime() || 0) - (a.date?.getTime() || 0));

  const unmatchedOrders = orders.filter(o => !isOrderMatched(matchedOrderIds, o));
  const nearMatches = [];
  const orphanCharges = [];
  const usedNearOrderIds = new Set();

  const ordersCountByPlatform = new Map();
  for (const o of orders) {
    const p = (o.sourcePlatform || "").toLowerCase();
    ordersCountByPlatform.set(p, (ordersCountByPlatform.get(p) || 0) + 1);
  }

  for (const tx of unmatchedTxs) {
    if (nearMatches.length + orphanCharges.length >= maxResults) break;

    let best = null;
    for (const order of unmatchedOrders) {
      const orderKey = getOrderMatchKey(order);
      if (usedNearOrderIds.has(orderKey)) continue;
      if (!isMerchantCompatible(tx, order)) continue;
      const diffDays = calendarDayDiff(tx.date, order.orderDate);
      if (isNaN(diffDays) || diffDays < -7 || diffDays > 45) continue;

      const cands = getCandidateAmountsForTx(tx, order);
      if (cands.length === 0) continue;

      for (const targetAmt of cands) {
        const absDelta = Math.abs(tx.absAmount - targetAmt);
        if (absDelta > Math.max(25, tx.absAmount * 0.5)) continue;
        const score = absDelta + Math.max(0, Math.abs(diffDays) - 3) * 0.35;
        if (!best || score < best.score) {
          best = { order, orderKey, targetAmt, absDelta, signedDelta: tx.absAmount - targetAmt, diffDays, score };
        }
      }
    }

    if (best) {
      usedNearOrderIds.add(best.orderKey);
      const roundedDays = Math.round(best.diffDays);
      const dayLabel =
        roundedDays === 0
          ? "same day"
          : roundedDays > 0
            ? `${roundedDays}d after order`
            : `${Math.abs(roundedDays)}d before order`;

      const eps = tolerance + 1e-6;
      const windowDays = tx.isDelayedCard ? Math.max(28, baseWindowDays) : baseWindowDays;
      let reason;
      if (best.absDelta <= eps && best.diffDays > windowDays) {
        reason = `Exact $${best.targetAmt.toFixed(2)} · settled ${roundedDays}d late`;
      } else if (best.absDelta <= eps && !isCardCompatible(tx, best.order)) {
        reason = `Exact $${best.targetAmt.toFixed(2)} · different card suffix`;
      } else {
        const sign = best.signedDelta >= 0 ? "+" : "-";
        reason = `Δ ${sign}$${Math.abs(best.signedDelta).toFixed(2)} (receipt $${best.targetAmt.toFixed(2)}) · ${dayLabel}`;
      }
      const failureDetails = buildNearMatchFailureDetails({ tx, best, tolerance, baseWindowDays });

      const category =
        best.order.items?.length > 0
          ? inferItemCategory(best.order.items[0], learnedRules)
          : "Shopping";
      const note = tx.isCredit
        ? `Refund / Return: ${best.order.merchantName || "Retail"} Order #${best.order.orderId} - $${tx.absAmount.toFixed(2)}${best.order.orderUrl ? `\n\n${best.order.orderUrl}` : ""}`
        : formatReceiptNote(best.order);

      nearMatches.push(
        new MatchResult({
          order: best.order,
          transactions: [tx],
          tier: MatchTier.NEAR_MATCH,
          delta: best.absDelta,
          notes: note,
          categoryId: category,
          reason,
          failureDetails,
          updates: [
            new TransactionUpdate({
              transactionId: tx.id,
              categoryId: category,
              notes: note,
              tagIds: ["Retail Sync", "Near Match"],
            }),
          ],
        })
      );
    } else {
      const diag = diagnoseOrphanCharge({
        tx,
        orders,
        matchedOrderIds,
        ordersCountByPlatform,
        authedSet,
        enabledSet,
        tolerance,
      });
      orphanCharges.push({
        id: tx.id,
        date: tx.date ? tx.date.toISOString().split("T")[0] : "",
        amount: tx.amount,
        absAmount: tx.absAmount,
        isCredit: tx.isCredit,
        merchant: tx.merchant || tx.description || "Retail",
        description: tx.description || "",
        accountName: tx.accountName || "",
        categoryId: tx.categoryId || "",
        notes: tx.notes || "",
        tags: Array.isArray(tx.tags) ? [...tx.tags] : [],
        hasSplitTransactions: Boolean(tx.hasSplitTransactions),
        platform: diag.platform || null,
        monarchUrl: `https://app.monarch.com/transactions/${encodeURIComponent(tx.id)}`,
        storeLabel: diag.storeMeta?.label || null,
        storeUrl: diag.storeMeta?.url || null,
        reason: diag.reason,
        failureDetails: diag.failureDetails,
      });
    }
  }

  const truncatedCount = Math.max(0, unmatchedTxs.length - nearMatches.length - orphanCharges.length);
  return { nearMatches, orphanCharges, truncatedCount };
}
