/**
 * DOM-safe, lazy-rendered matches table and line-item split drawer for Milkweed.
 * Uses document.createElement / replaceChildren (zero innerHTML) and clones a single
 * cached category <select> template per render for fast multi-year tables.
 */

import { mergeReceiptNoteWithExisting } from "../clients/monarchUtils.js";
import { findMatchingCategory, buildSplitsForOrder, inferItemCategory } from "../engine/matcher.js";
import { safeHttpUrl, createExtLink, buildCategorySelect } from "./helpers.js";
import { createReasonTooltipTrigger } from "./reasonTooltip.js";

export function populateMatchDrawer(drawerTr, match, index, ctx) {
  const { isSplitMode, availableCategories, learnedCategoryRules, categorySelectTemplateRef } = ctx;
  const primaryTx = match.transactions[0] || null;
  const fallbackCatId = primaryTx?.categoryId || null;
  const merchantName = match.order.merchantName || "Retail";

  const canItemSplit =
    isSplitMode &&
    match.order.items.length > 1 &&
    match.transactions.length === 1 &&
    match.tier !== "Split Shipment" &&
    match.tier !== "Delivery Tip" &&
    match.tier !== "Refund Match" &&
    primaryTx &&
    !primaryTx.isCredit &&
    !primaryTx.hasSplitTransactions;

  if (canItemSplit && !Array.isArray(match.itemCategories)) {
    match.itemCategories = match.order.items.map(it => {
      const inferred = inferItemCategory(it, learnedCategoryRules);
      const found = findMatchingCategory(availableCategories, inferred, match.selectedCategoryId || fallbackCatId);
      return found ? found.id : inferred;
    });
  }

  const previewSplits = canItemSplit
    ? buildSplitsForOrder(
        match.order,
        primaryTx,
        availableCategories,
        match.selectedCategoryId || fallbackCatId,
        learnedCategoryRules,
        match.itemCategories
      )
    : [];
  const showItemSplits = canItemSplit && previewSplits.length > 1;
  const splitByItemIndex = new Map();
  previewSplits.forEach((sp, sIdx) => {
    const key = typeof sp._itemIndex === "number" ? sp._itemIndex : sIdx;
    splitByItemIndex.set(key, sp);
  });

  const td = document.createElement("td");
  td.colSpan = 7;
  td.style.padding = "0";

  const drawerDiv = document.createElement("div");
  drawerDiv.className = "items-drawer";

  if (match.order.items.length > 0) {
    match.order.items.forEach((item, itemIdx) => {
      const priceVal = item.unitPrice !== null ? item.unitPrice : item.price;
      const priceStr = priceVal !== null ? `$${Number(priceVal).toFixed(2)}` : "";

      const lineDiv = document.createElement("div");
      lineDiv.className = "item-line";

      const titleSpan = document.createElement("span");
      titleSpan.className = "item-line-title";
      titleSpan.textContent = `${item.quantity}× ${item.name || item.title}`;

      const rightSpan = document.createElement("span");
      rightSpan.className = "item-line-right";

      const priceSpan = document.createElement("span");
      priceSpan.className = "item-price";
      priceSpan.textContent = priceStr;
      rightSpan.appendChild(priceSpan);

      if (showItemSplits) {
        const splitObj = splitByItemIndex.get(itemIdx);
        if (splitObj) {
          const splitPill = document.createElement("span");
          splitPill.className = "item-split-pill";
          splitPill.title = "Prorated split amount including tax/shipping";
          splitPill.textContent = `Split ${splitObj.amount >= 0 ? "+" : "-"}$${Math.abs(splitObj.amount).toFixed(2)}`;
          rightSpan.appendChild(splitPill);
        }

        const currentItemCat = match.itemCategories?.[itemIdx] || inferItemCategory(item, learnedCategoryRules);
        const matchedItemCat = findMatchingCategory(
          availableCategories,
          currentItemCat,
          match.selectedCategoryId || fallbackCatId
        );
        const itemSel = buildCategorySelect(
          availableCategories,
          categorySelectTemplateRef,
          matchedItemCat?.id || null,
          String(currentItemCat || "Shopping"),
          "item-category-select",
          `Split category for ${item.name || item.title}`
        );
        itemSel.dataset.matchIndex = String(index);
        itemSel.dataset.itemIndex = String(itemIdx);
        rightSpan.appendChild(itemSel);
      }

      lineDiv.append(titleSpan, rightSpan);
      drawerDiv.appendChild(lineDiv);
    });

    if (match.order.giftCardAmount) {
      const gcLine = document.createElement("div");
      gcLine.className = "item-line";
      const gcTitle = document.createElement("span");
      gcTitle.className = "item-line-title";
      gcTitle.textContent = "Gift Card / Loyalty Deduction";
      const gcPrice = document.createElement("span");
      gcPrice.className = "item-price";
      gcPrice.textContent = `-$${Number(match.order.giftCardAmount).toFixed(2)}`;
      gcLine.append(gcTitle, gcPrice);
      drawerDiv.appendChild(gcLine);
    }
  } else {
    const emptyLine = document.createElement("div");
    emptyLine.className = "item-line";
    const emptyTitle = document.createElement("span");
    emptyTitle.className = "item-line-title";
    emptyTitle.textContent = `${merchantName} item`;
    const emptyPrice = document.createElement("span");
    emptyPrice.className = "item-price";
    emptyPrice.textContent = match.order.totalAmount != null ? `$${match.order.totalAmount.toFixed(2)}` : "";
    emptyLine.append(emptyTitle, emptyPrice);
    drawerDiv.appendChild(emptyLine);
  }

  const drawerTotalsEl = buildOrderSummaryTotalsEl(match.order);
  if (drawerTotalsEl) {
    drawerTotalsEl.classList.add("drawer-summary-totals");
    drawerDiv.appendChild(drawerTotalsEl);
  }

  const baseReceiptNote = match.updates?.[0]?.notes || match.notes || "";
  const defaultMergedNote =
    match.transactions.length === 1 && primaryTx?.notes
      ? mergeReceiptNoteWithExisting(primaryTx.notes, baseReceiptNote)
      : baseReceiptNote;
  const notePreviewValue = match.customNotes !== null ? match.customNotes : defaultMergedNote;

  const isMultiShipment = Array.isArray(match.updates) && match.updates.length > 1;
  const noteSec = document.createElement("div");
  noteSec.className = "drawer-note-section";
  const noteLabel = document.createElement("label");
  noteLabel.className = "drawer-note-label";
  noteLabel.htmlFor = `note-input-${index}`;
  noteLabel.textContent = isMultiShipment
    ? "Monarch note (read-only for multi-shipment matches):"
    : "Monarch note (editable — preserves existing notes):";
  const noteTextarea = document.createElement("textarea");
  noteTextarea.id = `note-input-${index}`;
  noteTextarea.className = "drawer-note-input";
  noteTextarea.rows = 3;
  noteTextarea.dataset.matchIndex = String(index);
  noteTextarea.readOnly = isMultiShipment;
  noteTextarea.value = notePreviewValue;
  noteSec.append(noteLabel, noteTextarea);

  drawerDiv.appendChild(noteSec);
  td.appendChild(drawerDiv);
  drawerTr.replaceChildren(td);
  drawerTr.dataset.rendered = "1";
}

