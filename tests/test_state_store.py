"""
Unit Tests for Reconciliation State Store.
==========================================
Tests idempotence, rolling lookback window, and state preservation.
"""

import datetime
import pytest

from milkweed.models import (
    AmazonOrder,
    BankTransaction,
    MatchResult,
    MatchTier,
    OrderItem,
    OrderMatchStatus,
    OrderType,
)
from milkweed.state_store import ReconciliationStateStore


@pytest.fixture
def temp_store(tmp_path):
    db_file = tmp_path / "test_state.db"
    return ReconciliationStateStore(db_file)


def test_idempotent_order_saving_and_status_preservation(temp_store):
    order_day = datetime.date.today() - datetime.timedelta(days=10)
    order = AmazonOrder(
        order_id="111-0000000-0000001",
        order_date=order_day,
        total_amount=50.00,
        items=[OrderItem(title="Item A", price=50.00, quantity=1)],
    )

    temp_store.save_orders([order])
    unmatched = temp_store.get_unmatched_orders(lookback_days=90)
    assert len(unmatched) == 1
    assert unmatched[0].order_id == "111-0000000-0000001"

    # Match the order
    tx = BankTransaction(
        id="tx-1",
        date=order_day + datetime.timedelta(days=2),
        amount=-50.00,
        merchant_name="Amazon",
    )
    temp_store.save_transactions([tx])

    order.status = OrderMatchStatus.FULLY_MATCHED
    match = MatchResult(
        order=order,
        transactions=[tx],
        tier=MatchTier.TIER_1_EXACT,
        matched_amount=50.00,
        delta=0.0,
    )
    temp_store.record_matches([match])

    # Ensure it's now in matched orders
    matched_ids = temp_store.get_matched_order_ids()
    assert "111-0000000-0000001" in matched_ids

    # Re-saving order with default UNMATCHED status MUST NOT downgrade the status in SQLite
    order_reimport = AmazonOrder(
        order_id="111-0000000-0000001",
        order_date=order_day,
        total_amount=50.00,
        status=OrderMatchStatus.UNMATCHED,
    )
    temp_store.save_orders([order_reimport])

    unmatched_after = temp_store.get_unmatched_orders(lookback_days=90)
    assert len(unmatched_after) == 0
    assert "111-0000000-0000001" in temp_store.get_matched_order_ids()


def test_rolling_lookback_window(temp_store):
    today = datetime.date.today()
    recent_order = AmazonOrder(
        order_id="111-recent",
        order_date=today - datetime.timedelta(days=10),
        total_amount=25.00,
    )
    old_order = AmazonOrder(
        order_id="111-old",
        order_date=today - datetime.timedelta(days=120),
        total_amount=25.00,
    )

    temp_store.save_orders([recent_order, old_order])

    # 90 day lookback should only return recent_order
    unmatched_90 = temp_store.get_unmatched_orders(lookback_days=90)
    assert len(unmatched_90) == 1
    assert unmatched_90[0].order_id == "111-recent"

    # 150 day lookback should return both
    unmatched_150 = temp_store.get_unmatched_orders(lookback_days=150)
    assert len(unmatched_150) == 2


def test_state_store_preserves_multi_retailer_metadata(temp_store):
    from milkweed.models import NormalizedReceipt

    costco_order = NormalizedReceipt(
        order_id="COSTCO-998877",
        order_date=datetime.date.today() - datetime.timedelta(days=5),
        total_amount=142.30,
        merchant_name="Costco Wholesale",
        order_url_override="https://www.costco.com/OrderStatusView?orderNumber=COSTCO-998877",
        items=[OrderItem(title="Kirkland Signature Olive Oil", price=24.99, quantity=1)],
    )

    temp_store.save_orders([costco_order])
    loaded = temp_store.get_unmatched_orders(lookback_days=30)

    assert len(loaded) == 1
    assert loaded[0].merchant_name == "Costco Wholesale"
    assert loaded[0].order_url == "https://www.costco.com/OrderStatusView?orderNumber=COSTCO-998877"

