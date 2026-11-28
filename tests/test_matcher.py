"""
Unit Tests for Reconciliation Matcher.
======================================
Tests all empirical failure modes and edge cases:
  1. Discover Card 14-day settlement lag
  2. $0.01 sales tax / rounding delta
  3. Multi-package split shipments (Subset-Sum problem: 4 charges matching 1 order)
  4. Package-level direct subtotal matching
  5. Digital orders & subscription rules
  6. User tag preservation
  7. Monarch note formatting standards
"""

import datetime
import pytest

from milkweed.models import (
    AmazonOrder,
    BankTransaction,
    MatchTier,
    OrderItem,
    OrderMatchStatus,
    OrderType,
    ShipmentPackage,
)
from milkweed.matcher import ReconciliationMatcher
from milkweed.category_mapper import CategoryClassifier


@pytest.fixture
def classifier():
    cats = [
        {"id": "cat-groceries-123", "name": "Groceries"},
        {"id": "cat-electronics-456", "name": "Electronics"},
        {"id": "cat-entertainment-789", "name": "Entertainment"},
        {"id": "cat-books-101", "name": "Books"},
        {"id": "cat-subscriptions-202", "name": "Subscriptions"},
    ]
    return CategoryClassifier(cats)


@pytest.fixture
def matcher(classifier):
    return ReconciliationMatcher(
        window_days=14,
        tolerance=0.01,
        discover_extra_lag_days=14,
        retail_sync_tag_id="tag-retail-sync-999",
        classifier=classifier,
    )


def test_failure_mode_1_discover_lag(matcher):
    """
    Failure Mode 1: Credit Card Settlement Lag (Discover 12-day lag).
    The bank transaction clears 12 days after order is placed.
    Existing tools fail because they hardcode a 3-5 day window.
    Our engine with dynamic card lag heuristic must match it.
    """
    order = AmazonOrder(
        order_id="114-1234567-1234567",
        order_date=datetime.date(2026, 10, 1),
        total_amount=54.99,
        items=[OrderItem(title="Anker USB-C Fast Charger", price=54.99, quantity=1)],
    )

    # Discover transaction settling on Oct 13 (12 days later!)
    discover_tx = BankTransaction(
        id="tx-discover-7416",
        date=datetime.date(2026, 10, 13),
        amount=-54.99,
        merchant_name="Amazon.com",
        account_name="Discover Card ...7416",
        tag_ids=["user-tag-tax"],
    )

    matches, unmatched_orders, unmatched_txs = matcher.reconcile([order], [discover_tx])

    assert len(matches) == 1
    match = matches[0]
    assert match.order.order_id == "114-1234567-1234567"
    assert match.tier == MatchTier.TIER_1_EXACT
    assert match.matched_amount == 54.99
    assert match.delta == 0.0
    assert len(unmatched_orders) == 0
    assert len(unmatched_txs) == 0

    # Verify user tags preserved and Retail Sync added
    update = match.updates[0]
    assert "user-tag-tax" in update.tag_ids
    assert "tag-retail-sync-999" in update.tag_ids
    assert update.category_id == "cat-electronics-456"


def test_failure_mode_2_penny_rounding_delta(matcher):
    """
    Failure Mode 2: Penny-Rounding & Tax Divergence ($0.01 Delta).
    Bank charge is -$23.78, Amazon invoice is $23.79 due to tax rounding.
    Strict floating-point equality (==) fails due to tax rounding; tolerance=0.01 must match.
    """
    order = AmazonOrder(
        order_id="111-9876543-9876543",
        order_date=datetime.date(2026, 10, 5),
        total_amount=23.79,
        items=[OrderItem(title="Organic Fair Trade Whole Bean Coffee", price=23.79, quantity=1)],
    )

    bank_tx = BankTransaction(
        id="tx-bank-delta",
        date=datetime.date(2026, 10, 7),
        amount=-23.78,  # Exactly 1 cent difference!
        merchant_name="Amazon.com",
        account_name="Chase Sapphire",
    )

    matches, unmatched_orders, unmatched_txs = matcher.reconcile([order], [bank_tx])

    assert len(matches) == 1
    match = matches[0]
    assert match.order.order_id == "111-9876543-9876543"
    assert match.delta == 0.01
    assert match.tier == MatchTier.TIER_1_EXACT
    assert match.updates[0].category_id == "cat-groceries-123"