function formatMoney(val) {
  return `$${Number(val || 0).toFixed(2)}`;
}

function parseUtcDayMs(dateOrIso) {
  if (!dateOrIso) return null;
  const iso =
    dateOrIso instanceof Date
      ? !isNaN(dateOrIso.getTime())
        ? dateOrIso.toISOString().split("T")[0]
        : ""
      : String(dateOrIso).split("T")[0];
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return null;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

function computeMatchDiffMetrics(match, order, grandTotal) {
  const txs = Array.isArray(match?.transactions) ? match.transactions : [];
  const txTotal = txs.reduce((s, t) => s + Math.abs(Number(t?.absAmount ?? t?.amount ?? 0) || 0), 0);
  const hasMatchedRef = match?.matchedAmount !== null && match?.matchedAmount !== undefined && Number.isFinite(Number(match.matchedAmount));
  const refTotal = hasMatchedRef ? Number(match.matchedAmount) : grandTotal;
  const priceDiff = refTotal !== null && refTotal !== undefined && txs.length > 0
    ? Math.round((txTotal - Number(refTotal)) * 100) / 100
    : null;

  const orderDayMs = parseUtcDayMs(order?.orderDate);
  let dateDiffDays = null;
  if (orderDayMs !== null && txs.length > 0) {
    let best = null;
    for (const t of txs) {
      const txMs = parseUtcDayMs(t?.date);
      if (txMs === null) continue;
      const d = Math.round((txMs - orderDayMs) / 86_400_000);
      if (best === null || Math.abs(d) < Math.abs(best)) best = d;
    }
    dateDiffDays = best;
  }
  return { txTotal, refTotal, priceDiff, dateDiffDays };
}

function formatMonthDay(dateOrIso) {
  if (!dateOrIso) return "";
  const iso =
    dateOrIso instanceof Date
      ? !isNaN(dateOrIso.getTime())
        ? dateOrIso.toISOString().split("T")[0]
        : ""
      : String(dateOrIso).split("T")[0];
  const m = /^(\d{4})-(\d{2}-\d{2})$/.exec(iso);
  return m ? m[2] : iso;
}

function resolveOrderGrandTotal(order) {
  if (order.totalAmount !== null && Number.isFinite(order.totalAmount)) {
    return order.totalAmount;
  }
  if (
    order.netChargedAmount !== null &&
    Number.isFinite(order.netChargedAmount) &&
    order.giftCardAmount !== null &&
    Number.isFinite(order.giftCardAmount)
  ) {
    return Math.round((order.netChargedAmount + order.giftCardAmount) * 100) / 100;
  }
  if (order.netChargedAmount !== null && Number.isFinite(order.netChargedAmount)) {
    return order.netChargedAmount;
  }
  const pricedItems = (order.items || []).filter(i => i.totalPrice !== null && Number.isFinite(i.totalPrice));
  if (pricedItems.length > 0) {
    return Math.round(pricedItems.reduce((acc, i) => acc + i.totalPrice, 0) * 100) / 100;
  }
  return null;
}

function isSyntheticOrderStubItem(item, order) {
  const title = String(item?.name || item?.title || "").trim();
  if (!title) return true;
  if (!order?.orderId) return false;
  const escapedId = String(order.orderId).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`order\\s*#?${escapedId}$`, "i").test(title);
}

