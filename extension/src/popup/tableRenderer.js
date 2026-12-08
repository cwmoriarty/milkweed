/**
 * DOM-safe, lazy-rendered matches table and line-item split drawer for Milkweed.
 * Uses document.createElement / replaceChildren (zero innerHTML) and clones a single
 * cached category <select> template per render for fast multi-year tables.
 */

import { mergeReceiptNoteWithExisting } from "../clients/monarchUtils.js";
import { findMatchingCategory, buildSplitsForOrder, inferItemCategory } from "../engine/matcher.js";
import { safeHttpUrl, createExtLink, buildCategorySelect } from "./helpers.js";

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
    primaryTx &&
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

  const td = document.createElement("td");
  td.colSpan = 5;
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

      if (canItemSplit) {
        const splitObj = previewSplits[itemIdx];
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

  const noteSec = document.createElement("div");
  noteSec.className = "drawer-note-section";
  const noteLabel = document.createElement("label");
  noteLabel.className = "drawer-note-label";
  noteLabel.htmlFor = `note-input-${index}`;
  noteLabel.textContent = "Monarch note (editable — preserves existing notes):";
  const noteTextarea = document.createElement("textarea");
  noteTextarea.id = `note-input-${index}`;
  noteTextarea.className = "drawer-note-input";
  noteTextarea.rows = 3;
  noteTextarea.dataset.matchIndex = String(index);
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

function buildOrderSummaryTotalsEl(order) {
  const grandTotal = resolveOrderGrandTotal(order);
  const parts = [];

  if (grandTotal !== null) {
    const gt = document.createElement("span");
    gt.className = "order-grand-total";
    gt.textContent = `Grand total ${formatMoney(grandTotal)}`;
    parts.push(gt);
  }

  if (
    order.subtotal !== null &&
    order.subtotal > 0 &&
    (grandTotal === null || Math.abs(order.subtotal - grandTotal) >= 0.01)
  ) {
    const sp = document.createElement("span");
    sp.className = "order-summary-chip";
    sp.textContent = `Subtotal ${formatMoney(order.subtotal)}`;
    parts.push(sp);
  }

  if (order.tax !== null && order.tax > 0) {
    const tx = document.createElement("span");
    tx.className = "order-summary-chip";
    tx.textContent = `Tax ${formatMoney(order.tax)}`;
    parts.push(tx);
  }

  if (order.shipping !== null && order.shipping > 0) {
    const sh = document.createElement("span");
    sh.className = "order-summary-chip";
    sh.textContent = `Shipping ${formatMoney(order.shipping)}`;
    parts.push(sh);
  }

  if (order.tip !== null && order.tip > 0) {
    const tp = document.createElement("span");
    tp.className = "order-summary-chip";
    tp.textContent = `Tip ${formatMoney(order.tip)}`;
    parts.push(tp);
  }

  if (order.giftCardAmount !== null && order.giftCardAmount > 0) {
    const gc = document.createElement("span");
    gc.className = "order-summary-chip order-summary-deduction";
    gc.textContent = `Gift card -${formatMoney(order.giftCardAmount)}`;
    parts.push(gc);
  }

  if (
    order.netChargedAmount !== null &&
    order.netChargedAmount > 0 &&
    grandTotal !== null &&
    Math.abs(order.netChargedAmount - grandTotal) >= 0.01
  ) {
    const net = document.createElement("span");
    net.className = "order-summary-chip order-net-charged";
    net.textContent = `Net charged ${formatMoney(order.netChargedAmount)}`;
    parts.push(net);
  }

  if (order.refundAmount !== null && order.refundAmount > 0) {
    const rf = document.createElement("span");
    rf.className = "order-summary-chip order-summary-refund";
    rf.textContent = `Refund ${formatMoney(order.refundAmount)}`;
    parts.push(rf);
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
        ? `${order.shipments.length} shipments (${amts.join(" + ")})`
        : `${order.shipments.length} shipments`;
    parts.push(sh);
  }

  if (parts.length === 0) return null;

  const wrap = document.createElement("div");
  wrap.className = "order-summary-totals tabular";
  parts.forEach((el, idx) => {
    if (idx > 0) {
      const sep = document.createElement("span");
      sep.className = "order-meta-sep";
      sep.setAttribute("aria-hidden", "true");
      sep.textContent = "·";
      wrap.appendChild(sep);
    }
    wrap.appendChild(el);
  });
  return wrap;
}

export function renderMatchesRows(matchesTbody, matches, ctx) {
  const { availableCategories, categorySelectTemplateRef } = ctx;
  categorySelectTemplateRef.node = null;
  const frag = document.createDocumentFragment();

  matches.forEach((match, index) => {
    const isNear = match.tier === "Near Match";
    let tierTagClass = "type-tag";
    if (match.tier === "Split Shipment") tierTagClass = "type-tag split";
    else if (match.tier === "Refund Match" || match.tier === "Delivery Tip" || isNear) tierTagClass = "type-tag refund";
    else if (match.tier === "Manual Match") tierTagClass = "type-tag synced";

    const fallbackCatId = match.transactions[0]?.categoryId || null;
    const matchedCat = findMatchingCategory(availableCategories, match.categoryId, fallbackCatId);
    if (matchedCat) {
      match.selectedCategoryId = matchedCat.id;
      match.selectedCategoryName = matchedCat.name;
    }

    const order = match.order;
    const merchantName = order.merchantName || "Retail";
    const safeUrl = safeHttpUrl(order.orderUrl);
    const orderIdText = `#${order.orderId}`;
    const orderDateIso = order.orderDate ? order.orderDate.toISOString().split("T")[0] : "";
    const grandTotal = resolveOrderGrandTotal(order);

    const tr = document.createElement("tr");
    tr.dataset.index = String(index);
    tr.dataset.search = `${merchantName} ${order.orderId} ${orderDateIso} ${grandTotal ?? ""} ${match.transactions.map(t => t.absAmount).join(" ")} ${order.items.map(i => i.name || i.title).join(" ")} ${matchedCat?.name || match.categoryId}`.toLowerCase();

    // Col 1: Checkbox
    const tdCheck = document.createElement("td");
    tdCheck.className = "th-check";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.className = "match-checkbox";
    cb.dataset.index = String(index);
    cb.dataset.near = isNear ? "1" : "0";
    cb.checked = !isNear;
    cb.setAttribute("aria-label", `Select match for order ${order.orderId}`);
    tdCheck.appendChild(cb);

    // Col 2: Bank charge
    const tdCharge = document.createElement("td");
    tdCharge.className = "tabular charge-cell";
    const amtSpan = document.createElement("span");
    amtSpan.className = "charge-amount";
    match.transactions.forEach((t, i) => {
      if (i > 0) amtSpan.appendChild(document.createElement("br"));
      amtSpan.appendChild(document.createTextNode(`${t.isCredit ? "+" : "-"}$${t.absAmount.toFixed(2)}`));
    });
    tdCharge.appendChild(amtSpan);
    tdCharge.appendChild(document.createElement("br"));

    const dateSpan = document.createElement("span");
    dateSpan.className = "charge-date";
    const dates = match.transactions.map(t => (t.date ? t.date.toISOString().split("T")[0] : "")).filter(Boolean);
    dates.forEach((d, i) => {
      if (i > 0) dateSpan.appendChild(document.createElement("br"));
      dateSpan.appendChild(document.createTextNode(d));
    });
    tdCharge.appendChild(dateSpan);

    const firstTxId = match.transactions[0]?.id;
    if (firstTxId) {
      tdCharge.appendChild(document.createElement("br"));
      tdCharge.appendChild(
        createExtLink(
          `https://app.monarch.com/transactions?transactionId=${encodeURIComponent(firstTxId)}`,
          "Monarch ↗",
          "inline-ext-link",
          "Inspect charge in Monarch"
        )
      );
    }

    // Col 3: Receipt / Order (header + order summary details incl. Grand Total + inline item preview)
    const tdOrder = document.createElement("td");
    tdOrder.className = "order-cell";

    const headerLine = document.createElement("div");
    headerLine.className = "order-cell-header";

    const expandBtn = document.createElement("button");
    expandBtn.type = "button";
    expandBtn.className = "row-expand-btn";
    expandBtn.dataset.index = String(index);
    expandBtn.setAttribute("aria-expanded", "false");
    expandBtn.setAttribute("aria-controls", `drawer-${index}`);
    expandBtn.title = "Toggle itemized splits and Monarch note";
    const chevron = document.createElement("span");
    chevron.className = "chevron-toggle";
    chevron.setAttribute("aria-hidden", "true");
    chevron.textContent = "›";
    const badge = document.createElement("span");
    badge.className = "merchant-badge";
    badge.textContent = merchantName;
    expandBtn.append(chevron, badge);
    headerLine.appendChild(expandBtn);

    if (safeUrl) {
      headerLine.appendChild(
        createExtLink(safeUrl, `${orderIdText} ↗`, "order-link", `Open order ${orderIdText} on ${merchantName}`)
      );
    } else {
      const orderSpan = document.createElement("span");
      orderSpan.className = "order-id";
      orderSpan.textContent = orderIdText;
      headerLine.appendChild(orderSpan);
    }

    if (orderDateIso) {
      const sep = document.createElement("span");
      sep.className = "order-meta-sep";
      sep.setAttribute("aria-hidden", "true");
      sep.textContent = "·";
      const dSpan = document.createElement("span");
      dSpan.className = "order-meta-date tabular";
      dSpan.textContent = orderDateIso;
      headerLine.append(sep, dSpan);
    }

    if (order.paymentMethod?.last4) {
      const sep = document.createElement("span");
      sep.className = "order-meta-sep";
      sep.setAttribute("aria-hidden", "true");
      sep.textContent = "·";
      const cardSpan = document.createElement("span");
      cardSpan.className = "order-meta-card tabular";
      const brand = order.paymentMethod.cardBrand ? `${order.paymentMethod.cardBrand} ` : "";
      cardSpan.textContent = `${brand}••${order.paymentMethod.last4}`;
      headerLine.append(sep, cardSpan);
    }

    tdOrder.appendChild(headerLine);

    const totalsEl = buildOrderSummaryTotalsEl(order);
    if (totalsEl) {
      tdOrder.appendChild(totalsEl);
    }

    // Inline purchased item summary (up to 3 items visible directly, full titles preserved in DOM)
    const realItems = (order.items || []).filter(it => !isSyntheticOrderStubItem(it, order));
    const previewLimit = 3;
    if (realItems.length > 0) {
      const previewList = document.createElement("div");
      previewList.className = "order-items-preview";
      realItems.slice(0, previewLimit).forEach(it => {
        const row = document.createElement("div");
        row.className = "order-preview-item";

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
      tdOrder.appendChild(previewList);
    }

    const itemsBtn = document.createElement("button");
    itemsBtn.type = "button";
    itemsBtn.className = "row-expand-btn items-count";
    itemsBtn.dataset.index = String(index);
    itemsBtn.setAttribute("aria-expanded", "false");
    itemsBtn.setAttribute("aria-controls", `drawer-${index}`);
    const extraCount = realItems.length > previewLimit ? `+${realItems.length - previewLimit} more · ` : "";
    itemsBtn.textContent = `${extraCount}${order.items.length} item(s) · splits & note`;
    tdOrder.appendChild(itemsBtn);

    if (isNear && match.reason) {
      const nearSpan = document.createElement("span");
      nearSpan.className = "near-reason";
      nearSpan.textContent = match.reason;
      tdOrder.appendChild(nearSpan);
    }

    // Col 4: Match type
    const tdStatus = document.createElement("td");
    tdStatus.id = `status-cell-${index}`;
    const tagSpan = document.createElement("span");
    tagSpan.className = tierTagClass;
    tagSpan.textContent = match.tier;
    tdStatus.appendChild(tagSpan);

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

    tr.append(tdCheck, tdCharge, tdOrder, tdStatus, tdCat);

    // Empty lazy Line-Item Drawer Row (populated on first expand)
    const drawerTr = document.createElement("tr");
    drawerTr.id = `drawer-${index}`;
    drawerTr.className = "drawer-row";
    drawerTr.hidden = true;

    frag.append(tr, drawerTr);
  });

  matchesTbody.replaceChildren(frag);
}
