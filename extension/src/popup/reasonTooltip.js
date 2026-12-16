/**
 * Accessible Top-Layer Reason Tooltip / Toggletip Controller for Milkweed.
 *
 * Uses a single native Top-Layer `[popover="manual"]` (`role="tooltip"`) overlay
 * positioned with viewport collision flipping so tooltips inside scrolling tables
 * (`.table-wrapper`) and drawers (`.unmatched-list`) are never clipped by `overflow: auto`.
 *
 * Complies with WCAG 1.4.13 (Dismissible via Escape without moving focus, Hoverable
 * over tooltip content, Persistent while hovered/focused or click-pinned) and WCAG 3.2.1.
 */

const TOOLTIP_ID = "milkweed-reason-tooltip";
const HOVER_OPEN_DELAY_MS = 120;
const HOVER_CLOSE_DELAY_MS = 140;

let controllerInitialized = false;
let activeTrigger = null;
let pinnedByClick = false;
let openTimer = null;
let closeTimer = null;
let pointerInsideTooltip = false;

export function explainSyncFailureReason(err, orderId = "") {
  const raw = String(err?.message || err || "Unknown update error").trim();
  const orderPrefix = orderId ? `Order #${orderId}: ` : "";

  if (/\b429\b|rate.?limit|too many requests|monarch busy/i.test(raw)) {
    return `${orderPrefix}Monarch rate-limited requests (429). Click Retry above.`;
  }
  if (/\b(401|403)\b|unauthorized|forbidden|csrf|token|auth|sign-in/i.test(raw)) {
    return `${orderPrefix}Monarch rejected authentication. Click Reconnect & retry above.`;
  }
  if (/timeout|network|failed to fetch|load failed/i.test(raw)) {
    return `${orderPrefix}Network error reaching Monarch. Click Apply matches to retry.`;
  }
  if (/split/i.test(raw)) {
    return `${orderPrefix}Monarch rejected the itemized transaction split. Try Single category.`;
  }
  return `${orderPrefix}${raw}`;
}

export function createReasonTooltipTrigger({
  label,
  className = "type-tag",
  tooltipTitle = "Why match failed",
  tooltipBody = "",
  ariaLabel = "",
}) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = `${className} has-reason-tooltip`.trim();
  btn.dataset.tooltipTitle = String(tooltipTitle || "Why match failed");
  btn.dataset.tooltipBody = String(tooltipBody || "");
  btn.setAttribute("aria-expanded", "false");
  if (ariaLabel) {
    btn.setAttribute("aria-label", ariaLabel);
  }

  const textSpan = document.createElement("span");
  textSpan.textContent = label;

  const glyphSpan = document.createElement("span");
  glyphSpan.className = "reason-info-glyph";
  glyphSpan.setAttribute("aria-hidden", "true");
  glyphSpan.textContent = "?";

  btn.append(textSpan, glyphSpan);
  return btn;
}

function ensureTooltipElement() {
  if (typeof document === "undefined" || !document.body) return null;
  let el = document.getElementById(TOOLTIP_ID);
  if (el) return el;

  el = document.createElement("div");
  el.id = TOOLTIP_ID;
  el.className = "reason-tooltip-popover";
  // Use setAttribute("popover", "manual") rather than IDL property or "hint"
  // (Safari ignores "hint", and manual gives explicit WCAG 1.4.13 hoverable persistence).
  el.setAttribute("popover", "manual");
  el.setAttribute("role", "tooltip");
  el.hidden = true;

  const titleEl = document.createElement("div");
  titleEl.className = "reason-tooltip-title";
  const bodyEl = document.createElement("div");
  bodyEl.className = "reason-tooltip-body";
  el.append(titleEl, bodyEl);

  el.addEventListener("mouseenter", () => {
    pointerInsideTooltip = true;
    clearCloseTimer();
  });

  el.addEventListener("mouseleave", () => {
    pointerInsideTooltip = false;
    if (!pinnedByClick) {
      scheduleHide();
    }
  });

  // Sync aria-expanded from the popover's toggle event (source of truth across Top-Layer open/close)
  el.addEventListener("toggle", (ev) => {
    if (activeTrigger) {
      activeTrigger.setAttribute("aria-expanded", ev.newState === "open" ? "true" : "false");
    }
  });

  document.body.appendChild(el);
  return el;
}