function buildOrderSummaryTotalsEl(order, { inline = false, includeGrandTotal = true } = {}) {
  const grandTotal = resolveOrderGrandTotal(order);
  const wrap = document.createElement(inline ? "span" : "div");
  wrap.className = inline ? "order-summary-totals order-summary-inline tabular" : "order-summary-totals tabular";
  let hasContent = false;

  if (includeGrandTotal && grandTotal !== null) {
    const gt = document.createElement("span");
    gt.className = "order-grand-total";
    gt.textContent = formatMoney(grandTotal);
    wrap.appendChild(gt);
    hasContent = true;
  }

  const addends = [];
  const hasDistinctSubtotal =
    order.subtotal !== null &&
    order.subtotal > 0 &&
    (grandTotal === null || Math.abs(order.subtotal - grandTotal) >= 0.01);
  if (hasDistinctSubtotal) {
    addends.push(formatMoney(order.subtotal));
  }
  if (order.tax !== null && order.tax > 0) {
    addends.push(`${hasDistinctSubtotal ? "" : "+"}${formatMoney(order.tax)} tax`);
  }
  if (order.shipping !== null && order.shipping > 0) {
    addends.push(`${hasDistinctSubtotal || addends.length > 0 ? "" : "+"}${formatMoney(order.shipping)} ship`);
  }
  if (order.tip !== null && order.tip > 0) {
    addends.push(`${hasDistinctSubtotal || addends.length > 0 ? "" : "+"}${formatMoney(order.tip)} tip`);
  }

  if (addends.length > 0) {
    const breakdown = document.createElement("span");
    breakdown.className = "order-summary-chip";
    breakdown.textContent = `(${addends.join(" + ")})`;
    wrap.appendChild(breakdown);
    hasContent = true;
  }

  const extraChips = [];
  if (order.giftCardAmount !== null && order.giftCardAmount > 0) {
    const gc = document.createElement("span");
    gc.className = "order-summary-chip order-summary-deduction";
    gc.textContent = `-${formatMoney(order.giftCardAmount)} gift card`;
    extraChips.push(gc);
  }

  if (
    order.netChargedAmount !== null &&
    order.netChargedAmount > 0 &&
    grandTotal !== null &&
    Math.abs(order.netChargedAmount - grandTotal) >= 0.01
  ) {
    const net = document.createElement("span");
    net.className = "order-summary-chip order-net-charged";
    net.textContent = `→ ${formatMoney(order.netChargedAmount)} net`;
    extraChips.push(net);
  }

  if (order.refundAmount !== null && order.refundAmount > 0) {
    const rf = document.createElement("span");
    rf.className = "order-summary-chip order-summary-refund";
    rf.textContent = `-${formatMoney(order.refundAmount)} refund`;
    extraChips.push(rf);
  }

  if (Array.isArray(order.shipments) && order.shipments.length > 1) {
    const amts = order.shipments
      .filter(s => Number.isFinite(s?.amount) && s.amount > 0)
      .slice(0, 4)
      .map(s => formatMoney(s.amount));
    const sh = document.createElement("span");
    sh.className = "order-summary-chip";
    sh.textContent =
      amts.length > 1
        ? `${order.shipments.length} splits (${amts.join(" + ")})`
        : `${order.shipments.length} splits`;
    extraChips.push(sh);
  }

  extraChips.forEach(chip => {
    if (hasContent) {
      const sep = document.createElement("span");
      sep.className = "order-meta-sep";
      sep.setAttribute("aria-hidden", "true");
      sep.textContent = "·";
      wrap.appendChild(sep);
    }
    wrap.appendChild(chip);
    hasContent = true;
  });

  return hasContent ? wrap : null;
}

