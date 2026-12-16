/**
 * Apply & Undo synchronization actions for the Milkweed popup.
 * Extracted from popup.js to keep popup orchestration modular and testable.
 */

import { sleepMs } from "../clients/monarchUtils.js";
import { classifyMonarchError } from "../utils/monarchRecovery.js";
import { MatchTier } from "../engine/models.js";
import { buildSplitsForOrder } from "../engine/matcher.js";
import { pushUndoEntry, peekUndoEntry, popUndoEntry, replaceTopUndoEntry } from "../utils/undoStack.js";
import { logDiag } from "../utils/diag.js";
import { createExtLink, broadcastMonarchPrefMessage } from "./helpers.js";
import { createReasonTooltipTrigger, explainSyncFailureReason } from "./reasonTooltip.js";
import { recordReconciledMatches, removeReconciledTransactions } from "../engine/officialRetailSync.js";

export async function executeApplyMatches(ctx, { paced = false, skipConfirm = false } = {}) {
  const {
    browserAPI,
    monarchClient,
    getCurrentMatches,
    getAvailableCategories,
    getLearnedCategoryRules,
    elements,
    callbacks,
  } = ctx;
  const {
    tableContainerEl,
    matchesTbody,
    applyBtn,
    scanBtn,
    exportCsvBtn,
    customTagSelect,
    splitModeSelect,
    statusMessageEl,
  } = elements;
  const {
    clearStatusAction,
    setStatusBanner,
    showMonarchRecoveryBanner,
    checkUndoState,
    refreshPinBadgeCount,
    updateApplyButton,
    retryApply,
  } = callbacks;

  if (tableContainerEl?.hidden) return;
  const selectedCheckboxes = matchesTbody.querySelectorAll(
    "tr:not([hidden]) input.match-checkbox:checked:not(:disabled)"
  );
  if (selectedCheckboxes.length === 0) return;

  if (!skipConfirm && selectedCheckboxes.length > 5 && typeof confirm === "function") {
    const ok = confirm(
      `Apply updates to ${selectedCheckboxes.length} transactions in Monarch? You can revert them with Undo last sync.`
    );
    if (!ok) return;
  }

  clearStatusAction();
  applyBtn.disabled = true;
  scanBtn.disabled = true;
  exportCsvBtn.disabled = true;

  const currentMatches = getCurrentMatches();
  const availableCategories = getAvailableCategories();
  const learnedCategoryRules = getLearnedCategoryRules();
  const customTag = customTagSelect.value || null;
  const shouldSplit = splitModeSelect.value === "split";
  const interRowDelayMs = paced ? 650 : selectedCheckboxes.length > 3 ? 300 : 0;
  const backupItems = [];
  const recordedBackupTxIds = new Set();
  const recordBackupOnce = (tx, wasSplit) => {
    if (!tx || recordedBackupTxIds.has(tx.id)) return;
    recordedBackupTxIds.add(tx.id);
    backupItems.push({
      transactionId: tx.id,
      previousNotes: tx.notes || "",
      previousCategoryId: tx.categoryId || null,
      previousTags: Array.isArray(tx.tags) ? [...tx.tags] : [],
      wasSplit: Boolean(wasSplit),
    });
  };

  let appliedCount = 0;
  let failedCount = 0;
  let lastErrorMsg = "";
  let monarchRecoveryError = null;
  const reconciledRecords = [];

  try {
    for (let rowOffset = 0; rowOffset < selectedCheckboxes.length; rowOffset++) {
      const cb = selectedCheckboxes[rowOffset];
      if (rowOffset > 0 && interRowDelayMs > 0) {
        await sleepMs(interRowDelayMs);
      }
      const idx = parseInt(cb.dataset.index, 10);
      const match = currentMatches[idx];
      if (!match) continue;

      statusMessageEl.textContent = `Applying ${rowOffset + 1} of ${selectedCheckboxes.length}…`;

      try {
        let rowSplitApplied = false;

        for (const update of match.updates) {
          const tx = match.transactions.find(t => t.id === update.transactionId);
          const categoryIdToApply =
            match.selectedCategoryId === ""
              ? null
              : match.selectedCategoryId || update.categoryId;

          const canSplit =
            shouldSplit &&
            match.order.items.length > 1 &&
            match.transactions.length === 1 &&
            match.tier !== MatchTier.SPLIT_SHIPMENT &&
            match.tier !== MatchTier.DELIVERY_TIP &&
            match.tier !== MatchTier.REFUND_MATCH &&
            tx &&
            !tx.isCredit &&
            !tx.hasSplitTransactions;

          let splits = [];
          if (canSplit) {
            const fallbackCatId =
              (categoryIdToApply ? await monarchClient.resolveCategoryId(categoryIdToApply) : null) ||
              tx.categoryId ||
              null;
            splits = buildSplitsForOrder(
              match.order,
              tx,
              availableCategories,
              fallbackCatId,
              learnedCategoryRules,
              match.itemCategories
            );
          }

          const hasCustomNote = match.customNotes !== null && match.customNotes !== undefined;
          const notesToSend =
            hasCustomNote && match.updates.length === 1 ? match.customNotes : update.notes;
          const preserveExisting = !(hasCustomNote && match.updates.length === 1);

          if (canSplit && splits.length > 1) {
            await monarchClient.splitTransaction({
              transactionId: tx.id,
              splits,
            });
            tx.hasSplitTransactions = true;
            rowSplitApplied = true;
            recordBackupOnce(tx, true);
            await monarchClient.updateTransaction({
              transactionId: tx.id,
              notes: notesToSend,
              existingNotes: tx.notes || "",
              preserveExistingNotes: preserveExisting,
              syncTag: match.tier,
              customTag: customTag,
              existingTags: tx.tags,
            });
          } else {
            try {
              await monarchClient.updateTransaction({
                transactionId: update.transactionId,
                categoryId: categoryIdToApply,
                categoryName:
                  match.selectedCategoryId === ""
                    ? null
                    : match.selectedCategoryName || update.categoryId,
                notes: notesToSend,
                existingNotes: tx ? tx.notes || "" : "",
                preserveExistingNotes: preserveExisting,
                syncTag: match.tier,
                customTag: customTag,
                existingTags: tx ? tx.tags : [],
              });
              recordBackupOnce(tx, false);
            } catch (updateErr) {
              if (updateErr?.partialMutation) {
                recordBackupOnce(tx, false);
              }
              throw updateErr;
            }
          }
        }

        appliedCount++;
        match.syncState = rowSplitApplied ? "split" : "synced";
        match.syncError = null;
        reconciledRecords.push({
          order: match.order,
          transactions: match.transactions,
          tier: match.tier,
          syncState: match.syncState,
        });
        match.checked = false;
        cb.checked = false;
        cb.disabled = true;

        const statusCell = document.getElementById(`status-cell-${idx}`);
        if (statusCell && match.transactions[0]) {
          const splitLabel = rowSplitApplied ? "Split" : "Synced";
          const txUrl = `https://app.monarch.com/transactions?transactionId=${encodeURIComponent(match.transactions[0].id)}`;
          const badgeSpan = document.createElement("span");
          badgeSpan.className = "type-tag synced";
          badgeSpan.textContent = splitLabel;
          const viewLink = createExtLink(txUrl, "View ↗", "view-link", "Open in Monarch");
          statusCell.replaceChildren(badgeSpan, document.createTextNode(" "), viewLink);
        }
      } catch (e) {
        failedCount++;
        lastErrorMsg = e?.message || "Update error";
        const detailedReason = explainSyncFailureReason(e, match.order.orderId);
        match.syncState = "failed";
        match.syncError = detailedReason;
        console.error(`Failed to update Order #${match.order.orderId}:`, e);
        const statusCell = document.getElementById(`status-cell-${idx}`);
        if (statusCell) {
          const failBtn = createReasonTooltipTrigger({
            label: "Failed",
            className: "type-tag failed",
            tooltipTitle: "Why sync to Monarch failed",
            tooltipBody: detailedReason,
            ariaLabel: `Failed — why sync failed for order ${match.order.orderId}`,
          });
          statusCell.replaceChildren(failBtn);
        }
        // Stop immediately on Monarch auth failure or 429 rate limit so remaining checked rows
        // are not hammered and can all be applied in one click via the recovery button.
        if (classifyMonarchError(e).kind) {
          monarchRecoveryError = e;
          break;
        }
      }
    }

    if (reconciledRecords.length > 0) {
      try {
        const nextLedger = await recordReconciledMatches(browserAPI, reconciledRecords);
        broadcastMonarchPrefMessage(browserAPI, {
          type: "SYNC_RECONCILED_ORDERS",
          reconciledOrders: nextLedger,
        }).catch(e => logDiag("popup.apply.broadcastReconciled", e));
      } catch (ledgerErr) {
        logDiag("popup.apply.reconciledLedger", ledgerErr);
      }
    }

    if (backupItems.length > 0) {
      try {
        await browserAPI.storage.local.remove("last_scan_state")?.catch?.(e => logDiag("popup.apply.clearState", e));
        await pushUndoEntry({ source: "manual", items: backupItems });
      } catch (backupErr) {
        logDiag("popup.apply.undoBackup", backupErr);
        console.warn("Milkweed: could not persist undo backup:", backupErr?.message || backupErr);
      }
      await checkUndoState();
    }

    refreshPinBadgeCount({ force: true });

    if (monarchRecoveryError) {
      showMonarchRecoveryBanner({
        err: monarchRecoveryError,
        context: "apply",
        completedCount: appliedCount,
        retryFn: (opts = {}) => retryApply({ ...opts, skipConfirm: true }),
      });
    } else if (failedCount > 0) {
      setStatusBanner(
        appliedCount > 0
          ? `Applied ${appliedCount}, ${failedCount} failed: ${lastErrorMsg}`
          : `Failed (${failedCount}): ${lastErrorMsg}`
      );
    } else {
      setStatusBanner(`Applied ${appliedCount} ${appliedCount === 1 ? "update" : "updates"} to Monarch.`);
    }
  } finally {
    updateApplyButton();
    scanBtn.disabled = false;
    exportCsvBtn.disabled = false;
  }
}