function clearOpenTimer() {
  if (openTimer) {
    clearTimeout(openTimer);
    openTimer = null;
  }
}

function clearCloseTimer() {
  if (closeTimer) {
    clearTimeout(closeTimer);
    closeTimer = null;
  }
}

function isTooltipVisible(el) {
  return Boolean(el && !el.hidden);
}

function positionTooltipViewportAware(triggerEl, tooltipEl) {
  if (!triggerEl || !tooltipEl || typeof window === "undefined") return;
  const rect = triggerEl.getBoundingClientRect();
  const tipW = tooltipEl.offsetWidth || 300;
  const tipH = tooltipEl.offsetHeight || 88;
  const gap = 8;
  const edgeMargin = 10;

  let left = rect.left + rect.width / 2 - tipW / 2;
  if (left < edgeMargin) left = edgeMargin;
  if (left + tipW > window.innerWidth - edgeMargin) {
    left = Math.max(edgeMargin, window.innerWidth - tipW - edgeMargin);
  }

  // Prefer placing above trigger; flip below if insufficient space at top
  let top = rect.top - tipH - gap;
  let placement = "top";
  if (top < edgeMargin || (rect.top < tipH + gap && rect.bottom + gap + tipH <= window.innerHeight)) {
    top = Math.min(window.innerHeight - tipH - edgeMargin, rect.bottom + gap);
    placement = "bottom";
  }

  tooltipEl.dataset.placement = placement;
  tooltipEl.style.left = `${Math.round(left)}px`;
  tooltipEl.style.top = `${Math.round(Math.max(edgeMargin, top))}px`;
}

export function showReasonTooltipForTrigger(triggerEl, { pin = false } = {}) {
  if (!triggerEl || !triggerEl.dataset?.tooltipBody) return;
  const tooltipEl = ensureTooltipElement();
  if (!tooltipEl) return;

  clearOpenTimer();
  clearCloseTimer();

  if (activeTrigger && activeTrigger !== triggerEl) {
    activeTrigger.removeAttribute("aria-describedby");
    activeTrigger.setAttribute("aria-expanded", "false");
  }

  activeTrigger = triggerEl;
  if (pin) pinnedByClick = true;

  const titleEl = tooltipEl.querySelector(".reason-tooltip-title");
  const bodyEl = tooltipEl.querySelector(".reason-tooltip-body");
  if (titleEl) titleEl.textContent = triggerEl.dataset.tooltipTitle || "Why match failed";
  if (bodyEl) bodyEl.textContent = triggerEl.dataset.tooltipBody || "";

  tooltipEl.hidden = false;
  if (typeof tooltipEl.showPopover === "function") {
    try {
      tooltipEl.showPopover();
    } catch (_) {
      // Already open in top layer
    }
  }

  triggerEl.setAttribute("aria-describedby", TOOLTIP_ID);
  triggerEl.setAttribute("aria-expanded", "true");
  positionTooltipViewportAware(triggerEl, tooltipEl);
}

export function hideReasonTooltip() {
  clearOpenTimer();
  clearCloseTimer();
  pinnedByClick = false;
  pointerInsideTooltip = false;

  if (activeTrigger) {
    activeTrigger.removeAttribute("aria-describedby");
    activeTrigger.setAttribute("aria-expanded", "false");
    activeTrigger = null;
  }

  const tooltipEl = typeof document !== "undefined" ? document.getElementById(TOOLTIP_ID) : null;
  if (!tooltipEl) return;
  if (typeof tooltipEl.hidePopover === "function") {
    try {
      tooltipEl.hidePopover();
    } catch (_) {
      // Already hidden
    }
  }
  tooltipEl.hidden = true;
}

function scheduleHide() {
  clearCloseTimer();
  closeTimer = setTimeout(() => {
    if (!pointerInsideTooltip && !pinnedByClick) {
      hideReasonTooltip();
    }
  }, HOVER_CLOSE_DELAY_MS);
}