function toSortTimestamp(dateOrIso) {
  if (!dateOrIso) return null;
  if (dateOrIso instanceof Date) {
    const t = dateOrIso.getTime();
    return Number.isFinite(t) ? t : null;
  }
  const t = Date.parse(String(dateOrIso));
  return Number.isFinite(t) ? t : null;
}

function getOrderTotalQuantity(order) {
  const list = Array.isArray(order?.items) ? order.items : [];
  const real = list.filter((it) => !isSyntheticOrderStubItem(it, order));
  if (real.length === 0) return 0;
  return real.reduce((sum, it) => sum + Math.max(1, Number(it?.quantity) || 1), 0);
}

function getMatchSortKeyValue(match, sortBy) {
  switch (sortBy) {
    case "monarch_date_desc":
    case "monarch_date_asc": {
      const txs = Array.isArray(match?.transactions) ? match.transactions : [];
      const times = txs.map((t) => toSortTimestamp(t?.date)).filter((t) => t !== null);
      if (times.length === 0) return null;
      return sortBy.endsWith("_asc") ? Math.min(...times) : Math.max(...times);
    }
    case "monarch_amount_desc":
    case "monarch_amount_asc": {
      const txs = Array.isArray(match?.transactions) ? match.transactions : [];
      if (txs.length === 0) return null;
      return txs.reduce((sum, t) => sum + Math.abs(Number(t?.absAmount ?? t?.amount ?? 0) || 0), 0);
    }
    case "retailer_date_desc":
    case "retailer_date_asc":
      return toSortTimestamp(match?.order?.orderDate);
    case "retailer_amount_desc":
    case "retailer_amount_asc":
      return match?.order ? resolveOrderGrandTotal(match.order) : null;
    case "retailer_qty_desc":
    case "retailer_qty_asc":
      return match?.order ? getOrderTotalQuantity(match.order) : null;
    case "diff_amount_desc":
    case "diff_amount_asc": {
      if (!match?.order) return null;
      const gt = resolveOrderGrandTotal(match.order);
      const { priceDiff } = computeMatchDiffMetrics(match, match.order, gt);
      return priceDiff === null ? null : Math.abs(priceDiff);
    }
    case "diff_days_desc":
    case "diff_days_asc": {
      if (!match?.order) return null;
      const { dateDiffDays } = computeMatchDiffMetrics(match, match.order, null);
      return dateDiffDays === null ? null : Math.abs(dateDiffDays);
    }
    case "details_merchant_asc":
    case "details_merchant_desc":
      return String(match?.order?.merchantName || "").trim().toLowerCase() || null;
    case "match_type_asc":
    case "match_type_desc": {
      if (match?.syncState === "failed") return 0;
      if (match?.tier === "Near Match") return 1;
      if (match?.tier === "Direct Match" && Number(match?.delta || 0) >= 0.005) return 2;
      if (match?.syncState === "synced" || match?.syncState === "split") return 5;
      return 3;
    }
    case "category_asc":
    case "category_desc":
      return String(match?.selectedCategoryName || match?.categoryId || "").trim().toLowerCase() || null;
    default:
      return null;
  }
}

const MATCH_SORT_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function sortMatchEntries(entries, sortBy = "default") {
  if (!sortBy || sortBy === "default") return entries;
  const asc = sortBy.endsWith("_asc");
  return [...entries].sort((a, b) => {
    const va = getMatchSortKeyValue(a.match, sortBy);
    const vb = getMatchSortKeyValue(b.match, sortBy);
    if (va === null && vb === null) return a.index - b.index;
    if (va === null) return 1;
    if (vb === null) return -1;
    if (typeof va === "string" || typeof vb === "string") {
      const cmp = MATCH_SORT_COLLATOR.compare(String(va), String(vb));
      if (cmp !== 0) return asc ? cmp : -cmp;
      return a.index - b.index;
    }
    if (va !== vb) return asc ? va - vb : vb - va;
    return a.index - b.index;
  });
}

