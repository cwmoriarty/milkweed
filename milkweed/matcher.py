"""
Core Matching Engine for Amazon-to-Monarch Reconciliation.
==========================================================
Implements Tier 1 through Tier 3 matching algorithms with:
  - Dynamic / Card-specific date windows (resolves Discover/Amex settlement lag)
  - Cent-divergence tolerance (resolves $0.01 sales tax / Subscribe & Save rounding)
  - Multi-charge split-shipment subset-sum solver (resolves multi-box orders)
  - Digital media & subscription categorization rules
  - Monarch note formatting & tag preservation
"""

from __future__ import annotations

import datetime
import itertools
from typing import Dict, List, Optional, Set, Tuple

from milkweed.models import (
    AmazonOrder,
    BankTransaction,
    MatchResult,
    MatchTier,
    OrderItem,
    OrderMatchStatus,
    OrderType,
    ShipmentPackage,
    TransactionUpdate,
)
from milkweed.category_mapper import CategoryClassifier


class ReconciliationMatcher:
    """Pure functional matching engine for Amazon orders against bank transactions."""

    def __init__(
        self,
        window_days: int = 14,
        max_window_days: int = 30,
        tolerance: float = 0.01,
        pre_order_days: int = 2,
        discover_extra_lag_days: int = 14,
        amex_extra_lag_days: int = 7,
        retail_sync_tag_id: str = "retail-sync-tag",
        refund_tag_id: str = "Refund Match",
        delivery_tip_tag_id: str = "Delivery Tip",
        classifier: Optional[CategoryClassifier] = None,
        merchant_keywords: Optional[List[str]] = None,
    ):
        """
        :param window_days: Base forward clearing window in days (default: 14).
        :param max_window_days: Absolute maximum clearing window cap (default: 30).
        :param tolerance: Dollar difference allowed for tax/penny rounding (default: 0.01).
        :param pre_order_days: Days prior to order date to allow for timezone / posting lags (default: 2).
        :param discover_extra_lag_days: Additional days allowed for Discover cards (default: 14).
        :param amex_extra_lag_days: Additional days allowed for Amex cards (default: 7).
        :param retail_sync_tag_id: Tag ID for Monarch's 'Retail Sync' tag.
        :param classifier: Optional product category classifier.
        :param merchant_keywords: Optional list of merchant keywords to filter transactions.
        """
        self.window_days = window_days
        self.max_window_days = max_window_days
        self.tolerance = tolerance
        self.pre_order_days = pre_order_days
        self.discover_extra_lag_days = discover_extra_lag_days
        self.amex_extra_lag_days = amex_extra_lag_days
        self.retail_sync_tag_id = retail_sync_tag_id
        self.refund_tag_id = refund_tag_id
        self.delivery_tip_tag_id = delivery_tip_tag_id
        self.classifier = classifier or CategoryClassifier()
        self.merchant_keywords = merchant_keywords

    def get_effective_window(self, tx: BankTransaction) -> int:
        """Calculate effective lag window dynamically based on card heuristics."""
        window = self.window_days
        if tx.is_discover:
            window += self.discover_extra_lag_days
        elif tx.is_amex:
            window += self.amex_extra_lag_days
        return min(window, self.max_window_days)

    def is_date_in_window(self, order_date: datetime.date, tx_date: datetime.date, tx: BankTransaction) -> bool:
        """Check if bank transaction date falls within the allowable clearing window."""
        window = self.get_effective_window(tx)
        earliest = order_date - datetime.timedelta(days=self.pre_order_days)
        latest = order_date + datetime.timedelta(days=window)
        return earliest <= tx_date <= latest

    def reconcile(
        self,
        orders: List[AmazonOrder],
        transactions: List[BankTransaction],
    ) -> Tuple[List[MatchResult], List[AmazonOrder], List[BankTransaction]]:
        """
        Execute full multi-tier reconciliation pipeline:
          Tier 1: 1:1 Matching with Dynamic Window & Penny Tolerance
          Tier 2: Multi-Package Split Shipment Direct & Subset-Sum Matching
          Tier 3: Digital Media & Subscription Matching

        Returns (matches, unmatched_orders, unmatched_transactions).
        """
        # Collect merchant keywords from configured list, orders, and default retail patterns
        keywords = set(self.merchant_keywords or ["amazon", "amzn", "prime video", "kindle", "audible", "aws"])
        for o in orders:
            for kw in self._merchant_keywords_for_order(o):
                keywords.add(kw)

        # Filter out non-matching bank transactions
        eligible_txs = [
            tx for tx in transactions
            if not tx.is_pending
            and any(kw in f"{tx.merchant_name or ''} {tx.original_description or ''}".lower()
                    for kw in keywords)
        ]

        eligible_charges = [tx for tx in eligible_txs if not tx.is_credit]
        eligible_credits = [tx for tx in eligible_txs if tx.is_credit]

        matched_tx_ids: Set[str] = set()
        matched_order_ids: Set[str] = set()
        tip_consumed_order_ids: Set[str] = set()
        results: List[MatchResult] = []

        # ----------------------------------------------------------------------
        # Tier 3: Digital Media & Subscriptions (handle distinct digital patterns first)
        # ----------------------------------------------------------------------
        digital_orders = [o for o in orders if o.order_type in (OrderType.DIGITAL, OrderType.SUBSCRIPTION)]
        for order in digital_orders:
            if order.order_id in matched_order_ids or order.effective_charge_amount <= 0:
                continue

            available_txs = [tx for tx in eligible_charges if tx.id not in matched_tx_ids]
            match_pick = self._find_single_match(order, available_txs)
            if match_pick:
                candidate, includes_tip = match_pick
                result = self._create_match_result(order, [candidate], MatchTier.TIER_3_DIGITAL)
                results.append(result)
                matched_tx_ids.add(candidate.id)
                matched_order_ids.add(order.order_id)
                if includes_tip:
                    tip_consumed_order_ids.add(order.order_id)
                order.status = OrderMatchStatus.FULLY_MATCHED

        # ----------------------------------------------------------------------
        # Tier 1: Bi-directional 1:1 Matching Engine
        # ----------------------------------------------------------------------
        physical_orders = [o for o in orders if o.order_type == OrderType.PHYSICAL and o.order_id not in matched_order_ids]

        # Sort orders by date (oldest first)
        physical_orders_sorted = sorted(physical_orders, key=lambda o: o.order_date)

        for order in physical_orders_sorted:
            if order.order_id in matched_order_ids or order.effective_charge_amount <= 0:
                continue

            available_txs = [tx for tx in eligible_charges if tx.id not in matched_tx_ids]
            match_pick = self._find_single_match(order, available_txs)
            if match_pick:
                candidate, includes_tip = match_pick
                result = self._create_match_result(order, [candidate], MatchTier.TIER_1_EXACT)
                results.append(result)
                matched_tx_ids.add(candidate.id)
                matched_order_ids.add(order.order_id)
                if includes_tip:
                    tip_consumed_order_ids.add(order.order_id)
                order.status = OrderMatchStatus.FULLY_MATCHED

        # ----------------------------------------------------------------------
        # Tier 2: Multi-Package Split Shipment Reconciliation
        # ----------------------------------------------------------------------
        unmatched_physical = [
            o for o in physical_orders_sorted
            if o.order_id not in matched_order_ids and o.effective_charge_amount > 0
        ]

        for order in unmatched_physical:
            available_txs = [tx for tx in eligible_charges if tx.id not in matched_tx_ids]
            if not available_txs:
                break

            # Method A: Package-level direct subtotal matching
            if order.packages and len(order.packages) > 1:
                pkg_matches, used_txs = self._match_packages_direct(order, available_txs)
                if pkg_matches:
                    for pkg, tx in pkg_matches:
                        pkg.matched_transaction_id = tx.id
                        res = self._create_match_result(order, [tx], MatchTier.TIER_2_PACKAGE_DIRECT, package=pkg)
                        results.append(res)
                        matched_tx_ids.add(tx.id)
                    if all(p.matched_transaction_id for p in order.packages):
                        matched_order_ids.add(order.order_id)
                        order.status = OrderMatchStatus.FULLY_MATCHED
                    else:
                        order.status = OrderMatchStatus.PARTIALLY_MATCHED
                    continue

            # Method B: Subset-Sum Temporal Cluster Solver
            subset = self._solve_subset_sum_cluster(order, available_txs)
            if subset:
                result = self._create_match_result(order, subset, MatchTier.TIER_2_SUBSET_SUM)
                results.append(result)
                for tx in subset:
                    matched_tx_ids.add(tx.id)
                matched_order_ids.add(order.order_id)
                order.status = OrderMatchStatus.FULLY_MATCHED

        # ----------------------------------------------------------------------
        # Tier 4: Refund & Return Credit Matching
        # ----------------------------------------------------------------------
        eps = self.tolerance + 1e-6
        remaining_refundable: Dict[str, float] = {}
        for o in orders:
            cap = (
                o.refund_amount
                if (o.refund_amount is not None and o.refund_amount > 0)
                else (o.effective_charge_amount if o.effective_charge_amount > 0 else o.total_amount)
            )
            remaining_refundable[o.order_id] = cap if cap > 0 else float("inf")

        for tx in eligible_credits:
            if tx.id in matched_tx_ids:
                continue

            refund_candidates: List[Tuple[int, float, int, int, AmazonOrder, float, Optional[OrderItem], bool]] = []
            for order in orders:
                if not self._is_merchant_compatible(order, tx):
                    continue
                rem = remaining_refundable.get(order.order_id, float("inf"))
                if rem + eps < tx.amount:
                    continue
                day_diff = (tx.date - order.order_date).days
                if day_diff < -2 or day_diff > 90:
                    continue

                specs: List[Tuple[float, bool, Optional[OrderItem], bool]] = []
                if order.refund_amount is not None and order.refund_amount > 0:
                    specs.append((order.refund_amount, True, None, False))
                if order.effective_charge_amount > 0:
                    specs.append((order.effective_charge_amount, False, None, False))
                if order.total_amount > 0:
                    specs.append((order.total_amount, False, None, False))
                for item in order.items:
                    if item.total_price > 0:
                        specs.append((item.total_price, False, item, False))
                    if item.price > 0 and item.quantity > 1:
                        specs.append((item.price, False, item, True))

                for cand, is_explicit, spec_item, unit_only in specs:
                    delta = abs(tx.amount - cand)
                    if delta <= eps:
                        refund_candidates.append((
                            0 if is_explicit else 1,
                            delta,
                            1 if day_diff < 0 else 0,
                            abs(day_diff),
                            order,
                            cand,
                            spec_item,
                            unit_only,
                        ))

            if refund_candidates:
                refund_candidates.sort(key=lambda c: (c[0], c[1], c[2], c[3]))
                _, delta, _, _, order, cand, spec_item, unit_only = refund_candidates[0]
                matched_tx_ids.add(tx.id)
                prev_rem = remaining_refundable.get(order.order_id, float("inf"))
                if prev_rem != float("inf"):
                    remaining_refundable[order.order_id] = max(0.0, prev_rem - tx.amount)

                matched_item = spec_item
                matched_unit_only = unit_only
                if matched_item is None and order.items:
                    matched_item = next(
                        (i for i in order.items if abs(i.total_price - cand) <= eps),
                        None,
                    )
                    if matched_item is None:
                        matched_item = next(
                            (i for i in order.items if abs(i.price - cand) <= eps),
                            None,
                        )
                        if matched_item is not None:
                            matched_unit_only = matched_item.quantity > 1
                    if matched_item is None:
                        matched_item = order.items[0]

                category_id = tx.category_id
                cat_name = (matched_item.category_hint or self.classifier.classify_title(matched_item.title)) if matched_item else "Shopping"
                resolved_id = self.classifier.get_category_id(cat_name)
                if resolved_id:
                    category_id = resolved_id

                qty = 1 if (matched_item and matched_unit_only) else (matched_item.quantity if matched_item else 1)
                item_title = f"{qty} x {matched_item.title}" if matched_item else f"Returned {order.merchant_name} Item"
                url_suffix = f"\n\n{order.order_url}" if order.order_url else ""
                note = f"Refund / Return: {item_title} - ${tx.amount:.2f}{url_suffix}"
                updated_tags = list(set(tx.tag_ids + [self.retail_sync_tag_id, self.refund_tag_id]))

                res = MatchResult(
                    order=order,
                    transactions=[tx],
                    tier=MatchTier.TIER_4_REFUND,
                    matched_amount=tx.amount,
                    delta=round(delta, 2),
                    updates=[
                        TransactionUpdate(
                            transaction_id=tx.id,
                            tag_ids=updated_tags,
                            notes=note,
                            category_id=category_id,
                        )
                    ],
                )
                results.append(res)

        # ----------------------------------------------------------------------
        # Tier 5: Standalone Delivery Tip Matching
        # ----------------------------------------------------------------------
        for order in orders:
            if order.tip_amount is None or order.tip_amount <= 0 or order.order_id in tip_consumed_order_ids:
                continue
            available_txs = [tx for tx in eligible_charges if tx.id not in matched_tx_ids]
            tip_candidates: List[Tuple[float, int, int, BankTransaction]] = []
            for tx in available_txs:
                if not self._is_merchant_compatible(order, tx):
                    continue
                day_diff = (tx.date - order.order_date).days
                if day_diff < -1 or day_diff > 7:
                    continue
                delta = abs(tx.abs_amount - order.tip_amount)
                if delta <= eps:
                    tip_candidates.append((delta, 1 if day_diff < 0 else 0, abs(day_diff), tx))

            if tip_candidates:
                tip_candidates.sort(key=lambda c: (c[0], c[1], c[2]))
                delta, _, _, tx = tip_candidates[0]
                matched_tx_ids.add(tx.id)
                primary_cat = self._determine_category_name(order) or "Groceries"
                resolved_id = self.classifier.get_category_id(primary_cat) or tx.category_id
                url_suffix = f"\n\n{order.order_url}" if order.order_url else ""
                note = f"Delivery Tip for {order.merchant_name} Order #{order.order_id} - ${order.tip_amount:.2f}{url_suffix}"
                updated_tags = list(set(tx.tag_ids + [self.retail_sync_tag_id, self.delivery_tip_tag_id]))
                results.append(
                    MatchResult(
                        order=order,
                        transactions=[tx],
                        tier=MatchTier.TIER_5_DELIVERY_TIP,
                        matched_amount=tx.abs_amount,
                        delta=round(delta, 2),
                        updates=[
                            TransactionUpdate(
                                transaction_id=tx.id,
                                tag_ids=updated_tags,
                                notes=note,
                                category_id=resolved_id,
                            )
                        ],
                    )
                )

        # Determine remaining unmatched
        unmatched_orders = [o for o in orders if o.status == OrderMatchStatus.UNMATCHED]
        unmatched_transactions = [tx for tx in eligible_txs if tx.id not in matched_tx_ids]

        return results, unmatched_orders, unmatched_transactions

    def _merchant_keywords_for_order(self, order: AmazonOrder) -> Tuple[str, ...]:
        """Return matching bank descriptor keywords for an order's retailer."""
        merchant = (getattr(order, "merchant_name", None) or "Amazon").lower().strip()
        if merchant in ("amazon", "amazon.com"):
            return ("amazon", "amzn", "prime video", "kindle", "audible", "aws", "whole foods")
        if merchant in ("target", "target.com"):
            return ("target", "tgt", "shipt")
        if merchant in ("walmart", "walmart.com"):
            return ("walmart", "wal-mart", "wm supercenter")
        if "costco" in merchant:
            return ("costco",)
        stopwords = {"the", "our", "new", "and", "for", "all", "pro", "inc", "llc", "shop", "store"}
        words = [w for w in merchant.split() if len(w) >= 3 and w not in stopwords]
        first_word = words[0] if words else ""
        return tuple(kw for kw in (merchant, first_word, "shop pay", "shopify", "sp *") if kw)

    def _is_merchant_compatible(self, order: AmazonOrder, tx: BankTransaction) -> bool:
        """Verify that a bank transaction's merchant matches the receipt's retailer."""
        tx_text = f"{tx.merchant_name or ''} {tx.original_description or ''}".lower().strip()
        if not tx_text:
            return True

        kws = self._merchant_keywords_for_order(order)
        return any(kw in tx_text for kw in kws)

    def _find_single_match(
        self, order: AmazonOrder, candidates: List[BankTransaction]
    ) -> Optional[Tuple[BankTransaction, bool]]:
        """Find single bank transaction matching order net charge (or total / total+tip) within dynamic window & tolerance."""
        eff = order.effective_charge_amount
        if eff <= 0:
            return None

        target_specs: List[Tuple[float, int, bool]] = [(eff, 0, False)]
        if abs(order.total_amount - eff) > 1e-4 and order.total_amount > 0:
            target_specs.append((order.total_amount, 1, False))
        if order.tip_amount is not None and order.tip_amount > 0:
            target_specs.append((round(eff + order.tip_amount, 2), 0, True))

        matches: List[Tuple[int, float, int, int, BankTransaction, bool]] = []
        for tx in candidates:
            if not self._is_merchant_compatible(order, tx):
                continue
            if not self.is_date_in_window(order.order_date, tx.date, tx):
                continue

            signed_days = (tx.date - order.order_date).days
            for target_amt, net_rank, includes_tip in target_specs:
                delta = abs(tx.abs_amount - target_amt)
                if delta <= self.tolerance + 1e-6:
                    matches.append((net_rank, delta, 1 if signed_days < 0 else 0, abs(signed_days), tx, includes_tip))

        if not matches:
            return None

        # Sort by: 1) net charge preferred, 2) smallest delta, 3) post-order preferred, 4) closest date
        matches.sort(key=lambda m: (m[0], m[1], m[2], m[3]))
        return matches[0][4], matches[0][5]

    def _match_packages_direct(
        self, order: AmazonOrder, candidates: List[BankTransaction]
    ) -> Tuple[List[Tuple[ShipmentPackage, BankTransaction]], Set[str]]:
        """Attempt to match individual unmatched shipment packages to individual bank transactions."""
        matched_pairs: List[Tuple[ShipmentPackage, BankTransaction]] = []
        used_tx_ids: Set[str] = set()

        for pkg in order.packages:
            if pkg.matched_transaction_id:
                continue
            target_amt = pkg.computed_subtotal
            if target_amt <= 0:
                continue

            best_tx: Optional[BankTransaction] = None
            best_key = (999999.0, 999999)

            for tx in candidates:
                if tx.id in used_tx_ids:
                    continue
                if not self._is_merchant_compatible(order, tx):
                    continue
                ref_date = pkg.ship_date or order.order_date
                if not self.is_date_in_window(ref_date, tx.date, tx):
                    continue

                delta = abs(tx.abs_amount - target_amt)
                if delta <= self.tolerance + 1e-6:
                    day_diff = abs((tx.date - ref_date).days)
                    key = (delta, day_diff)
                    if key < best_key:
                        best_key = key
                        best_tx = tx

            if best_tx:
                matched_pairs.append((pkg, best_tx))
                used_tx_ids.add(best_tx.id)

        return matched_pairs, used_tx_ids

    def _solve_subset_sum_cluster(
        self, order: AmazonOrder, candidates: List[BankTransaction]
    ) -> Optional[List[BankTransaction]]:
        """
        Exact subset-sum solver over temporal clusters for multi-package split charges.
        Finds a subset of transactions (size 2 to 6) in the window whose sum matches order.effective_charge_amount.
        """
        target = order.effective_charge_amount
        if target <= 0:
            return None

        eps = self.tolerance + 1e-6
        max_allowed = target + eps

        # Filter positive candidates strictly within maximum allowed lag window for this order
        window_txs = [
            tx for tx in candidates
            if self._is_merchant_compatible(order, tx)
            and self.is_date_in_window(order.order_date, tx.date, tx)
            and 0.005 < tx.abs_amount <= max_allowed
        ]

        if len(window_txs) < 2:
            return None

        # Prioritize closest-in-date candidates and cap at 24 to prevent combinatorial blowups
        window_txs.sort(key=lambda t: (abs((t.date - order.order_date).days), t.date))
        window_txs = window_txs[:24]
        window_txs.sort(key=lambda t: t.abs_amount, reverse=True)

        max_subset_size = min(len(window_txs), 6)
        best_subset: Optional[List[BankTransaction]] = None
        best_delta = float("inf")
        best_spread = 999999

        def search(start_idx: int, target_size: int, chosen: List[BankTransaction], running_sum: float) -> None:
            nonlocal best_subset, best_delta, best_spread
            need = target_size - len(chosen)
            if need == 0:
                delta = abs(round(running_sum, 2) - target)
                if delta <= eps:
                    dates = [t.date for t in chosen]
                    spread = (max(dates) - min(dates)).days
                    if delta + 1e-6 < best_delta or (abs(delta - best_delta) <= 1e-6 and spread < best_spread):
                        best_delta = delta
                        best_spread = spread
                        best_subset = sorted(chosen, key=lambda t: t.date)
                return

            n = len(window_txs)
            if start_idx + need > n:
                return

            # Upper-bound prune using largest remaining items (window_txs is sorted descending)
            max_possible = running_sum + sum(t.abs_amount for t in window_txs[start_idx : start_idx + need])
            if max_possible < target - eps:
                return

            for i in range(start_idx, n - need + 1):
                nxt = running_sum + window_txs[i].abs_amount
                if nxt > max_allowed:
                    continue
                chosen.append(window_txs[i])
                search(i + 1, target_size, chosen, nxt)
                chosen.pop()
                if best_delta < 1e-4 and best_spread == 0:
                    return

        for r in range(2, max_subset_size + 1):
            search(0, r, [], 0.0)
            if best_subset is not None:
                return best_subset

        return best_subset

    def _create_match_result(
        self,
        order: AmazonOrder,
        transactions: List[BankTransaction],
        tier: MatchTier,
        package: Optional[ShipmentPackage] = None,
    ) -> MatchResult:
        """Constructs a MatchResult and populates Monarch transaction update specifications."""
        matched_sum = round(sum(t.abs_amount for t in transactions), 2)
        target = package.computed_subtotal if package else order.effective_charge_amount
        delta = round(abs(matched_sum - target), 2)

        updates: List[TransactionUpdate] = []

        if len(transactions) == 1:
            tx = transactions[0]
            # Format notes adhering strictly to Monarch standards
            notes = self._format_receipt_notes(order, package)

            # Determine category ID
            category_id = tx.category_id
            primary_cat_name = self._determine_category_name(order, package)
            if primary_cat_name:
                resolved_id = self.classifier.get_category_id(primary_cat_name)
                if resolved_id:
                    category_id = resolved_id

            # Preserve existing user tags, add 'Retail Sync' tag
            updated_tag_ids = list(set(tx.tag_ids + [self.retail_sync_tag_id]))

            # Generate itemized transaction splits using package items when matching a single package
            split_items = package.items if (package and package.items) else order.items
            splits = None
            if len(split_items) > 1 and tier != MatchTier.TIER_4_REFUND and not tx.is_credit:
                splits = []
                weights = [max(0.0, float(i.total_price)) for i in split_items]
                total_weight = sum(weights)
                if total_weight <= 0:
                    weights = [1.0] * len(split_items)
                    total_weight = float(len(split_items))
                last_positive_idx = max(
                    (idx for idx, w in enumerate(weights) if w > 0),
                    default=len(split_items) - 1,
                )

                total_cents = round(tx.abs_amount * 100)
                allocated_cents = 0
                sign = 1 if tx.is_credit else -1
                for idx, item in enumerate(split_items):
                    w = weights[idx]
                    if w <= 0:
                        continue
                    if idx == last_positive_idx:
                        item_cents = max(0, total_cents - allocated_cents)
                    else:
                        ratio = w / total_weight
                        raw_cents = round(total_cents * ratio)
                        item_cents = min(raw_cents, max(0, total_cents - allocated_cents))
                        allocated_cents += item_cents

                    if item_cents <= 0:
                        continue

                    item_cat_name = item.category_hint or self.classifier.classify_title(item.title)
                    item_cat_id = (self.classifier.get_category_id(item_cat_name) if item_cat_name else None) or category_id
                    splits.append({
                        "merchantName": tx.merchant_name or order.merchant_name or "Retail",
                        "amount": sign * round(item_cents / 100.0, 2),
                        "categoryId": item_cat_id,
                        "notes": f"{item.quantity}x {item.title}",
                    })
                if len(splits) <= 1:
                    splits = None

            updates.append(TransactionUpdate(
                transaction_id=tx.id,
                tag_ids=updated_tag_ids,
                notes=notes,
                category_id=category_id,
                splits=splits,
            ))

        else:
            # Multi-charge split shipment
            total_shipments = len(transactions)
            for idx, tx in enumerate(transactions, start=1):
                # If specific package can be determined, use its items; otherwise reference whole order
                items = order.items
                header = f"Shipment {idx} of {total_shipments} for Order #{order.order_id}"
                notes = self._format_receipt_notes(order, package=None, custom_header=header)

                category_id = tx.category_id
                primary_cat_name = self._determine_category_name(order, None)
                if primary_cat_name:
                    resolved_id = self.classifier.get_category_id(primary_cat_name)
                    if resolved_id:
                        category_id = resolved_id

                updated_tag_ids = list(set(tx.tag_ids + [self.retail_sync_tag_id]))

                updates.append(TransactionUpdate(
                    transaction_id=tx.id,
                    tag_ids=updated_tag_ids,
                    notes=notes,
                    category_id=category_id,
                ))

        return MatchResult(
            order=order,
            transactions=transactions,
            tier=tier,
            matched_amount=matched_sum,
            delta=delta,
            package=package,
            updates=updates,
        )

    def _determine_category_name(
        self, order: AmazonOrder, package: Optional[ShipmentPackage] = None
    ) -> Optional[str]:
        """Classify primary category based on items in the order or package."""
        if order.order_type == OrderType.SUBSCRIPTION:
            return "Subscriptions"
        elif order.order_type == OrderType.DIGITAL:
            items = package.items if (package and package.items) else order.items
            for item in items:
                title_lower = item.title.lower()
                if any(w in title_lower for w in ("kindle", "ebook", "book", "audible")):
                    return "Books"
                if any(w in title_lower for w in ("channel", "subscription")):
                    return "Subscriptions"
            return "Entertainment"

        items = package.items if (package and package.items) else order.items
        if not items:
            return "Shopping"

        # Check item category hints or classify from titles
        for item in items:
            if item.category_hint:
                return item.category_hint
            classified = self.classifier.classify_title(item.title)
            if classified and classified != "Shopping":
                return classified

        return "Shopping"

    def _format_receipt_notes(
        self,
        order: AmazonOrder,
        package: Optional[ShipmentPackage] = None,
        custom_header: Optional[str] = None,
    ) -> str:
        """
        Formats notes strictly according to Monarch's receipt format:
          <Optional Header e.g. Shipment 1 of 2...>
          <Quantity> x <Item Title> - $<Item Price>
          <Quantity> x <Item Title> - $<Item Price>

          https://www.amazon.com/gp/your-account/order-details?orderID=<ORDER_NUMBER>
        """
        lines: List[str] = []
        if custom_header:
            lines.append(custom_header)
        elif package:
            lines.append(f"Package ({package.package_id}) for Order #{order.order_id}")

        items = package.items if (package and package.items) else order.items
        if items:
            for item in items:
                lines.append(f"{item.quantity} x {item.title} - ${item.price:.2f}")
        else:
            lines.append(f"{order.merchant_name} Order #{order.order_id} - ${order.total_amount:.2f}")

        if order.order_url:
            lines.append("")
            lines.append(order.order_url)

        return "\n".join(lines)
