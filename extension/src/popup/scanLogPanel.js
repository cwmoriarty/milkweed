/**
 * Scan Output Filter & Copy Panel Controller.
 * Provides category filters (All / Retailers / Monarch / Issues), multi-term text filtering,
 * accessible toolbar roving tabindex fallback, and filtered/full clipboard copy.
 */

const CATEGORY_PATTERNS = {
  retailers: /\b(?:amazon|target|shop pay|walmart|costco|retail connector|receipts?|order cards?|order-history|payment swipe|nextData|msalHTTP)/i,
  monarch: /\b(?:monarch|fetched \d+|reconciler|matcher|pipeline|result\b)/i,
  issues: /\b(?:error|warn(?:ing)?|fail(?:ed)?|timed out|skipped|truncated|unavailable|sign-in|sign in|0 receipt|0 order|429|HTTP [45]\d\d|denied|permission|expired|missing|captcha|px_captcha|retry|cancelled|blocked)\b/i,
};

/**
 * Filter verbose scan log lines by category pill and space-separated search terms.
 * @param {string[]} lines
 * @param {{ category?: string, query?: string }} [opts]
 * @returns {string[]}
 */
export function filterScanLogLines(lines, { category = "all", query = "" } = {}) {
  const source = Array.isArray(lines) ? lines : [];
  const catRe = CATEGORY_PATTERNS[category] || null;
  const tokens = String(query || "")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

  return source.filter((raw) => {
    const line = String(raw ?? "");
    if (catRe && !catRe.test(line)) return false;
    if (tokens.length > 0) {
      const lower = line.toLowerCase();
      for (const tok of tokens) {
        if (!lower.includes(tok)) return false;
      }
    }
    return true;
  });
}

function wireToolbarRovingTabindex(toolbarEl) {
  if (!toolbarEl || (typeof HTMLElement !== "undefined" && "focusGroup" in HTMLElement.prototype)) {
    return;
  }
  const getItems = () =>
    Array.from(toolbarEl.querySelectorAll("button:not([hidden])")).filter(
      (el) => el.offsetParent !== null || el.getAttribute("aria-pressed") != null
    );

  const syncInitial = () => {
    const items = getItems();
    if (items.length === 0) return;
    const hasZero = items.some((el) => el.tabIndex === 0);
    if (!hasZero) {
      items.forEach((el, i) => {
        el.tabIndex = i === 0 ? 0 : -1;
      });
    }
  };
  syncInitial();

  toolbarEl.addEventListener("focusin", ({ target }) => {
    const items = getItems();
    if (!items.includes(target)) return;
    for (const el of items) el.tabIndex = el === target ? 0 : -1;
  });

  toolbarEl.addEventListener("keydown", (event) => {
    const items = getItems();
    const idx = items.indexOf(event.target);
    if (idx === -1 || items.length === 0) return;
    const rtl =
      typeof getComputedStyle === "function" && getComputedStyle(toolbarEl).direction === "rtl";
    let step = 0;
    if (event.key === "ArrowRight") step = rtl ? -1 : 1;
    else if (event.key === "ArrowLeft") step = rtl ? 1 : -1;
    else if (event.key === "Home") step = -idx;
    else if (event.key === "End") step = items.length - 1 - idx;
    else return;

    event.preventDefault();
    const nextIdx = (idx + step + items.length) % items.length;
    const nextEl = items[nextIdx];
    items.forEach((el) => {
      el.tabIndex = el === nextEl ? 0 : -1;
    });
    nextEl.focus();
  });
}

/**
 * Create a scan output filter & copy panel controller bound to DOM elements.
 */
export function createScanLogPanel({
  wrapEl,
  logEl,
  toolbarEl,
  filterInputEl,
  filterGroupEl,
  countEl,
  copyAllBtn,
  statusEl,
  copyFn,
  onLinesChange = null,
}) {
  let allLines = [];
  let visibleLines = [];
  let activeCategory = "all";
  let searchQuery = "";
  let statusTimer = null;
  let lastAnnouncement = "";

  const announce = (msg) => {
    if (!statusEl) return;
    clearTimeout(statusTimer);
    let finalMsg = msg;
    if (finalMsg && finalMsg === lastAnnouncement) {
      finalMsg += "\u00A0";
    }
    lastAnnouncement = msg;
    statusEl.textContent = "";
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        statusEl.textContent = finalMsg;
      });
    } else {
      statusEl.textContent = finalMsg;
    }
    statusTimer = setTimeout(() => {
      statusEl.textContent = "";
    }, 2000);
  };

  const render = ({ autoScroll = false } = {}) => {
    const isFiltered = activeCategory !== "all" || searchQuery.trim().length > 0;
    visibleLines = isFiltered
      ? filterScanLogLines(allLines, { category: activeCategory, query: searchQuery })
      : allLines.slice();

    if (logEl) {
      if (allLines.length === 0) {
        logEl.textContent = "";
      } else if (visibleLines.length === 0) {
        logEl.textContent = "No matching lines.";
      } else {
        logEl.textContent = visibleLines.join("\n");
      }
      if (autoScroll && wrapEl && !wrapEl.hidden && !isFiltered) {
        logEl.scrollTop = logEl.scrollHeight;
      }
    }

    if (countEl) {
      if (allLines.length === 0) {
        countEl.textContent = "";
      } else if (isFiltered) {
        countEl.textContent = `${visibleLines.length} / ${allLines.length}`;
      } else {
        countEl.textContent = `${allLines.length} line${allLines.length === 1 ? "" : "s"}`;
      }
    }

    if (copyAllBtn) {
      copyAllBtn.hidden = !isFiltered || allLines.length === 0;
    }

    onLinesChange?.(allLines.length > 0);
  };

  if (filterGroupEl) {
    const filterButtons = Array.from(filterGroupEl.querySelectorAll("button[data-log-filter]"));
    for (const btn of filterButtons) {
      btn.addEventListener("click", () => {
        const nextCat = btn.getAttribute("data-log-filter") || "all";
        activeCategory = nextCat;
        for (const b of filterButtons) {
          b.setAttribute("aria-pressed", String(b === btn));
        }
        render();
      });
    }
  }

  filterInputEl?.addEventListener("input", () => {
    searchQuery = filterInputEl.value || "";
    render();
  });

  filterInputEl?.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && filterInputEl.value) {
      event.preventDefault();
      filterInputEl.value = "";
      searchQuery = "";
      render();
    }
  });

  copyAllBtn?.addEventListener("click", async () => {
    const text = allLines.join("\n").trim();
    if (!text) return;
    if (typeof copyFn === "function") {
      await copyFn(copyAllBtn, text, "Copy all");
    }
    announce("Copied all output");
  });

  wireToolbarRovingTabindex(toolbarEl || filterGroupEl);

  return {
    setLines(lines, { autoScroll = true } = {}) {
      allLines = Array.isArray(lines) ? lines.map((l) => String(l ?? "")) : [];
      render({ autoScroll });
    },
    appendLine(line, { autoScroll = true } = {}) {
      allLines.push(String(line ?? ""));
      render({ autoScroll });
    },
    clear() {
      allLines = [];
      render();
    },
    hasLines() {
      return allLines.length > 0;
    },
    getCopyText() {
      return visibleLines.join("\n").trim();
    },
    getAllText() {
      return allLines.join("\n").trim();
    },
    announceCopy(ok = true) {
      announce(ok ? "Copied" : "Copy failed");
    },
  };
}