def test_failure_mode_3_multi_package_subset_sum(matcher):
    """
    Failure Mode 3: Multi-Package Split Shipments (The Subset-Sum Problem).
    A single Amazon order of $906.92 departs in 4 separate shipments and is
    charged as 4 distinct bank debits: -$698.69, -$168.94, -$28.68, -$10.61.
    Subset-sum solver must identify all 4 charges and link them to the order.
    """
    order = AmazonOrder(
        order_id="113-7777777-7777777",
        order_date=datetime.date(2026, 9, 20),
        total_amount=906.92,
        items=[
            OrderItem(title="Office Ergonomic Desk", price=698.69, quantity=1),
            OrderItem(title="Mechanical Keyboard & Mouse", price=168.94, quantity=1),
            OrderItem(title="LED Desk Lamp", price=28.68, quantity=1),
            OrderItem(title="USB-C Monitor Cable", price=10.61, quantity=1),
        ],
    )

    # 4 distinct charges occurring as packages depart
    split_charges = [
        BankTransaction(id="tx-split-1", date=datetime.date(2026, 9, 21), amount=-698.69, merchant_name="AMZN Mktp US"),
        BankTransaction(id="tx-split-2", date=datetime.date(2026, 9, 22), amount=-168.94, merchant_name="AMZN Mktp US"),
        BankTransaction(id="tx-split-3", date=datetime.date(2026, 9, 23), amount=-28.68, merchant_name="Amazon.com"),
        BankTransaction(id="tx-split-4", date=datetime.date(2026, 9, 24), amount=-10.61, merchant_name="Amazon.com"),
    ]

    matches, unmatched_orders, unmatched_txs = matcher.reconcile([order], split_charges)

    assert len(matches) == 1
    match = matches[0]
    assert match.tier == MatchTier.TIER_2_SUBSET_SUM
    assert match.matched_amount == 906.92
    assert match.delta == 0.0
    assert len(match.transactions) == 4
    assert len(match.updates) == 4
    assert len(unmatched_orders) == 0
    assert len(unmatched_txs) == 0

    # Verify notes formatting for shipments
    for idx, update in enumerate(match.updates, start=1):
        assert f"Shipment {idx} of 4 for Order #113-7777777-7777777" in update.notes
        assert "Office Ergonomic Desk" in update.notes
        assert "https://www.amazon.com/gp/your-account/order-details?orderID=113-7777777-7777777" in update.notes
        assert "tag-retail-sync-999" in update.tag_ids


def test_package_level_direct_matching(matcher):
    """
    Test direct package subtotal matching when package metadata is explicitly parsed.
    """
    pkg1 = ShipmentPackage(
        package_id="PKG-1",
        items=[OrderItem(title="Organic Coffee Beans", price=25.00, quantity=2)],
        subtotal=50.00,
        ship_date=datetime.date(2026, 10, 2),
    )
    pkg2 = ShipmentPackage(
        package_id="PKG-2",
        items=[OrderItem(title="Coffee Filters", price=12.50, quantity=1)],
        subtotal=12.50,
        ship_date=datetime.date(2026, 10, 4),
    )
    order = AmazonOrder(
        order_id="112-5555555-5555555",
        order_date=datetime.date(2026, 10, 1),
        total_amount=62.50,
        packages=[pkg1, pkg2],
    )

    tx1 = BankTransaction(id="tx-pkg-1", date=datetime.date(2026, 10, 3), amount=-50.00, merchant_name="Amazon")
    tx2 = BankTransaction(id="tx-pkg-2", date=datetime.date(2026, 10, 5), amount=-12.50, merchant_name="Amazon")

    matches, unmatched_orders, unmatched_txs = matcher.reconcile([order], [tx1, tx2])

    assert len(matches) == 2
    assert all(m.tier == MatchTier.TIER_2_PACKAGE_DIRECT for m in matches)
    assert len(unmatched_orders) == 0
    assert len(unmatched_txs) == 0


