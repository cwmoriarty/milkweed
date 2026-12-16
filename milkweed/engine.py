"""
Reconciliation Engine Orchestrator.
===================================
Coordinates Amazon extraction, Monarch querying, state persistence,
and multi-tier matching execution.
"""

from __future__ import annotations

import datetime
import logging
from typing import Dict, List, Optional, Tuple

from milkweed.models import (
    AmazonOrder,
    BankTransaction,
    MatchResult,
    MatchTier,
)
from milkweed.matcher import ReconciliationMatcher
from milkweed.category_mapper import CategoryClassifier
from milkweed.state_store import ReconciliationStateStore
from milkweed.amazon_client import AmazonClient
from milkweed.monarch_client import MonarchClient

logger = logging.getLogger(__name__)


class ReconciliationEngine:
    """End-to-end synchronization and reconciliation orchestrator."""

    def __init__(
        self,
        monarch_client: MonarchClient,
        amazon_client: Optional[AmazonClient] = None,
        state_store: Optional[ReconciliationStateStore] = None,
        lookback_days: int = 90,
        window_days: int = 14,
        tolerance: float = 0.01,
        dry_run: bool = False,
        auto_split: bool = True,
    ):
        self.monarch_client = monarch_client
        self.amazon_client = amazon_client
        self.state_store = state_store or ReconciliationStateStore()
        self.lookback_days = lookback_days
        self.window_days = window_days
        self.tolerance = tolerance
        self.dry_run = dry_run
        self.auto_split = auto_split

    def run(
        self,
        orders: Optional[List[AmazonOrder]] = None,
        transactions: Optional[List[BankTransaction]] = None,
    ) -> Tuple[List[MatchResult], List[AmazonOrder], List[BankTransaction]]:
        """
        Execute end-to-end reconciliation run.
        Can receive injected orders/transactions for offline / test runs.
        """
        today = datetime.date.today()
        start_date = today - datetime.timedelta(days=self.lookback_days)

        # 1. Resolve Tags and Categories from Monarch
        retail_sync_tag_id = "tag-retail-sync"
        refund_tag_id = "Refund Match"
        delivery_tip_tag_id = "Delivery Tip"
        categories = []
        if self.monarch_client.token:
            try:
                retail_sync_tag_id = self.monarch_client.get_or_create_retail_sync_tag("Retail Sync")
                refund_tag_id = self.monarch_client.get_or_create_retail_sync_tag("Refund Match")
                delivery_tip_tag_id = self.monarch_client.get_or_create_retail_sync_tag("Delivery Tip")
                categories = self.monarch_client.get_categories()
            except Exception as e:
                logger.warning(f"Could not load tags/categories from Monarch: {e}")

        classifier = CategoryClassifier(categories)
        matcher = ReconciliationMatcher(
            window_days=self.window_days,
            tolerance=self.tolerance,
            retail_sync_tag_id=retail_sync_tag_id,
            refund_tag_id=refund_tag_id,
            delivery_tip_tag_id=delivery_tip_tag_id,
            classifier=classifier,
        )

        # 2. Gather Amazon Orders
        all_orders: List[AmazonOrder] = []
        if orders is not None:
            all_orders.extend(orders)
        elif self.amazon_client:
            fetched = self.amazon_client.fetch_orders(lookback_days=self.lookback_days)
            all_orders.extend(fetched)

        # Merge with previously pending/unmatched orders in state store (rolling lookback)
        stored_unmatched = self.state_store.get_unmatched_orders(lookback_days=self.lookback_days)
        existing_ids = {o.order_id for o in all_orders}
        for so in stored_unmatched:
            if so.order_id not in existing_ids:
                all_orders.append(so)

        # Save all orders into SQLite state store
        self.state_store.save_orders(all_orders)

        # Exclude orders that were already fully matched in previous runs
        matched_order_ids = self.state_store.get_matched_order_ids()
        eligible_orders = [o for o in all_orders if o.order_id not in matched_order_ids]

        # 3. Gather Bank Transactions from Monarch
        all_transactions: List[BankTransaction] = []
        if transactions is not None:
            all_transactions.extend(transactions)
        elif self.monarch_client.token:
            all_transactions = self.monarch_client.get_transactions(
                start_date=start_date, end_date=today, search=None
            )

        # Save all transactions into SQLite state store
        self.state_store.save_transactions(all_transactions)

        # Exclude transactions that were already matched, tagged with Retail Sync, or split
        matched_tx_ids = self.state_store.get_matched_transaction_ids()
        unmatched_txs = [
            t for t in all_transactions
            if t.id not in matched_tx_ids
            and retail_sync_tag_id not in t.tag_ids
            and not t.has_split_transactions
        ]

        # 4. Execute Reconciliation
        matches, remaining_orders, remaining_txs = matcher.reconcile(eligible_orders, unmatched_txs)

        # 5. Commit Updates (if not dry run)
        if not self.dry_run and self.monarch_client.token:
            logger.info(f"Applying {len(matches)} matches to Monarch Money...")
            tx_by_id = {t.id: t for t in all_transactions}
            succeeded_matches: List[MatchResult] = []
            for match in matches:
                match_ok = True
                for update in match.updates:
                    try:
                        orig_tx = tx_by_id.get(update.transaction_id)
                        merged_notes = self._merge_notes(orig_tx.notes if orig_tx else None, update.notes)
                        did_split = False
                        if self.auto_split and update.splits:
                            self.monarch_client.split_transaction(
                                transaction_id=update.transaction_id,
                                splits=update.splits,
                            )
                            did_split = True
                        self.monarch_client.update_transaction(
                            transaction_id=update.transaction_id,
                            notes=merged_notes,
                            category_id=None if did_split else update.category_id,
                            tag_ids=update.tag_ids,
                        )
                    except Exception as e:
                        match_ok = False
                        logger.error(f"Failed to update transaction {update.transaction_id}: {e}")
                if match_ok:
                    succeeded_matches.append(match)

            # Record only fully succeeded matches in state store
            if succeeded_matches:
                self.state_store.record_matches(succeeded_matches)

        return matches, remaining_orders, remaining_txs

    @staticmethod
    def _merge_notes(existing_notes: Optional[str], receipt_notes: str) -> str:
        existing = (existing_notes or "").strip()
        if not existing:
            return receipt_notes
        if "---" in existing:
            existing = existing.split("---", 1)[0].strip()
        if not existing or existing.startswith(("1 x ", "Shipment ", "Refund / Return:", "Delivery Tip for ")):
            return receipt_notes
        return f"{existing}\n---\n{receipt_notes}"
