"""
Category Mapper & Classifier for Amazon Purchases.
===================================================
Classifies product titles, departments, and digital order types into
standard Monarch Money category names and matches them to household category IDs.
"""

from __future__ import annotations

import re
from typing import Dict, List, Optional, Tuple


# Default fallback category mappings (case-insensitive keyword matching)
DEFAULT_CATEGORY_RULES: List[Tuple[str, List[str]]] = [
    ("Groceries", [
        "organic", "coffee", "tea", "snack", "cereal", "sauce", "pasta", "spice",
        "seasoning", "protein bar", "chocolate", "candy", "cookie", "olive oil",
        "whole foods", "fresh", "beverage", "soda", "drink", "honey", "flour",
        "sugar", "nuts", "almonds", "cashews", "peanut butter", "granola"
    ]),
    ("Electronics", [
        "cable", "usb", "charger", "hdmi", "adapter", "battery", "batteries",
        "headphone", "earbud", "bluetooth", "wireless", "keyboard", "mouse",
        "monitor", "laptop", "tablet", "apple", "anker", "samsung", "charger",
        "power bank", "router", "ethernet", "webcam", "microphone", "speaker"
    ]),
    ("Entertainment", [
        "prime video", "rent", "rental", "movie", "video on demand", "stream",
        "blu-ray", "dvd", "paramount+", "hbo max", "max subscription", "starz", "mgm+", "showtime"
    ]),
    ("Subscriptions", [
        "subscribe & save", "subscription", "channel", "prime membership",
        "monthly", "annual subscription", "kindle unlimited", "audible"
    ]),
    ("Books", [
        "kindle edition", "ebook", "hardcover", "paperback", "book", "novel",
        "audiobook", "audible", "comic", "manga"
    ]),
    ("Personal Care", [
        "shampoo", "conditioner", "soap", "body wash", "toothpaste", "toothbrush",
        "floss", "deodorant", "lotion", "moisturizer", "sunscreen", "razor",
        "shaving", "vitamins", "supplement", "lip balm", "skincare", "cosmetics"
    ]),
    ("Home & Garden", [
        "kitchen", "cookware", "pan", "pot", "knife", "towel", "sheet", "pillow",
        "blanket", "curtain", "lamp", "light bulb", "led", "storage", "organizer",
        "trash can", "cleaning", "detergent", "vacuum", "mop", "sponge", "garden",
        "plant", "hose", "lawn", "tool", "drill", "screw"
    ]),
    ("Pets", [
        "dog", "cat", "pet", "kibble", "treats", "leash", "collar", "litter",
        "chew", "flea", "aquarium", "bird"
    ]),
    ("Clothing", [
        "shirt", "pants", "jeans", "jacket", "coat", "hoodie", "sweater", "sock",
        "socks", "underwear", "shoes", "sneakers", "boots", "belt", "hat", "cap"
    ]),
    ("Fitness", [
        "yoga", "dumbbell", "weights", "resistance band", "exercise", "workout",
        "gym", "running", "foam roller", "mat", "sports"
    ]),
    ("Auto Maintenance", [
        "wiper", "motor oil", "oil filter", "air filter", "car", "tire", "windshield", "brake",
        "automotive", "spark plug", "coolant"
    ]),
]


class CategoryClassifier:
    """Classifies Amazon products into Monarch category IDs."""

    def __init__(self, monarch_categories: Optional[List[Dict[str, str]]] = None):
        """
        :param monarch_categories: List of dicts like [{"id": "...", "name": "Groceries"}, ...]
        """
        self.category_name_to_id: Dict[str, str] = {}
        if monarch_categories:
            for cat in monarch_categories:
                name = cat.get("name", "").strip().lower()
                cat_id = cat.get("id")
                if name and cat_id:
                    self.category_name_to_id[name] = cat_id

    def classify_title(self, title: str) -> Optional[str]:
        """Returns the best matched category name based on item title."""
        title_lower = title.lower()

        # Check explicit rules
        for category_name, keywords in DEFAULT_CATEGORY_RULES:
            for kw in keywords:
                # Non-alphanumeric-safe word boundary matching (supports Paramount+, MGM+)
                if re.search(r"(?<![a-z0-9])" + re.escape(kw) + r"(?![a-z0-9])", title_lower):
                    return category_name

        return "Shopping"

    def get_category_id(self, category_name: str) -> Optional[str]:
        """Resolves category name to Monarch category ID if available."""
        name_lower = category_name.lower()
        if name_lower in self.category_name_to_id:
            return self.category_name_to_id[name_lower]

        # Fuzzy fallback (e.g. "Groceries" matches "Grocery")
        for stored_name, cat_id in self.category_name_to_id.items():
            if stored_name.startswith(name_lower) or name_lower.startswith(stored_name):
                return cat_id

        return None