def test_failure_mode_5_digital_media_and_subscriptions(matcher):
    """
    Failure Mode 5: Digital Subscriptions & Media (Prime Video $3.99, Channel $7.49).
    Should match digital orders and assign appropriate category.
    """
    rental_order = AmazonOrder(
        order_id="D01-1111111-1111111",
        order_date=datetime.date(2026, 10, 10),
        total_amount=3.99,
        order_type=OrderType.DIGITAL,
        items=[OrderItem(title="Prime Video: Dune Part Two (HD Rental)", price=3.99, quantity=1)],
    )

    sub_order = AmazonOrder(
        order_id="D01-2222222-2222222",
        order_date=datetime.date(2026, 10, 15),
        total_amount=7.49,
        order_type=OrderType.SUBSCRIPTION,
        items=[OrderItem(title="Paramount+ on Prime Video Channels", price=7.49, quantity=1)],
    )

    tx1 = BankTransaction(id="tx-digital-1", date=datetime.date(2026, 10, 10), amount=-3.99, merchant_name="Prime Video")
    tx2 = BankTransaction(id="tx-digital-2", date=datetime.date(2026, 10, 15), amount=-7.49, merchant_name="Amazon Channels")

    matches, unmatched_orders, unmatched_txs = matcher.reconcile([rental_order, sub_order], [tx1, tx2])

    assert len(matches) == 2
    match1 = next(m for m in matches if m.order.order_id == "D01-1111111-1111111")
    assert match1.tier == MatchTier.TIER_3_DIGITAL
    assert match1.updates[0].category_id == "cat-entertainment-789"

    match2 = next(m for m in matches if m.order.order_id == "D01-2222222-2222222")
    assert match2.tier == MatchTier.TIER_3_DIGITAL
    assert match2.updates[0].category_id == "cat-subscriptions-202"


def test_tag_preservation(matcher):
    """
    Ensure existing user tags are preserved when applying 'Retail Sync'.
    """
    order = AmazonOrder(
        order_id="114-0000000-0000000",
        order_date=datetime.date(2026, 10, 1),
        total_amount=19.99,
        items=[OrderItem(title="Kids Coloring Book Set", price=19.99, quantity=1)],
    )

    tx = BankTransaction(
        id="tx-kids-tagged",
        date=datetime.date(2026, 10, 2),
        amount=-19.99,
        merchant_name="Amazon.com",
        tag_ids=["tag-kids-personal", "tag-tax-deductible"],
    )

    matches, _, _ = matcher.reconcile([order], [tx])
    assert len(matches) == 1
    updated_tags = matches[0].updates[0].tag_ids

    assert "tag-kids-personal" in updated_tags
    assert "tag-tax-deductible" in updated_tags
    assert "tag-retail-sync-999" in updated_tags


def test_ambiguous_amount_disambiguation(matcher):
    """
    If multiple transactions have the exact same amount, matcher must
    disambiguate by choosing the transaction closest to the order date.
    """
    order = AmazonOrder(
        order_id="112-9999999-9999999",
        order_date=datetime.date(2026, 10, 10),
        total_amount=30.00,
        items=[OrderItem(title="Office Supplies", price=30.00, quantity=1)],
    )

    # Two transactions of $30.00: one 2 days later, one 10 days later
    tx_close = BankTransaction(id="tx-close", date=datetime.date(2026, 10, 12), amount=-30.00, merchant_name="Amazon")
    tx_far = BankTransaction(id="tx-far", date=datetime.date(2026, 10, 20), amount=-30.00, merchant_name="Amazon")

    matches, unmatched_orders, unmatched_txs = matcher.reconcile([order], [tx_far, tx_close])

    assert len(matches) == 1
    assert matches[0].transactions[0].id == "tx-close"
    assert len(unmatched_txs) == 1
    assert unmatched_txs[0].id == "tx-far"


def test_subset_sum_with_noise_rejection(matcher):
    """
    Test subset-sum matching when unrelated noise transactions of similar amounts exist.
    Order is $100.00 split into $60.00 + $40.00.
    Unrelated noise transactions: $15.00, $25.00, $90.00.
    Matcher must pick {$60.00, $40.00} and leave the noise transactions unmatched.
    """
    order = AmazonOrder(
        order_id="111-3333333-3333333",
        order_date=datetime.date(2026, 10, 1),
        total_amount=100.00,
        items=[
            OrderItem(title="Package 1 Item", price=60.00, quantity=1),
            OrderItem(title="Package 2 Item", price=40.00, quantity=1),
        ],
    )

    tx_60 = BankTransaction(id="tx-60", date=datetime.date(2026, 10, 2), amount=-60.00, merchant_name="Amazon")
    tx_40 = BankTransaction(id="tx-40", date=datetime.date(2026, 10, 3), amount=-40.00, merchant_name="Amazon")
    tx_noise1 = BankTransaction(id="tx-noise-1", date=datetime.date(2026, 10, 2), amount=-15.00, merchant_name="Amazon")
    tx_noise2 = BankTransaction(id="tx-noise-2", date=datetime.date(2026, 10, 3), amount=-25.00, merchant_name="Amazon")

    matches, unmatched_orders, unmatched_txs = matcher.reconcile(
        [order], [tx_noise1, tx_60, tx_noise2, tx_40]
    )

    assert len(matches) == 1
    matched_ids = {t.id for t in matches[0].transactions}
    assert matched_ids == {"tx-60", "tx-40"}
    assert len(unmatched_txs) == 2
    assert {t.id for t in unmatched_txs} == {"tx-noise-1", "tx-noise-2"}