export async function executeUndoLastSync(ctx, { paced = false, skipConfirm = false } = {}) {
  const { browserAPI, monarchClient, elements, callbacks } = ctx;
  const {
    undoBtn,
    applyBtn,
    scanBtn,
    exportCsvBtn,
    tableContainerEl,
    filterBarEl,
    matchesTbody,
    statusMessageEl,
  } = elements;
  const {
    clearStatusAction,
    setStatusBanner,
    showMonarchRecoveryBanner,
    checkUndoState,
    refreshPinBadgeCount,
    clearCurrentMatches,
    updateApplyButton,
    retryUndo,
  } = callbacks;

  const backup = await peekUndoEntry();
  if (!backup) return;

  if (!skipConfirm && typeof confirm === "function") {
    const confirmed = confirm(
      `Revert ${backup.items.length} transaction updates in Monarch back to their previous notes and categories?`
    );
    if (!confirmed) return;
  }

  clearStatusAction();
  undoBtn.disabled = true;
  applyBtn.disabled = true;
  scanBtn.disabled = true;
  exportCsvBtn.disabled = true;
  undoBtn.textContent = "Reverting...";
  statusMessageEl.textContent = "Reverting updates in Monarch…";

  const interRowDelayMs = paced ? 650 : backup.items.length > 3 ? 300 : 0;
  let reverted = 0;
  let firstUndoError = "";
  let monarchRecoveryError = null;
  const failedItems = [];
  const revertedTxIds = [];

  try {
    for (let i = 0; i < backup.items.length; i++) {
      const item = backup.items[i];
      if (i > 0 && interRowDelayMs > 0) {
        await sleepMs(interRowDelayMs);
      }
      try {
        await monarchClient.restoreTransaction({
          transactionId: item.transactionId,
          categoryId: item.previousCategoryId,
          notes: item.previousNotes,
          previousTags: item.previousTags,
          wasSplit: Boolean(item.wasSplit),
        });
        reverted++;
        if (item.transactionId) revertedTxIds.push(String(item.transactionId));
      } catch (e) {
        if (!firstUndoError) firstUndoError = e?.message || String(e);
        logDiag("popup.handleUndo", e);
        console.error("Failed to restore transaction:", item.transactionId, e);
        if (classifyMonarchError(e).kind) {
          monarchRecoveryError = e;
          failedItems.push(...backup.items.slice(i));
          break;
        }
        failedItems.push(item);
      }
    }

    const failed = failedItems.length;
    if (failed === 0) {
      await popUndoEntry(backup.id);
    } else if (reverted > 0) {
      await replaceTopUndoEntry(failedItems, backup.id);
    }
    await checkUndoState();
    refreshPinBadgeCount({ force: true });

    if (reverted > 0) {
      if (revertedTxIds.length > 0) {
        try {
          const nextLedger = await removeReconciledTransactions(browserAPI, revertedTxIds);
          broadcastMonarchPrefMessage(browserAPI, {
            type: "SYNC_RECONCILED_ORDERS",
            reconciledOrders: nextLedger,
          }).catch(e => logDiag("popup.undo.broadcastReconciled", e));
        } catch (ledgerErr) {
          logDiag("popup.undo.reconciledLedger", ledgerErr);
        }
      }
      try {
        await browserAPI.storage.local.remove?.("last_scan_state");
      } catch (e) {
        logDiag("popup.undo.clearState", e);
      }
      clearCurrentMatches();
      matchesTbody.replaceChildren();
      tableContainerEl.hidden = true;
      filterBarEl.hidden = true;
      exportCsvBtn.hidden = true;
    }

    if (monarchRecoveryError) {
      showMonarchRecoveryBanner({
        err: monarchRecoveryError,
        context: "undo",
        completedCount: reverted,
        retryFn: (opts = {}) => retryUndo({ ...opts, skipConfirm: true }),
      });
      return;
    }

    setStatusBanner(
      failed > 0
        ? `Reverted ${reverted} (${failed} failed${firstUndoError ? `: ${firstUndoError}` : ""}).`
        : `Reverted ${reverted} ${reverted === 1 ? "transaction" : "transactions"}.`
    );
  } finally {
    undoBtn.disabled = false;
    scanBtn.disabled = false;
    exportCsvBtn.disabled = false;
    updateApplyButton();
  }
}
