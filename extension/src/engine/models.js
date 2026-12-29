/**
 * Normalized domain models for multi-retailer receipt reconciliation.
 * Supports Amazon, Target, Shop Pay (Shopify DTC), Walmart, Costco, etc.
 */

export const MatchTier = Object.freeze({
  DIRECT_MATCH: "Direct Match",
  SPLIT_SHIPMENT: "Split Shipment",
  DELIVERY_TIP: "Delivery Tip",
  SUBSCRIPTION: "Subscription",
  REFUND_MATCH: "Refund Match",
  NEAR_MATCH: "Near Match",
  MANUAL_MATCH: "Manual Match",
});

export function parseValidDate(value) {
  if (!value) return null;
  if (value instanceof Date) return isNaN(value.getTime()) ? null : value;
  const raw = String(value).trim();
  if (!raw) return null;
  // Normalize "Sept" -> "Sep" and strip dots after 3-letter month abbreviations for Safari/Chrome parity
  const normalized = raw.replace(/\bSept\.?\b/gi, "Sep").replace(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\./gi, "$1");
  // Date-only ISO strings ("YYYY-MM-DD") parse as UTC midnight in JS, shifting 1 day earlier in US timezones.
  // Anchor date-only strings to UTC noon so calendar day matches in every timezone (-11 to +12).
  const isoDay = /^(\d{4})-(\d{2})-(\d{2})$/.exec(normalized);
  if (isoDay) {
    const y = Number(isoDay[1]);
    const m = Number(isoDay[2]);
    const d = Number(isoDay[3]);
    const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d ? dt : null;
  }
  const d = new Date(normalized);
  return isNaN(d.getTime()) ? null : d;
}

export class Transaction {
  constructor({ id, date, amount, merchant, description, accountName, categoryId, notes = "", tags = [], tagObjects = null, hasSplitTransactions = false }) {
    this.id = id;
    this.date = parseValidDate(date);
    this.amount = Number(amount);
    this.merchant = merchant || "Retail";
    this.description = description || "";
    this.accountName = accountName || "";
    this.categoryId = categoryId || "";
    this.notes = notes || "";
    this.tags = Array.isArray(tags) ? [...tags] : [];
    this.tagObjects = Array.isArray(tagObjects) ? tagObjects.map(t => ({ id: t?.id || null, name: t?.name || "" })).filter(t => t.id || t.name) : null;
    this.hasSplitTransactions = Boolean(hasSplitTransactions);
  }

  get absAmount() {
    return Math.abs(this.amount);
  }

  get isCredit() {
    return this.amount > 0;
  }

  get isDelayedCard() {
    const acct = String(this.accountName || "").toLowerCase();
    const desc = String(this.description || "").toLowerCase();
    const hasDiscover =
      /\bdiscover\b/.test(acct) ||
      /\bdiscover(?:\s+(?:card|it|bank|credit|financial))\b/.test(desc);
    const hasAmex =
      /\b(?:amex|american express)\b/.test(acct) ||
      /\b(?:amex|american express)\b/.test(desc);
    return hasDiscover || hasAmex;
  }

  static fromJSON(raw) {
    if (raw instanceof Transaction) return raw;
    return new Transaction(raw || {});
  }
}

export class NormalizedItem {
  constructor({ name, title, price = null, unitPrice = null, quantity = 1, sku = null, asin = null, itemUrl = null, inferredCategory = null }) {
    this.name = name || title || "";
    this.title = this.name;
    const p = price !== null && price !== undefined ? price : unitPrice;
    this.unitPrice = p !== null && p !== undefined ? Number(p) : null;
    this.price = this.unitPrice;
    const rawQty = quantity === null || quantity === undefined || quantity === "" ? 1 : Number(quantity);
    this.quantity = Number.isFinite(rawQty) && rawQty >= 0 ? rawQty : 1;
    this.sku = sku || asin || null;
    this.asin = this.sku;
    this.itemUrl = itemUrl;
    this.inferredCategory = inferredCategory;
  }

