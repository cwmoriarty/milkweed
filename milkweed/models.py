"""
Data Models for Amazon-to-Monarch Reconciliation Engine.
========================================================
Defines clean, typed dataclasses for Amazon orders, shipments, items,
bank transactions, match candidates, and reconciliation results.
"""

from __future__ import annotations

import datetime
from dataclasses import dataclass, field
from enum import Enum
from typing import Any, Dict, List, Optional


class OrderType(str, Enum):
    PHYSICAL = "PHYSICAL"
    DIGITAL = "DIGITAL"
    SUBSCRIPTION = "SUBSCRIPTION"


class OrderMatchStatus(str, Enum):
    UNMATCHED = "UNMATCHED"
    PARTIALLY_MATCHED = "PARTIALLY_MATCHED"
    FULLY_MATCHED = "FULLY_MATCHED"


class MatchTier(str, Enum):
    TIER_1_EXACT = "TIER_1_EXACT"                   # 1:1 match within tolerance & dynamic window
    TIER_2_PACKAGE_DIRECT = "TIER_2_PACKAGE_DIRECT" # Direct 1:1 match to an individual shipment package
    TIER_2_SUBSET_SUM = "TIER_2_SUBSET_SUM"         # Multi-charge subset-sum temporal cluster match
    TIER_3_DIGITAL = "TIER_3_DIGITAL"               # Digital media / subscription rule match
    TIER_4_REFUND = "TIER_4_REFUND"                 # Refund / Return credit match
    TIER_5_DELIVERY_TIP = "TIER_5_DELIVERY_TIP"     # Standalone delivery driver tip match


@dataclass
class OrderItem:
    """A single product line item in an Amazon order."""
    title: str
    price: float
    quantity: int = 1
    asin: Optional[str] = None
    category_hint: Optional[str] = None
    item_url: Optional[str] = None

    @property
    def total_price(self) -> float:
        return round(self.price * self.quantity, 2)


@dataclass
class ShipmentPackage:
    """A distinct shipment package departing a fulfillment center."""
    package_id: str
    items: List[OrderItem] = field(default_factory=list)
    subtotal: float = 0.0
    tracking_number: Optional[str] = None
    ship_date: Optional[datetime.date] = None
    matched_transaction_id: Optional[str] = None

    @property
    def computed_subtotal(self) -> float:
        if self.subtotal > 0:
            return round(self.subtotal, 2)
        return round(sum(i.total_price for i in self.items), 2)


@dataclass
class AmazonOrder:
    """A retail order, which may contain multiple shipments, gift cards, or tips."""
    order_id: str
    order_date: datetime.date
    total_amount: float
    refund_amount: Optional[float] = None
    gift_card_amount: Optional[float] = None
    net_charged_amount: Optional[float] = None
    tip_amount: Optional[float] = None
    order_type: OrderType = OrderType.PHYSICAL
    items: List[OrderItem] = field(default_factory=list)
    packages: List[ShipmentPackage] = field(default_factory=list)
    status: OrderMatchStatus = OrderMatchStatus.UNMATCHED
    payment_method: Optional[str] = None  # e.g. "Discover ending in 7416"
    merchant_name: str = "Amazon"
    order_url_override: Optional[str] = None
    raw_data: Dict[str, Any] = field(default_factory=dict)

    @property
    def effective_charge_amount(self) -> float:
        if self.net_charged_amount is not None:
            return round(max(0.0, self.net_charged_amount), 2)
        if self.gift_card_amount is not None and self.gift_card_amount > 0 and self.total_amount > 0:
            if self.gift_card_amount >= self.total_amount:
                return 0.0
            return round(self.total_amount - self.gift_card_amount, 2)
        return round(self.total_amount, 2)

    @property
    def order_url(self) -> str:
        if self.order_url_override:
            return self.order_url_override
        if self.merchant_name == "Amazon":
            return f"https://www.amazon.com/gp/your-account/order-details?orderID={self.order_id}"
        return ""


@dataclass
class BankTransaction:
    """A bank/credit card transaction imported into Monarch Money."""
    id: str
    date: datetime.date
    amount: float  # Signed in Monarch: outflow is negative (e.g. -23.78)
    merchant_name: str
    account_name: Optional[str] = None
    account_id: Optional[str] = None
    category_id: Optional[str] = None
    category_name: Optional[str] = None
    notes: Optional[str] = None
    tag_ids: List[str] = field(default_factory=list)
    is_pending: bool = False
    original_description: Optional[str] = None
    has_split_transactions: bool = False

    @property
    def abs_amount(self) -> float:
        return round(abs(self.amount), 2)

    @property
    def is_credit(self) -> bool:
        return self.amount > 0

    @property
    def is_discover(self) -> bool:
        combined = f"{self.account_name or ''} {self.merchant_name or ''} {self.original_description or ''}".lower()
        return "discover" in combined

    @property
    def is_amex(self) -> bool:
        combined = f"{self.account_name or ''} {self.merchant_name or ''} {self.original_description or ''}".lower()
        return "amex" in combined or "american express" in combined


@dataclass
class TransactionUpdate:
    """Proposed update for a Monarch Money transaction."""
    transaction_id: str
    tag_ids: List[str]
    notes: str
    category_id: Optional[str] = None
    merchant_id: Optional[str] = None
    splits: Optional[List[Dict[str, Any]]] = None


@dataclass
class MatchResult:
    """The reconciliation result binding one or more bank transactions to an Amazon order."""
    order: AmazonOrder
    transactions: List[BankTransaction]
    tier: MatchTier
    matched_amount: float
    delta: float  # abs(order.total_amount - sum(abs(tx.amount)))
    package: Optional[ShipmentPackage] = None  # Populated if matched to a specific package
    updates: List[TransactionUpdate] = field(default_factory=list)

    @property
    def is_split_shipment(self) -> bool:
        return len(self.transactions) > 1 or self.package is not None


# Backward-compatible and generalized aliases for multi-retailer support
NormalizedReceipt = AmazonOrder
NormalizedItem = OrderItem