export function bindTableHeaderSortControls(tableEl, sortSelectEl, onChange) {
  if (!tableEl) return;
  const buttons = Array.from(tableEl.querySelectorAll?.("thead button[data-sort-desc], thead button[data-sort-asc]") || []);
  const syncIndicators = (currentSort) => {
    tableEl.querySelectorAll?.("thead th")?.forEach((th) => th.removeAttribute("aria-sort"));
    for (const btn of buttons) {
      const asc = btn.dataset.sortAsc || "";
      const desc = btn.dataset.sortDesc || "";
      let dir = "";
      if (currentSort && currentSort === asc) dir = "asc";
      else if (currentSort && currentSort === desc) dir = "desc";
      if (dir) {
        btn.setAttribute("data-sort-dir", dir);
        const th = btn.closest?.("th");
        if (th && !btn.classList?.contains("th-sort-sub")) {
          th.setAttribute("aria-sort", dir === "asc" ? "ascending" : "descending");
        }
      } else {
        btn.removeAttribute("data-sort-dir");
      }
    }
  };
  for (const btn of buttons) {
    btn.addEventListener("click", () => {
      const cur = sortSelectEl?.value || "default";
      const first = btn.dataset.sortFirst === "asc" ? btn.dataset.sortAsc : btn.dataset.sortDesc;
      const second = first === btn.dataset.sortAsc ? btn.dataset.sortDesc : btn.dataset.sortAsc;
      const next = cur === first ? second : cur === second ? "default" : first;
      if (sortSelectEl) sortSelectEl.value = next;
      syncIndicators(next);
      onChange?.(next);
    });
  }
  syncIndicators(sortSelectEl?.value || "default");
}

