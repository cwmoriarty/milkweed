"""
Integration Tests for End-to-End Reconciliation Engine.
======================================================
"""

import datetime
import pytest

from milkweed.models import (
    AmazonOrder,
    BankTransaction,
    MatchTier,
    OrderItem,
    OrderType,
)
from milkweed.monarch_client import MonarchClient
from milkweed.state_store import ReconciliationStateStore
from milkweed.engine import ReconciliationEngine
from milkweed.cli import render_comparison_table


@pytest.fixture
def mock_engine(tmp_path):
    store = ReconciliationStateStore(tmp_path / "engine_test.db")
    client = MonarchClient(token=None)  # token=None for offline/dry-run test
    return ReconciliationEngine(
        monarch_client=client,
        amazon_client=None,
        state_store=store,
        lookback_days=90,
        window_days=14,
        tolerance=0.01,
        dry_run=True,
    )


def test_engine_end_to_end_reconciliation(mock_engine):
    # Prepare orders:
    # 1. Discover card lag order ($120.00)
    # 2. Cent-delta order ($45.99 vs $45.98)
    # 3. Multi-package split order ($200.00 split as $150.00 + $50.00)
    # 4. Digital order ($3.99)
    order1 = AmazonOrder(
        order_id="111-discover",
        order_date=datetime.date(2026, 10, 1),
        total_amount=120.00,
        items=[OrderItem(title="Discover Product", price=120.00)],
    )
    order2 = AmazonOrder(
        order_id="111-cent-delta",
        order_date=datetime.date(2026, 10, 5),
        total_amount=45.99,
        items=[OrderItem(title="Coffee Bags", price=45.99)],
    )
    order3 = AmazonOrder(
        order_id="111-split",
        order_date=datetime.date(2026, 10, 8),
        total_amount=200.00,
        items=[OrderItem(title="Desk Chair", price=150.00), OrderItem(title="Desk Lamp", price=50.00)],
    )
    order4 = AmazonOrder(
        order_id="D01-digital",
        order_date=datetime.date(2026, 10, 12),
        total_amount=3.99,
        order_type=OrderType.DIGITAL,
        items=[OrderItem(title="Prime Video Rental", price=3.99)],
    )

    # Bank transactions
    tx_discover = BankTransaction(
        id="tx-disc", date=datetime.date(2026, 10, 14), amount=-120.00,
        merchant_name="Amazon.com", account_name="Discover Card ...7416"
    )
    tx_delta = BankTransaction(
        id="tx-delta", date=datetime.date(2026, 10, 7), amount=-45.98,  # $0.01 delta
        merchant_name="Amazon.com", account_name="Chase Freedom"
    )
    tx_split1 = BankTransaction(
        id="tx-sp1", date=datetime.date(2026, 10, 9), amount=-150.00,
        merchant_name="Amazon.com", account_name="Amex Gold"
    )
    tx_split2 = BankTransaction(
        id="tx-sp2", date=datetime.date(2026, 10, 10), amount=-50.00,
        merchant_name="Amazon.com", account_name="Amex Gold"
    )
    tx_digital = BankTransaction(
        id="tx-dig", date=datetime.date(2026, 10, 12), amount=-3.99,
        merchant_name="Prime Video", account_name="Chase Sapphire"
    )

    orders = [order1, order2, order3, order4]
    txs = [tx_discover, tx_delta, tx_split1, tx_split2, tx_digital]

    matches, unmatched_orders, unmatched_txs = mock_engine.run(orders=orders, transactions=txs)

    assert len(matches) == 4
    assert len(unmatched_orders) == 0
    assert len(unmatched_txs) == 0

    # Verify table formatting
    table_str = render_comparison_table(matches)
    assert "111-discover" in table_str
    assert "111-cent-delta" in table_str
    assert "111-split" in table_str
    assert "D01-digital" in table_str
    assert "$0.01" in table_str  # Delta column