def test_refund_matching(matcher):
    """
    Test positive inflow (credit) matching for returned items or refunds.
    """
    order = AmazonOrder(
        order_id="111-9999999-9999999",
        order_date=datetime.date(2026, 10, 1),
        total_amount=45.99,
        items=[
            OrderItem(title="Returned Wireless Mouse", price=45.99, quantity=1),
        ],
    )

    tx_credit = BankTransaction(
        id="tx-refund-1",
        date=datetime.date(2026, 10, 15),
        amount=45.99,  # positive credit inflow
        merchant_name="Amazon",
    )

    matches, unmatched_orders, unmatched_txs = matcher.reconcile([order], [tx_credit])

    assert len(matches) == 1
    assert matches[0].tier == MatchTier.TIER_4_REFUND
    assert matches[0].transactions[0].id == "tx-refund-1"
    assert "Refund Match" in matches[0].updates[0].tag_ids
    assert "Refund / Return" in matches[0].updates[0].notes


def test_transaction_splits_generation(matcher):
    """
    Test that when an order contains multiple distinct items,
    the matcher generates transaction splits with exact penny balancing
    and classified category IDs.
    """
    order = AmazonOrder(
        order_id="111-5555555-5555555",
        order_date=datetime.date(2026, 10, 1),
        total_amount=80.00,
        items=[
            OrderItem(title="Organic Coffee Beans", price=25.00, quantity=1),
            OrderItem(title="USB-C Fast Charger Cable", price=55.00, quantity=1),
        ],
    )

    tx = BankTransaction(
        id="tx-split-test",
        date=datetime.date(2026, 10, 2),
        amount=-80.00,
        merchant_name="Amazon",
    )

    matches, _, _ = matcher.reconcile([order], [tx])

    assert len(matches) == 1
    update = matches[0].updates[0]
    assert update.splits is not None
    assert len(update.splits) == 2

    # Check that split amounts sum exactly to parent transaction amount
    split_sum = sum(s["amount"] for s in update.splits)
    assert round(split_sum, 2) == -80.00

    # First item should be groceries, second electronics
    assert update.splits[0]["categoryId"] == "cat-groceries-123"
    assert update.splits[1]["categoryId"] == "cat-electronics-456"
    assert update.splits[0]["amount"] == -25.00
    assert update.splits[1]["amount"] == -55.00


def test_multi_retailer_normalized_receipt_matching(matcher):
    """
    Test matching for non-Amazon retailers (Target, Costco) using NormalizedReceipt,
    and verify cross-retailer isolation when two orders have the same amount on the same date.
    """
    from milkweed.models import NormalizedReceipt, NormalizedItem

    target_receipt = NormalizedReceipt(
        order_id="TGT-987654321",
        order_date=datetime.date(2026, 10, 5),
        total_amount=45.50,
        merchant_name="Target",
        order_url_override="https://www.target.com/orders/TGT-987654321",
        items=[
            NormalizedItem(title="Target Household Essentials", price=45.50, quantity=1)
        ],
    )

    amazon_same_amt = NormalizedReceipt(
        order_id="111-9999999-9999999",
        order_date=datetime.date(2026, 10, 5),
        total_amount=45.50,
        merchant_name="Amazon",
        items=[
            NormalizedItem(title="Amazon USB Cable", price=45.50, quantity=1)
        ],
    )

    # Put Amazon tx first in the list to prove Target receipt won't greedily grab the Amazon tx
    amazon_tx = BankTransaction(
        id="tx-amazon-1",
        date=datetime.date(2026, 10, 6),
        amount=-45.50,
        merchant_name="Amazon.com",
    )

    target_tx = BankTransaction(
        id="tx-target-1",
        date=datetime.date(2026, 10, 6),
        amount=-45.50,
        merchant_name="Target Store T-1234",
    )

    matches, unmatched_receipts, unmatched_txs = matcher.reconcile(
        [target_receipt, amazon_same_amt], [amazon_tx, target_tx]
    )

    assert len(matches) == 2
    target_match = next(m for m in matches if m.order.order_id == "TGT-987654321")
    amazon_match = next(m for m in matches if m.order.order_id == "111-9999999-9999999")

    assert target_match.updates[0].transaction_id == "tx-target-1"
    assert "Target Household Essentials" in target_match.updates[0].notes
    assert "https://www.target.com/orders/TGT-987654321" in target_match.updates[0].notes

    assert amazon_match.updates[0].transaction_id == "tx-amazon-1"
    assert "Amazon USB Cable" in amazon_match.updates[0].notes