export function renderMatchesRows(matchesTbody, matches, ctx) {
  const { availableCategories, categorySelectTemplateRef, sortBy = "default" } = ctx;
  categorySelectTemplateRef.node = null;
  const frag = document.createDocumentFragment();
  const orderedEntries = sortMatchEntries(
    matches.map((match, index) => ({ match, index })),
    sortBy
  );

  orderedEntries.forEach(({ match, index }) => {
    const isNear = match.tier === "Near Match";
    const isDirectVariance = match.tier === "Direct Match" && Number(match.delta || 0) >= 0.005;
    let tierTagClass = "type-tag";
    if (match.tier === "Split Shipment") tierTagClass = "type-tag split";
    else if (match.tier === "Refund Match" || match.tier === "Delivery Tip" || isNear || isDirectVariance) tierTagClass = "type-tag refund";
    else if (match.tier === "Manual Match") tierTagClass = "type-tag synced";

    const fallbackCatId = match.transactions[0]?.categoryId || null;
    const preferredCatTarget =
      match.selectedCategoryId === ""
        ? null
        : match.selectedCategoryId || match.categoryId;
    const matchedCat =
      preferredCatTarget === null
        ? null
        : findMatchingCategory(availableCategories, preferredCatTarget, fallbackCatId);
    if (matchedCat) {
      match.selectedCategoryId = matchedCat.id;
      match.selectedCategoryName = matchedCat.name;
    } else if (availableCategories.length > 0 && match.selectedCategoryId === undefined) {
      match.selectedCategoryId = null;
      match.selectedCategoryName = "";
    }

    const order = match.order;
    const merchantName = order.merchantName || "Retail";
    const safeUrl = safeHttpUrl(order.orderUrl);
    const orderDateIso = order.orderDate ? order.orderDate.toISOString().split("T")[0] : "";
    const orderDateMmDd = formatMonthDay(orderDateIso);
    const grandTotal = resolveOrderGrandTotal(order);

    const tr = document.createElement("tr");
    tr.dataset.index = String(index);
    tr.dataset.search = `${merchantName} ${order.orderId} ${orderDateIso} ${grandTotal ?? ""} ${match.transactions.map(t => t.absAmount).join(" ")} ${order.items.map(i => i.name || i.title).join(" ")} ${matchedCat?.name || match.categoryId}`.toLowerCase();

    const isSyncedRow = match.syncState === "synced" || match.syncState === "split";
    const isFailedRow = match.syncState === "failed";
    const chargeTotal = (match.transactions || []).reduce(
      (sum, t) => sum + Math.abs(Number(t?.absAmount ?? t?.amount ?? 0) || 0),
      0
    );
    tr.dataset.reviewState = isSyncedRow ? "synced" : (isNear || isDirectVariance) ? "review" : "ready";
    tr.dataset.chargeTotal = String(chargeTotal);

    // Col 1: Checkbox
    const tdCheck = document.createElement("td");
    tdCheck.className = "th-check";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.className = "match-checkbox";
    cb.dataset.index = String(index);
    cb.dataset.near = isNear ? "1" : "0";
    if (isSyncedRow) {
      cb.checked = false;
      cb.disabled = true;
    } else {
      const riskyVariance = isDirectVariance && (Number(match.delta) >= 0.02 || Math.abs(Number(match.dayDiff)) > 7);
      cb.checked = typeof match.checked === "boolean" ? match.checked : (!isNear && !riskyVariance);
    }
    cb.setAttribute("aria-label", `Select match for ${merchantName} order`);
    tdCheck.appendChild(cb);

    // Col 2: Monarch Charge (price links directly to Monarch transaction; MM-DD date)
    const tdCharge = document.createElement("td");
    tdCharge.className = "tabular charge-cell";
    match.transactions.forEach((t, i) => {
      const entryDiv = document.createElement("div");
      entryDiv.className = i > 0 ? "charge-entry charge-entry-split" : "charge-entry";
      const signedPrice = `${t.isCredit ? "+" : "-"}$${t.absAmount.toFixed(2)}`;
      if (t.id) {
        entryDiv.appendChild(
          createExtLink(
            `https://app.monarch.com/transactions/${encodeURIComponent(t.id)}`,
            `${signedPrice} ↗`,
            "charge-amount charge-link",
            "Open transaction in Monarch"
          )
        );
      } else {
        const amtSpan = document.createElement("span");
        amtSpan.className = "charge-amount";
        amtSpan.textContent = signedPrice;
        entryDiv.appendChild(amtSpan);
      }

      const mmDd = formatMonthDay(t.date);
      if (mmDd) {
        const dateDiv = document.createElement("div");
        dateDiv.className = "charge-date";
        dateDiv.textContent = mmDd;
        entryDiv.appendChild(dateDiv);
      }
      tdCharge.appendChild(entryDiv);
    });

    // Col 3: Receipt / Order (laser-aligned grand total over MM-DD date beside Monarch Charge)
    const tdOrder = document.createElement("td");
    tdOrder.className = "tabular order-cmp-cell";
    const gtAmt = document.createElement("div");
    gtAmt.className = "order-cmp-amount";
    gtAmt.textContent = grandTotal !== null ? formatMoney(grandTotal) : "—";
    tdOrder.appendChild(gtAmt);
    if (orderDateMmDd) {
      const gtDate = document.createElement("div");
      gtDate.className = "order-cmp-date";
      gtDate.textContent = orderDateMmDd;
      tdOrder.appendChild(gtDate);
    }

    // Col 4: Diff (price delta over date delta so exact vs near matches scan vertically)
    const tdDiff = document.createElement("td");
    tdDiff.className = "tabular diff-cell";
    const { txTotal, refTotal, priceDiff, dateDiffDays } = computeMatchDiffMetrics(match, order, grandTotal);
    const tipParts = [];
    const priceDiffDiv = document.createElement("div");
    priceDiffDiv.className = "diff-amount";
    if (priceDiff === null) {
      priceDiffDiv.textContent = "—";
    } else if (Math.abs(priceDiff) < 0.005) {
      priceDiffDiv.className = "diff-amount is-exact";
      priceDiffDiv.textContent = "$0.00";
      tipParts.push(`Exact amount match (${formatMoney(txTotal)} vs ${formatMoney(refTotal)})`);
    } else {
      const sign = priceDiff > 0 ? "+" : "-";
      priceDiffDiv.className = "diff-amount is-warn";
      priceDiffDiv.textContent = `${sign}${formatMoney(Math.abs(priceDiff))}`;
      tipParts.push(`Monarch ${formatMoney(txTotal)} vs receipt ${formatMoney(refTotal)} (${sign}${formatMoney(Math.abs(priceDiff))})`);
    }
    tdDiff.appendChild(priceDiffDiv);

    const dateDiffDiv = document.createElement("div");
    dateDiffDiv.className = "diff-days";
    if (dateDiffDays === null) {
      dateDiffDiv.textContent = "—";
    } else if (dateDiffDays === 0) {
      dateDiffDiv.className = "diff-days is-exact";
      dateDiffDiv.textContent = "0d";
      tipParts.push("Same day");
    } else {
      const sign = dateDiffDays > 0 ? "+" : "";
      if (Math.abs(dateDiffDays) > 7) dateDiffDiv.className = "diff-days is-warn";
      dateDiffDiv.textContent = `${sign}${dateDiffDays}d`;
      tipParts.push(
        dateDiffDays > 0
          ? `Posted ${dateDiffDays} ${dateDiffDays === 1 ? "day" : "days"} after order`
          : `Posted ${Math.abs(dateDiffDays)} ${Math.abs(dateDiffDays) === 1 ? "day" : "days"} before order`
      );
    }
    tdDiff.appendChild(dateDiffDiv);
    if (tipParts.length > 0) tdDiff.title = tipParts.join(" · ");

    // Col 5: Details (store badge link, tax/tip/gift breakdown, masked card, numbered items, Splits & note)
    const tdDetails = document.createElement("td");
    tdDetails.className = "order-cell details-cell";

    const headerLine = document.createElement("div");
    headerLine.className = "order-cell-header";

    if (safeUrl) {
      headerLine.appendChild(
        createExtLink(safeUrl, `${merchantName} ↗`, "merchant-badge merchant-link", `Open ${merchantName} order`)
      );
    } else {
      const badge = document.createElement("span");
      badge.className = "merchant-badge";
      badge.textContent = merchantName;
      headerLine.appendChild(badge);
    }

    const appendMetaSep = () => {
      if (headerLine.childNodes.length === 0) return;
      const sep = document.createElement("span");
      sep.className = "order-meta-sep";
      sep.setAttribute("aria-hidden", "true");
      sep.textContent = "·";
      headerLine.appendChild(sep);
    };

    const totalsEl = buildOrderSummaryTotalsEl(order, { inline: true, includeGrandTotal: false });
    if (totalsEl) {
      appendMetaSep();
      headerLine.appendChild(totalsEl);
    }

    if (order.paymentMethod?.last4) {
      appendMetaSep();
      const cardSpan = document.createElement("span");
      cardSpan.className = "order-meta-card tabular";
      const brand = order.paymentMethod.cardBrand ? `${order.paymentMethod.cardBrand} ` : "";
      cardSpan.textContent = `${brand}••${order.paymentMethod.last4}`;
      headerLine.appendChild(cardSpan);
    }

    tdDetails.appendChild(headerLine);

    // Numbered item list (full titles preserved in DOM; no item count footer)
    const realItems = (order.items || []).filter(it => !isSyntheticOrderStubItem(it, order));
    if (realItems.length > 0) {
      const previewList = document.createElement("ol");
      previewList.className = "order-items-preview";
      realItems.forEach((it, itemIdx) => {
        const row = document.createElement("li");
        row.className = "order-preview-item";

        const numSpan = document.createElement("span");
        numSpan.className = "order-preview-item-num tabular";
        numSpan.setAttribute("aria-hidden", "true");
        numSpan.textContent = `${itemIdx + 1}.`;
        row.appendChild(numSpan);

        const nameSpan = document.createElement("span");
        nameSpan.className = "order-preview-item-name";
        const qtyPrefix = Number(it.quantity || 1) > 1 ? `${it.quantity}× ` : "";
        nameSpan.textContent = `${qtyPrefix}${it.name || it.title}`;
        row.appendChild(nameSpan);

        const unitVal = it.unitPrice !== null ? it.unitPrice : it.price;
        if (unitVal !== null && Number.isFinite(unitVal)) {
          const lineAmt = Number(it.quantity || 1) > 1 ? unitVal * Number(it.quantity || 1) : unitVal;
          const priceSpan = document.createElement("span");
          priceSpan.className = "order-preview-item-price tabular";
          priceSpan.textContent = formatMoney(lineAmt);
          row.appendChild(priceSpan);
        }

        previewList.appendChild(row);
      });
      tdDetails.appendChild(previewList);
    }

    const itemsBtn = document.createElement("button");
    itemsBtn.type = "button";
    itemsBtn.className = "row-expand-btn items-count";
    itemsBtn.dataset.index = String(index);
    itemsBtn.setAttribute("aria-expanded", "false");
    itemsBtn.setAttribute("aria-controls", `drawer-${index}`);
    const chevron = document.createElement("span");
    chevron.className = "chevron-toggle";
    chevron.setAttribute("aria-hidden", "true");
    chevron.textContent = "›";
    const btnText = document.createElement("span");
    btnText.textContent = "Splits & note";
    itemsBtn.append(chevron, btnText);
    tdDetails.appendChild(itemsBtn);

    if (isNear && match.reason) {
      const nearSpan = document.createElement("span");
      nearSpan.className = "near-reason";
      nearSpan.textContent = match.reason;
      tdDetails.appendChild(nearSpan);
    }

    // Col 4: Match type (Synced/Split/Failed states preserved across re-renders; Near Match renders tooltip trigger)
    const tdStatus = document.createElement("td");
    tdStatus.id = `status-cell-${index}`;
    if (isSyncedRow && match.transactions[0]) {
      const badgeSpan = document.createElement("span");
      badgeSpan.className = "type-tag synced";
      badgeSpan.textContent = match.syncState === "split" ? "Split" : "Synced";
      const txUrl = `https://app.monarch.com/transactions/${encodeURIComponent(match.transactions[0].id)}`;
      const viewLink = createExtLink(txUrl, "View ↗", "view-link", "Open in Monarch");
      tdStatus.append(badgeSpan, document.createTextNode(" "), viewLink);
    } else if (isFailedRow) {
      const failBtn = createReasonTooltipTrigger({
        label: "Failed",
        className: "type-tag failed",
        tooltipTitle: "Why sync to Monarch failed",
        tooltipBody: match.syncError || "Sync to Monarch failed.",
        ariaLabel: `Failed — why sync failed for order ${order.orderId}`,
      });
      tdStatus.appendChild(failBtn);
    } else if (isNear) {
      const nearDetail =
        match.failureDetails ||
        match.reason ||
        "Exact match skipped because amount or date fell outside your automatic match thresholds.";
      const nearBadgeBtn = createReasonTooltipTrigger({
        label: match.tier,
        className: tierTagClass,
        tooltipTitle: "Why exact match failed",
        tooltipBody: nearDetail,
        ariaLabel: `${match.tier} — why exact match failed for order ${order.orderId}`,
      });
      tdStatus.appendChild(nearBadgeBtn);
    } else if (isDirectVariance) {
      const deltaNum = Number(match.delta || 0);
      const txAmt = match.transactions?.[0]?.absAmount;
      const recAmt = match.matchedAmount ?? grandTotal;
      const sDelta = match.signedDelta != null && match.signedDelta !== 0 ? Number(match.signedDelta) : (txAmt - recAmt);
      const fallbackExplain =
        txAmt != null && recAmt != null
          ? `Bank charged $${Number(txAmt).toFixed(2)} vs receipt $${Number(recAmt).toFixed(2)} (${sDelta >= 0 ? "+" : "-"}$${deltaNum.toFixed(2)}). Matched within tolerance — verify item before applying.`
          : `Amount differs by ±$${deltaNum.toFixed(2)} within your tolerance. Verify item before applying.`;
      const varBtn = createReasonTooltipTrigger({
        label: `Variance (±$${deltaNum.toFixed(2)})`,
        className: tierTagClass,
        tooltipTitle: "Why it matched despite cent difference",
        tooltipBody: match.failureDetails || match.reason || fallbackExplain,
        ariaLabel: `Variance match (±$${deltaNum.toFixed(2)}) for order ${order.orderId} — view reason`,
      });
      tdStatus.appendChild(varBtn);
    } else {
      const tagSpan = document.createElement("span");
      tagSpan.className = tierTagClass;
      tagSpan.textContent = match.tier;
      tdStatus.appendChild(tagSpan);
    }

    // Col 5: Category
    const tdCat = document.createElement("td");
    const catSel = buildCategorySelect(
      availableCategories,
      categorySelectTemplateRef,
      matchedCat?.id || null,
      match.categoryId || "Shopping",
      "category-select",
      `Category for order ${order.orderId}`
    );
    catSel.dataset.matchIndex = String(index);
    tdCat.appendChild(catSel);

    tr.append(tdCheck, tdCharge, tdOrder, tdDiff, tdDetails, tdStatus, tdCat);

    // Empty lazy Line-Item Drawer Row (populated on first expand)
    const drawerTr = document.createElement("tr");
    drawerTr.id = `drawer-${index}`;
    drawerTr.className = "drawer-row";
    drawerTr.hidden = true;

    frag.append(tr, drawerTr);
  });

  matchesTbody.replaceChildren(frag);
  syncReviewFilterBar(matchesTbody);
}