  get totalPrice() {
    return this.unitPrice !== null ? this.unitPrice * this.quantity : null;
  }
}

export function buildDefaultAmazonOrderUrl(orderId) {
  const cleanId = String(orderId || "").trim().replace(/^#/, "");
  if (!cleanId) return "";
  if (/^D\d{2}-\d{7}-\d{7}$/i.test(cleanId)) {
    return `https://www.amazon.com/gp/digital/your-account/order-summary.html?orderID=${encodeURIComponent(cleanId)}`;
  }
  if (/^\d{3}-\d{7}-\d{7}$/.test(cleanId)) {
    return `https://www.amazon.com/your-orders/order-details?orderID=${encodeURIComponent(cleanId)}`;
  }
  if (/^imported-/i.test(cleanId)) {
    return "https://www.amazon.com/your-orders/orders";
  }
  return `https://www.amazon.com/your-orders/orders?search=${encodeURIComponent(cleanId)}`;
}

export class NormalizedReceipt {
  constructor({
    sourcePlatform = "amazon",
    merchantName = "Amazon",
    orderId,
    orderDate,
    settlementDates = [],
    totalAmount = null,
    subtotal = null,
    tax = null,
    shipping = null,
    tip = null,
    tipIncludedInTotal = false,
    giftCardAmount = null,
    netChargedAmount = null,
    refundAmount = null,
    refunds = [],
    paymentMethod = null, // e.g. { cardBrand: "Visa", last4: "4242" }
    lineItems = [],
    items = [],
    shipments = [],
    rawRef = "",
    orderUrl = "",
    status = "COMPLETED"
  }) {
    this.sourcePlatform = sourcePlatform;
    this.merchantName = merchantName;
    this.orderId = String(orderId || "").trim().replace(/^#/, "");
    this.orderDate = parseValidDate(orderDate);
    this.settlementDates = settlementDates;
    this.totalAmount = totalAmount !== null && totalAmount !== undefined ? Number(totalAmount) : null;
    this.subtotal = subtotal !== null && subtotal !== undefined ? Number(subtotal) : null;
    this.tax = tax !== null && tax !== undefined ? Number(tax) : null;
    this.shipping = shipping !== null && shipping !== undefined ? Number(shipping) : null;
    this.tip = tip !== null && tip !== undefined ? Number(tip) : null;
    this.tipIncludedInTotal = Boolean(tipIncludedInTotal);
    this.giftCardAmount =
      giftCardAmount !== null && giftCardAmount !== undefined ? Number(giftCardAmount) : null;

    if (netChargedAmount !== null && netChargedAmount !== undefined) {
      this.netChargedAmount = Number(netChargedAmount);
    } else if (
      this.totalAmount !== null &&
      this.giftCardAmount !== null &&
      this.giftCardAmount > 0 &&
      this.totalAmount > 0
    ) {
      this.netChargedAmount =
        this.giftCardAmount >= this.totalAmount
          ? 0
          : Math.round((this.totalAmount - this.giftCardAmount) * 100) / 100;
    } else {
      this.netChargedAmount = null;
    }

    this.refundAmount = refundAmount !== null && refundAmount !== undefined ? Number(refundAmount) : null;
    this.refunds = Array.isArray(refunds)
      ? refunds
          .map(r => ({
            ...r,
            amount: r?.amount !== undefined && r?.amount !== null ? Math.abs(Number(r.amount)) : null,
            date: r?.date ? parseValidDate(r.date) : null,
          }))
          .filter(r => r.amount !== null && Number.isFinite(r.amount) && r.amount > 0)
      : [];
    this.paymentMethod = paymentMethod || null;

    const rawItems = lineItems.length > 0 ? lineItems : items;
    this.lineItems = rawItems.map(i => (i instanceof NormalizedItem ? i : new NormalizedItem(i)));
    this.items = this.lineItems; // Backward compatibility alias
    this.shipments = Array.isArray(shipments)
      ? shipments.map(s => ({
          ...s,
          amount: s.amount !== undefined && s.amount !== null ? Number(s.amount) : null,
          date: s.date ? parseValidDate(s.date) : null,
        }))
      : [];

    const defaultAmazonUrl =
      this.sourcePlatform === "amazon" && this.orderId
        ? buildDefaultAmazonOrderUrl(this.orderId)
        : "";
    const isHttpUrl = (u) => typeof u === "string" && /^https?:\/\//i.test(u.trim());
    const normalizeCandidateUrl = (u) => {
      if (!isHttpUrl(u)) return "";
      const trimmed = u.trim();
      // Self-heal cached legacy /gp/your-account/order-details links (e.g. D01-* digital orders or unencoded # IDs)
      if (this.sourcePlatform === "amazon" && /amazon\.com\/gp\/your-account\/order-details\?orderID=/i.test(trimmed)) {
        return defaultAmazonUrl || trimmed;
      }
      return trimmed;
    };
    this.rawRef = rawRef || orderUrl || defaultAmazonUrl;
    this.orderUrl = normalizeCandidateUrl(orderUrl) || normalizeCandidateUrl(rawRef) || defaultAmazonUrl;
    this.status = status;
  }

  get isRefund() {
    return this.refundAmount !== null && this.refundAmount > 0;
  }

  get isRefundOnly() {
    return (
      String(this.status || "").toUpperCase() === "REFUND" ||
      (this.isRefund && (this.totalAmount === null || this.totalAmount === 0))
    );
  }

  static fromJSON(raw) {
    if (raw instanceof NormalizedReceipt) return raw;
    return new NormalizedReceipt(raw || {});
  }
}

// Backward compatibility aliases for existing Amazon modules
export const AmazonItem = NormalizedItem;
export const AmazonOrder = NormalizedReceipt;

export class TransactionUpdate {
  constructor({ transactionId, categoryId = null, notes = null, tagIds = null, splits = null }) {
    this.transactionId = transactionId;
    this.categoryId = categoryId;
    this.notes = notes;
    this.tagIds = tagIds;
    this.splits = splits;
  }
}

export class MatchResult {
  constructor({
    order,
    transactions = [],
    tier,
    delta = 0.0,
    signedDelta = 0.0,
    dayDiff = null,
    matchedAmount = null,
    notes = "",
    categoryId = null,
    updates = [],
    reason = "",
    failureDetails = "",
    itemCategories = null,
    customNotes = null,
    syncState = null,
    checked = null,
    selectedCategoryId = null,
    selectedCategoryName = null,
  }) {
    this.order = order instanceof NormalizedReceipt ? order : NormalizedReceipt.fromJSON(order);
    this.transactions = (transactions || []).map(t => Transaction.fromJSON(t));
    this.tier = tier;
    this.delta = Number(delta);
    this.signedDelta = Number.isFinite(Number(signedDelta)) ? Number(signedDelta) : 0;
    this.dayDiff = Number.isFinite(Number(dayDiff)) ? Number(dayDiff) : null;
    this.matchedAmount =
      matchedAmount !== null && matchedAmount !== undefined && Number.isFinite(Number(matchedAmount))
        ? Number(matchedAmount)
        : null;
    this.notes = notes;
    this.categoryId = categoryId;
    this.reason = reason || "";
    this.failureDetails = failureDetails || "";
    this.itemCategories = Array.isArray(itemCategories) ? [...itemCategories] : null;
    this.customNotes = customNotes !== null && customNotes !== undefined ? String(customNotes) : null;
    this.syncState = syncState || null;
    this.checked = typeof checked === "boolean" ? checked : null;
    this.selectedCategoryId = selectedCategoryId === "" ? "" : (selectedCategoryId || null);
    this.selectedCategoryName = selectedCategoryName === "" ? "" : (selectedCategoryName || null);
    this.updates = (updates || []).map(u => (u instanceof TransactionUpdate ? u : new TransactionUpdate(u)));
  }

  static fromJSON(raw) {
    if (raw instanceof MatchResult) return raw;
    return new MatchResult(raw || {});
  }
}