def test_costco_wholesale_matches_costco_whse_and_split_category_fallback(matcher):
    """
    Test that 'Costco Wholesale' matches bank descriptor 'COSTCO WHSE #0421'
    and splits fall back to parent category when an item's category isn't in Monarch.
    """
    from milkweed.models import NormalizedReceipt, NormalizedItem

    costco_receipt = NormalizedReceipt(
        order_id="CST-555",
        order_date=datetime.date(2026, 10, 10),
        total_amount=50.00,
        merchant_name="Costco Wholesale",
        items=[
            NormalizedItem(title="Kirkland Organic Coffee", price=30.00, quantity=1),
            NormalizedItem(title="Dish Detergent Pods", price=20.00, quantity=1),  # Maps to Home & Garden (missing in fixture)
        ],
    )

    tx = BankTransaction(
        id="tx-costco-whse",
        date=datetime.date(2026, 10, 11),
        amount=-50.00,
        merchant_name="COSTCO WHSE #0421",
        category_id="cat-shopping-default",
    )

    matches, _, _ = matcher.reconcile([costco_receipt], [tx])
    assert len(matches) == 1
    splits = matches[0].updates[0].splits
    assert splits is not None
    assert len(splits) == 2
    assert splits[0]["categoryId"] == "cat-groceries-123"
    assert splits[1]["categoryId"] is not None  # Falls back cleanly instead of None


def test_gift_card_net_charge_and_delivery_tip_and_resolved_refund_tag(classifier):
    custom_matcher = ReconciliationMatcher(
        window_days=14,
        tolerance=0.01,
        retail_sync_tag_id="uuid-tag-retail-sync",
        refund_tag_id="uuid-tag-refund-match",
        delivery_tip_tag_id="uuid-tag-delivery-tip",
        classifier=classifier,
    )

    order = AmazonOrder(
        order_id="WM-GC-TIP-1",
        order_date=datetime.date(2026, 10, 10),
        total_amount=85.00,
        gift_card_amount=25.00,
        tip_amount=8.00,
        refund_amount=15.00,
        merchant_name="Walmart",
        items=[OrderItem(title="Organic Coffee Beans", price=85.00, quantity=1)],
    )

    tx_net = BankTransaction(id="tx-net-60", date=datetime.date(2026, 10, 11), amount=-60.00, merchant_name="Walmart")
    tx_tip = BankTransaction(id="tx-tip-8", date=datetime.date(2026, 10, 12), amount=-8.00, merchant_name="Walmart")
    tx_ref = BankTransaction(id="tx-ref-15", date=datetime.date(2026, 10, 14), amount=15.00, merchant_name="Walmart")

    matches, unmatched_orders, unmatched_txs = custom_matcher.reconcile([order], [tx_net, tx_tip, tx_ref])
    assert len(matches) == 3
    assert len(unmatched_orders) == 0
    assert len(unmatched_txs) == 0

    refund_match = next(m for m in matches if m.tier == MatchTier.TIER_4_REFUND)
    assert "uuid-tag-refund-match" in refund_match.updates[0].tag_ids
    assert "Refund Match" not in refund_match.updates[0].tag_ids

    tip_match = next(m for m in matches if m.tier == MatchTier.TIER_5_DELIVERY_TIP)
    assert "uuid-tag-delivery-tip" in tip_match.updates[0].tag_ids
    assert "Delivery Tip for Walmart Order #WM-GC-TIP-1 - $8.00" in tip_match.updates[0].notes