export function getActiveReviewFilter() {
  if (typeof document === "undefined") return "all";
  const active = document.querySelector?.('.review-pill[aria-pressed="true"]');
  return active?.dataset?.reviewFilter || "all";
}

export function syncReviewFilterBar(matchesTbody) {
  if (typeof document === "undefined") return;
  const bar = document.getElementById?.("review-bar");
  if (!bar || !matchesTbody?.querySelectorAll) return;
  const rows = Array.from(matchesTbody.querySelectorAll("tr[data-search]"));
  const counts = { all: rows.length, ready: 0, review: 0, synced: 0 };
  let selCount = 0;
  let selTotal = 0;
  for (const r of rows) {
    const st = r.dataset?.reviewState || "ready";
    if (st in counts) counts[st] += 1;
    const cb = !r.hidden ? r.querySelector?.("input.match-checkbox:not(:disabled)") : null;
    if (cb?.checked) {
      selCount += 1;
      selTotal += Number(r.dataset?.chargeTotal || 0);
    }
  }
  const labelMap = { all: "All", ready: "Ready", review: "Needs review", synced: "Synced" };
  bar.querySelectorAll?.(".review-pill")?.forEach((btn) => {
    const key = btn.dataset?.reviewFilter || "all";
    btn.textContent = `${labelMap[key] || key} (${counts[key] ?? 0})`;
    if (!btn.dataset.mwBound) {
      btn.dataset.mwBound = "1";
      btn.addEventListener("click", () => {
        bar.querySelectorAll(".review-pill").forEach((b) =>
          b.setAttribute("aria-pressed", b === btn ? "true" : "false")
        );
        document.getElementById("search-input")?.dispatchEvent?.(new Event("input", { bubbles: true }));
      });
    }
  });
  const sumEl = document.getElementById("review-summary");
  if (sumEl) {
    sumEl.textContent = `${selCount} selected · $${selTotal.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }
}
