"""
Persistent Idempotent State Machine & Rolling Lookback Store.
=============================================================
Manages reconciliation state in SQLite to prevent race conditions,
state poisoning, and duplicate updates.
"""

from __future__ import annotations

import datetime
import json
import sqlite3
from pathlib import Path
from typing import Dict, List, Optional, Set

from milkweed.models import (
    AmazonOrder,
    BankTransaction,
    MatchResult,
    MatchTier,
    OrderItem,
    OrderMatchStatus,
    OrderType,
    ShipmentPackage,
)

DEFAULT_DB_PATH = Path.home() / ".milkweed" / "reconciliation_state.db"


class ReconciliationStateStore:
    """SQLite-backed state machine for persistent order reconciliation."""

    def __init__(self, db_path: Optional[Path] = None):
        self.db_path = db_path or DEFAULT_DB_PATH
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._init_db()

    def _get_connection(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.db_path))
        conn.row_factory = sqlite3.Row
        return conn

    def _init_db(self) -> None:
        """Initialize database schema with idempotent table creation."""
        with self._get_connection() as conn:
            conn.executescript("""
            CREATE TABLE IF NOT EXISTS sync_orders (
                order_id TEXT PRIMARY KEY,
                order_date TEXT NOT NULL,
                total_amount REAL NOT NULL,
                order_type TEXT NOT NULL,
                status TEXT NOT NULL,
                items_json TEXT,
                packages_json TEXT,
                raw_json TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS sync_transactions (
                transaction_id TEXT PRIMARY KEY,
                date TEXT NOT NULL,
                amount REAL NOT NULL,
                merchant_name TEXT NOT NULL,
                account_name TEXT,
                notes TEXT,
                status TEXT NOT NULL,
                first_seen_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS sync_matches (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                order_id TEXT NOT NULL,
                transaction_id TEXT NOT NULL,
                tier TEXT NOT NULL,
                matched_amount REAL NOT NULL,
                delta REAL NOT NULL,
                matched_at TEXT NOT NULL,
                FOREIGN KEY (order_id) REFERENCES sync_orders(order_id),
                FOREIGN KEY (transaction_id) REFERENCES sync_transactions(transaction_id),
                UNIQUE(order_id, transaction_id)
            );

            CREATE INDEX IF NOT EXISTS idx_orders_status ON sync_orders(status);
            CREATE INDEX IF NOT EXISTS idx_orders_date ON sync_orders(order_date);
            CREATE INDEX IF NOT EXISTS idx_tx_status ON sync_transactions(status);
            CREATE INDEX IF NOT EXISTS idx_tx_date ON sync_transactions(date);
            """)

    def save_orders(self, orders: List[AmazonOrder]) -> None:
        """Idempotently save or update Amazon orders without resetting matched status."""
        now = datetime.datetime.now(datetime.timezone.utc).isoformat()
        with self._get_connection() as conn:
            for o in orders:
                # Do not downgrade status if already fully matched
                existing = conn.execute(
                    "SELECT status FROM sync_orders WHERE order_id = ?", (o.order_id,)
                ).fetchone()

                status = o.status.value
                if existing and existing["status"] == OrderMatchStatus.FULLY_MATCHED.value:
                    status = OrderMatchStatus.FULLY_MATCHED.value

                items_json = json.dumps([
                    {
                        "title": i.title,
                        "price": i.price,
                        "quantity": i.quantity,
                        "asin": i.asin,
                        "category_hint": i.category_hint,
                        "item_url": i.item_url,
                    }
                    for i in o.items
                ])
                packages_json = json.dumps([
                    {
                        "package_id": p.package_id,
                        "subtotal": p.subtotal,
                        "tracking": p.tracking_number,
                        "ship_date": p.ship_date.isoformat() if p.ship_date else None,
                        "matched_transaction_id": p.matched_transaction_id,
                        "items": [
                            {
                                "title": i.title,
                                "price": i.price,
                                "quantity": i.quantity,
                                "asin": i.asin,
                                "category_hint": i.category_hint,
                                "item_url": i.item_url,
                            }
                            for i in p.items
                        ],
                    }
                    for p in o.packages
                ])

                raw_payload = dict(o.raw_data or {})
                raw_payload["merchant_name"] = o.merchant_name
                if o.order_url_override:
                    raw_payload["order_url_override"] = o.order_url_override
                for field_name in ("gift_card_amount", "net_charged_amount", "tip_amount", "refund_amount", "payment_method"):
                    val = getattr(o, field_name, None)
                    if val is not None:
                        raw_payload[field_name] = val

                conn.execute("""
                INSERT INTO sync_orders (
                    order_id, order_date, total_amount, order_type, status,
                    items_json, packages_json, raw_json, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(order_id) DO UPDATE SET
                    total_amount = excluded.total_amount,
                    items_json = excluded.items_json,
                    packages_json = excluded.packages_json,
                    raw_json = excluded.raw_json,
                    updated_at = excluded.updated_at
                """, (
                    o.order_id,
                    o.order_date.isoformat(),
                    o.total_amount,
                    o.order_type.value,
                    status,
                    items_json,
                    packages_json,
                    json.dumps(raw_payload),
                    now,
                    now,
                ))

    def save_transactions(self, transactions: List[BankTransaction]) -> None:
        """Store incoming bank transactions."""
        now = datetime.datetime.now(datetime.timezone.utc).isoformat()
        with self._get_connection() as conn:
            for tx in transactions:
                conn.execute("""
                INSERT INTO sync_transactions (
                    transaction_id, date, amount, merchant_name, account_name,
                    notes, status, first_seen_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, 'UNMATCHED', ?, ?)
                ON CONFLICT(transaction_id) DO UPDATE SET
                    date = excluded.date,
                    amount = excluded.amount,
                    merchant_name = excluded.merchant_name,
                    account_name = excluded.account_name,
                    notes = excluded.notes,
                    updated_at = excluded.updated_at
                """, (
                    tx.id,
                    tx.date.isoformat(),
                    tx.amount,
                    tx.merchant_name,
                    tx.account_name or "",
                    tx.notes or "",
                    now,
                    now,
                ))

    def record_matches(self, matches: List[MatchResult]) -> None:
        """Record matches, update order and transaction statuses."""
        now = datetime.datetime.now(datetime.timezone.utc).isoformat()
        with self._get_connection() as conn:
            for match in matches:
                for tx in match.transactions:
                    conn.execute("""
                    INSERT OR IGNORE INTO sync_matches (
                        order_id, transaction_id, tier, matched_amount, delta, matched_at
                    ) VALUES (?, ?, ?, ?, ?, ?)
                    """, (
                        match.order.order_id,
                        tx.id,
                        match.tier.value,
                        match.matched_amount,
                        match.delta,
                        now,
                    ))

                    # Update transaction status
                    conn.execute("""
                    UPDATE sync_transactions SET status = 'MATCHED', updated_at = ?
                    WHERE transaction_id = ?
                    """, (now, tx.id))

                # Update order status
                conn.execute("""
                UPDATE sync_orders SET status = ?, updated_at = ?
                WHERE order_id = ?
                """, (match.order.status.value, now, match.order.order_id))

    def get_unmatched_orders(self, lookback_days: int = 90) -> List[AmazonOrder]:
        """Fetch orders within rolling lookback window that are not fully matched."""
        cutoff = (datetime.date.today() - datetime.timedelta(days=lookback_days)).isoformat()
        with self._get_connection() as conn:
            rows = conn.execute("""
            SELECT * FROM sync_orders
            WHERE status != 'FULLY_MATCHED' AND order_date >= ?
            ORDER BY order_date ASC
            """, (cutoff,)).fetchall()

            orders: List[AmazonOrder] = []
            for r in rows:
                items_data = json.loads(r["items_json"] or "[]")
                items = [OrderItem(**i) for i in items_data]

                packages_data = json.loads(r["packages_json"] or "[]")
                packages = []
                for p in packages_data:
                    pkg_items = [OrderItem(**i) for i in p.get("items", [])]
                    ship_date_raw = p.get("ship_date")
                    packages.append(ShipmentPackage(
                        package_id=p["package_id"],
                        items=pkg_items,
                        subtotal=p.get("subtotal", 0.0),
                        tracking_number=p.get("tracking"),
                        ship_date=datetime.date.fromisoformat(ship_date_raw) if ship_date_raw else None,
                        matched_transaction_id=p.get("matched_transaction_id"),
                    ))

                raw_payload = json.loads(r["raw_json"] or "{}")
                orders.append(AmazonOrder(
                    order_id=r["order_id"],
                    order_date=datetime.date.fromisoformat(r["order_date"]),
                    total_amount=r["total_amount"],
                    refund_amount=raw_payload.get("refund_amount"),
                    gift_card_amount=raw_payload.get("gift_card_amount"),
                    net_charged_amount=raw_payload.get("net_charged_amount"),
                    tip_amount=raw_payload.get("tip_amount"),
                    payment_method=raw_payload.get("payment_method"),
                    order_type=OrderType(r["order_type"]),
                    status=OrderMatchStatus(r["status"]),
                    items=items,
                    packages=packages,
                    merchant_name=raw_payload.get("merchant_name", "Amazon"),
                    order_url_override=raw_payload.get("order_url_override"),
                    raw_data=raw_payload,
                ))
            return orders

    def get_matched_transaction_ids(self) -> Set[str]:
        """Return set of transaction IDs that have already been matched."""
        with self._get_connection() as conn:
            rows = conn.execute("SELECT DISTINCT transaction_id FROM sync_matches").fetchall()
            return {r["transaction_id"] for r in rows}

    def get_matched_order_ids(self) -> Set[str]:
        """Return set of fully matched order IDs."""
        with self._get_connection() as conn:
            rows = conn.execute(
                "SELECT order_id FROM sync_orders WHERE status = 'FULLY_MATCHED'"
            ).fetchall()
            return {r["order_id"] for r in rows}
