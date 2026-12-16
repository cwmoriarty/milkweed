"""
Amazon Adapter for Order Extraction, Package Shipments, & Payment Captures.
==========================================================================
Supports:
  - Amazon Payment Captures Feed (/cpe/yourpayments/transactions)
  - Shipment Package Decomposition (/gp/your-account/order-details?orderID=...)
  - Physical Order History (/gp/your-account/order-history)
  - Digital Media & Subscriptions (/gp/your-account/order-history?opt=digital)
  - Printable Invoices (/gp/css/summary/print.html?orderID=...)
"""

from __future__ import annotations

import datetime
import json
import logging
import re
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import requests
from bs4 import BeautifulSoup

from milkweed.models import (
    AmazonOrder,
    OrderItem,
    OrderMatchStatus,
    OrderType,
    ShipmentPackage,
)

logger = logging.getLogger(__name__)

AMAZON_BASE = "https://www.amazon.com"
ORDER_HISTORY_URL = f"{AMAZON_BASE}/gp/your-account/order-history"
ORDER_DETAILS_URL = f"{AMAZON_BASE}/your-orders/order-details"
DEFAULT_COOKIE_PATH = Path.home() / ".milkweed" / "cookies.json"


class AmazonClient:
    """Robust session-based client for scraping Amazon orders, shipments, and payments."""

    def __init__(self, cookies: Optional[Dict[str, str]] = None, cookie_file: Optional[Path] = None):
        self.session = requests.Session()
        self.session.headers.update({
            "User-Agent": (
                "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
                "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36"
            ),
            "Accept-Language": "en-US,en;q=0.9",
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        })

        resolved_cookies = cookies or self._load_cookies(cookie_file or DEFAULT_COOKIE_PATH)
        self.session.cookies.update(resolved_cookies)

    def _load_cookies(self, path: Path) -> Dict[str, str]:
        if not path.is_file():
            logger.warning(f"Cookie file not found at {path}")
            return {}
        try:
            with open(path, "r", encoding="utf-8") as f:
                data = json.load(f)
                if isinstance(data, dict):
                    return data
                elif isinstance(data, list):
                    return {c["name"]: c["value"] for c in data if "name" in c and "value" in c}
        except Exception as e:
            logger.error(f"Failed to read cookies from {path}: {e}")
        return {}

    def is_authenticated(self) -> bool:
        """Verify if current session cookies are authenticated with Amazon."""
        try:
            resp = self.session.get(ORDER_HISTORY_URL, timeout=15)
            if resp.status_code == 200 and "ap_signin" not in resp.url and "Sign-In" not in resp.text:
                return True
        except Exception:
            pass
        return False

    def fetch_orders(
        self,
        lookback_days: int = 90,
        include_digital: bool = True,
        max_orders: int = 50,
    ) -> List[AmazonOrder]:
        """
        Fetch physical and digital orders within the lookback window.
        Uses package-level parsing when available.
        """
        orders: List[AmazonOrder] = []
        earliest_date = datetime.date.today() - datetime.timedelta(days=lookback_days)

        # 1. Fetch Physical Orders
        physical_orders = self._fetch_physical_orders(earliest_date, max_orders)
        orders.extend(physical_orders)

        # 2. Fetch Digital Orders (if requested)
        if include_digital:
            digital_orders = self._fetch_digital_orders(earliest_date, max_orders=max_orders // 2)
            orders.extend(digital_orders)

        # Sort newest to oldest
        orders.sort(key=lambda o: o.order_date, reverse=True)
        return orders[:max_orders]

    def _fetch_physical_orders(self, earliest_date: datetime.date, max_orders: int) -> List[AmazonOrder]:
        """Scrape physical order cards and details."""
        orders: List[AmazonOrder] = []
        page = 1
        has_more = True

        while has_more and len(orders) < max_orders:
            params = {}
            if page > 1:
                params["startIndex"] = str((page - 1) * 10)

            try:
                resp = self.session.get(ORDER_HISTORY_URL, params=params, timeout=20)
                if resp.status_code != 200:
                    break

                soup = BeautifulSoup(resp.text, "html.parser")
                cards = soup.select(".js-order-card, .order-card")
                if not cards:
                    break

                for card in cards:
                    order = self._parse_order_card(card)
                    if not order:
                        continue

                    if order.order_date < earliest_date:
                        has_more = False
                        break

                    # Fetch package-level shipments for multi-item physical orders
                    if len(order.items) > 1 or not order.packages:
                        self._enrich_order_packages(order)

                    orders.append(order)
                    if len(orders) >= max_orders:
                        break

                page += 1
            except Exception as e:
                logger.error(f"Error fetching order page {page}: {e}")
                break

        return orders

    def _parse_order_card(self, card: BeautifulSoup) -> Optional[AmazonOrder]:
        """Parse order card HTML into an AmazonOrder entity."""
        try:
            # Extract Order ID
            link = card.select_one('a[href*="orderID="]')
            if not link or "href" not in link.attrs:
                return None
            m = re.search(r"orderID=([0-9]{3}-[0-9]{7}-[0-9]{7})", link["href"])
            if not m:
                return None
            order_id = m.group(1)

            # Skip grocery orders
            card_text = card.get_text()
            if "Whole Foods Market" in card_text or "Amazon Fresh" in card_text:
                return None

            # Extract Order Date (skip undated cards instead of stamping today)
            order_date: Optional[datetime.date] = None
            for span in card.select("span"):
                text = span.get_text().strip()
                parsed = self._try_parse_date(text)
                if parsed:
                    order_date = parsed
                    break
            if order_date is None:
                return None

            # Extract Total Amount
            total_amount = 0.0
            price_match = re.search(r"\$([0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]{2})?)", card_text)
            if price_match:
                total_amount = float(price_match.group(1).replace(",", ""))

            # Extract Items (filter out empty thumbnail anchor links before counting)
            items: List[OrderItem] = []
            seen_titles: set[str] = set()
            item_links = card.select('a[href*="/dp/"], a[href*="/gp/product/"]')
            for il in item_links:
                title = il.get_text().strip()
                if not title or len(title) < 3 or title in seen_titles:
                    continue
                seen_titles.add(title)
                asin = None
                m_asin = re.search(r"/(?:dp|product)/([A-Z0-9]{10})", il.get("href", ""))
                if m_asin:
                    asin = m_asin.group(1)

                items.append(OrderItem(
                    title=title,
                    price=0.0,
                    quantity=1,
                    asin=asin,
                ))
            if len(items) == 1:
                items[0].price = total_amount

            return AmazonOrder(
                order_id=order_id,
                order_date=order_date,
                total_amount=total_amount,
                order_type=OrderType.PHYSICAL,
                items=items,
            )
        except Exception as e:
            logger.debug(f"Failed to parse order card: {e}")
            return None

    def _enrich_order_packages(self, order: AmazonOrder) -> None:
        """Fetch order details to extract package-level shipments and subtotals."""
        try:
            url = f"{ORDER_DETAILS_URL}?orderID={order.order_id}"
            resp = self.session.get(url, timeout=20)
            if resp.status_code != 200:
                return

            soup = BeautifulSoup(resp.text, "html.parser")
            shipment_containers = soup.select(".shipment, .shipment-box, .shipment-is-delivered")
            if not shipment_containers:
                return

            packages: List[ShipmentPackage] = []
            for idx, sc in enumerate(shipment_containers, start=1):
                pkg_items: List[OrderItem] = []
                for item_elem in sc.select(".shipment-item, .a-fixed-left-grid-col.a-col-right"):
                    title_elem = item_elem.select_one("a.a-link-normal")
                    title = title_elem.get_text().strip() if title_elem else "Amazon Item"
                    price_elem = item_elem.select_one(".a-color-price, .a-price .a-offscreen")
                    price = 0.0
                    if price_elem:
                        m_price = re.search(r"\$([0-9]{1,3}(?:,[0-9]{3})*\.[0-9]{2})", price_elem.get_text())
                        if m_price:
                            price = float(m_price.group(1).replace(",", ""))

                    pkg_items.append(OrderItem(title=title, price=price, quantity=1))

                subtotal = sum(i.total_price for i in pkg_items)
                tracking_elem = sc.select_one('a[href*="ship-track"]')
                tracking = tracking_elem.get_text().strip() if tracking_elem else None

                packages.append(ShipmentPackage(
                    package_id=f"PKG-{idx}",
                    items=pkg_items,
                    subtotal=round(subtotal, 2),
                    tracking_number=tracking,
                    ship_date=order.order_date,
                ))

            if packages:
                order.packages = packages
        except Exception as e:
            logger.debug(f"Could not enrich packages for {order.order_id}: {e}")

    def _fetch_digital_orders(self, earliest_date: datetime.date, max_orders: int) -> List[AmazonOrder]:
        """Scrape digital order history (Kindle, Prime Video rentals, Subscriptions)."""
        orders: List[AmazonOrder] = []
        try:
            url = f"{ORDER_HISTORY_URL}?opt=digital"
            resp = self.session.get(url, timeout=20)
            if resp.status_code != 200:
                return orders

            soup = BeautifulSoup(resp.text, "html.parser")
            cards = soup.select(".js-order-card, .order-card")
            for card in cards:
                order_link = card.select_one('a[href*="orderID="]')
                if not order_link:
                    continue
                m = re.search(r"orderID=(D[0-9]{2}-[0-9]+-[0-9]+|[0-9]{3}-[0-9]{7}-[0-9]{7})", order_link["href"])
                if not m:
                    continue
                order_id = m.group(1)

                card_text = card.get_text()
                price_match = re.search(r"\$([0-9]{1,3}(?:,[0-9]{3})*\.[0-9]{2})", card_text)
                total = float(price_match.group(1).replace(",", "")) if price_match else 0.0

                order_date: Optional[datetime.date] = None
                for s in card.select("span"):
                    parsed = self._try_parse_date(s.get_text().strip())
                    if parsed:
                        order_date = parsed
                        break

                if order_date is None or order_date < earliest_date:
                    continue

                # Determine digital title & order type
                title_elem = card.select_one('a[href*="/dp/"], a[href*="video"]')
                title = title_elem.get_text().strip() if title_elem else "Digital Order"
                order_type = OrderType.SUBSCRIPTION if any(w in title.lower() for w in ("channel", "unlimited", "membership")) else OrderType.DIGITAL

                orders.append(AmazonOrder(
                    order_id=order_id,
                    order_date=order_date,
                    total_amount=total,
                    order_type=order_type,
                    items=[OrderItem(title=title, price=total, quantity=1)],
                ))
                if len(orders) >= max_orders:
                    break
        except Exception as e:
            logger.debug(f"Error fetching digital orders: {e}")

        return orders

    def _try_parse_date(self, text: str) -> Optional[datetime.date]:
        """Attempt to parse date strings like 'October 12, 2026' or '12 Oct 2026'."""
        for fmt in ("%B %d, %Y", "%b %d, %Y", "%d %B %Y", "%d %b %Y"):
            try:
                return datetime.datetime.strptime(text, fmt).date()
            except ValueError:
                pass
        return None
