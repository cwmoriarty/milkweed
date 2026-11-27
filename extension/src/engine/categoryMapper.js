/**
 * Category Taxonomy Mapper.
 * Maps product titles and descriptors to specific Monarch Money categories.
 */

const CATEGORY_RULES = [
  {
    category: "Groceries",
    keywords: [
      "food", "snack", "coffee", "tea", "organic", "seasoning", "sauce",
      "spice", "cereal", "candy", "protein", "bars", "apricot", "gummy",
      "soda", "whole foods", "amazon fresh", "roast", "salmon", "adobo",
      "milk", "water", "grocery", "groceries"
    ],
  },
  {
    category: "Fitness",
    keywords: [
      "yoga", "bolster", "protein powder", "whey", "workout",
      "weights", "gym", "dumbbell", "fitness", "exercise", "creatine"
    ],
  },
  {
    category: "Home Supplies",
    keywords: [
      "dish soap", "dawn", "detergent", "paper towel", "tissue", "cleaner",
      "sponge", "trash bags", "battery", "batteries", "light bulb", "swiffer",
      "towel", "blanket", "pillow"
    ],
  },
  {
    category: "Electronics & Software",
    keywords: [
      "synthesizer", "sequencer", "cable", "usb", "usb-c", "charger", "router",
      "wifi", "adapter", "battery pack", "power bank", "bluetooth",
      "laptop", "macbook", "headphone", "headphones", "monitor", "label maker"
    ],
  },
  {
    category: "Clothing",
    keywords: [
      "shirt", "pants", "shoes", "clogs", "socks", "hoodie", "jacket",
      "sweater", "hat", "belt", "shorts", "boots", "slippers", "fleece"
    ],
  },
  {
    category: "Books",
    keywords: [
      "book", "novel", "hardcover", "paperback", "history of", "edition",
      "author", "kindle", "audiobook"
    ],
  },
  {
    category: "Auto Maintenance",
    keywords: [
      "wiper", "wiper blade", "motor oil", "filter", "engine air filter",
      "spark plug", "car mount", "headlight"
    ],
  },
  {
    category: "Personal Care",
    keywords: [
      "shampoo", "conditioner", "soap", "body wash", "toothpaste", "floss",
      "skincare", "lotion", "deodorant", "face paint", "cotton swabs"
    ],
  },
  {
    category: "Pet Food & Supplies",
    keywords: [
      "cat food", "dog food", "pet", "litter", "leash", "chew toy", "treats"
    ],
  },
];

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const COMPILED_RULES = CATEGORY_RULES.map(rule => ({
  category: rule.category,
  patterns: rule.keywords.map(kw => new RegExp(`\\b${escapeRegex(kw)}\\b`, "i")),
}));

export function mapItemToCategory(title) {
  if (!title) return "Shopping";

  for (const rule of COMPILED_RULES) {
    for (const pattern of rule.patterns) {
      if (pattern.test(title)) {
        return rule.category;
      }
    }
  }

  return "Shopping";
}