export function initReasonTooltipController() {
  if (controllerInitialized || typeof document === "undefined") return;
  controllerInitialized = true;

  const findTrigger = (target) => target?.closest?.("[data-tooltip-body]") || null;

  document.addEventListener("mouseover", (e) => {
    if (pinnedByClick) return;
    const trigger = findTrigger(e.target);
    if (!trigger) return;
    clearCloseTimer();
    if (activeTrigger === trigger) return;
    clearOpenTimer();
    const tooltipEl = document.getElementById(TOOLTIP_ID);
    // 0ms delay when moving directly between triggers while a tooltip is already open
    const delay = isTooltipVisible(tooltipEl) ? 0 : HOVER_OPEN_DELAY_MS;
    if (delay === 0) {
      pinnedByClick = false;
      showReasonTooltipForTrigger(trigger, { pin: false });
    } else {
      openTimer = setTimeout(() => {
        if (pinnedByClick) return;
        showReasonTooltipForTrigger(trigger, { pin: false });
      }, delay);
    }
  });

  document.addEventListener("mouseout", (e) => {
    const trigger = findTrigger(e.target);
    if (!trigger) return;
    if (trigger.contains(e.relatedTarget)) return;
    clearOpenTimer();
    if (activeTrigger === trigger && !pinnedByClick) {
      scheduleHide();
    }
  });

  document.addEventListener("focusin", (e) => {
    const trigger = findTrigger(e.target);
    if (!trigger) return;
    showReasonTooltipForTrigger(trigger, { pin: false });
  });

  document.addEventListener("focusout", (e) => {
    const trigger = findTrigger(e.target);
    if (!trigger) return;
    if (activeTrigger === trigger && !pinnedByClick) {
      scheduleHide();
    }
  });

  document.addEventListener("click", (e) => {
    const tooltipEl = document.getElementById(TOOLTIP_ID);
    if (tooltipEl && tooltipEl.contains(e.target)) return;

    const trigger = findTrigger(e.target);
    if (trigger) {
      e.stopPropagation();
      if (activeTrigger === trigger && pinnedByClick && isTooltipVisible(tooltipEl)) {
        hideReasonTooltip();
      } else {
        showReasonTooltipForTrigger(trigger, { pin: true });
      }
      return;
    }

    if (isTooltipVisible(tooltipEl)) {
      hideReasonTooltip();
    }
  });

  // Capture Escape first so dismissing an open tooltip does not close the active subpage or move focus
  document.addEventListener(
    "keydown",
    (e) => {
      if (e.key !== "Escape") return;
      const tooltipEl = document.getElementById(TOOLTIP_ID);
      if (isTooltipVisible(tooltipEl)) {
        e.preventDefault();
        e.stopPropagation();
        hideReasonTooltip();
      }
    },
    true
  );

  // Reposition or dismiss cleanly on scroll / resize
  window.addEventListener(
    "scroll",
    () => {
      const tooltipEl = document.getElementById(TOOLTIP_ID);
      if (!isTooltipVisible(tooltipEl) || !activeTrigger) return;
      if (!activeTrigger.isConnected) {
        hideReasonTooltip();
        return;
      }
      const rect = activeTrigger.getBoundingClientRect();
      if (
        (rect.width === 0 && rect.height === 0) ||
        rect.bottom < 0 ||
        rect.top > window.innerHeight ||
        rect.right < 0 ||
        rect.left > window.innerWidth
      ) {
        hideReasonTooltip();
        return;
      }
      const clipAncestor = activeTrigger.closest?.(".table-wrapper, .unmatched-list");
      if (clipAncestor) {
        const clipRect = clipAncestor.getBoundingClientRect();
        if (rect.bottom < clipRect.top || rect.top > clipRect.bottom) {
          hideReasonTooltip();
          return;
        }
      }
      positionTooltipViewportAware(activeTrigger, tooltipEl);
    },
    true
  );

  window.addEventListener("resize", () => {
    const tooltipEl = document.getElementById(TOOLTIP_ID);
    if (isTooltipVisible(tooltipEl) && activeTrigger?.isConnected) {
      positionTooltipViewportAware(activeTrigger, tooltipEl);
    }
  });
}
