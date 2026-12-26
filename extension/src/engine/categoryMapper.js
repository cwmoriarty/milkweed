/**
 * Category Taxonomy Mapper.
 * Maps product titles, retail departments, and user-learned keyword overrides
 * to Monarch Money spending categories using word-boundary-safe patterns.
 */

const CATEGORY_RULES = [
  {
    category: "Kids & Baby",
    keywords: [
      "diaper", "diapers", "pampers", "huggies", "baby wipes", "infant", "toddler",
      "stroller", "car seat", "pacifier", "baby bottle", "formula", "onesie", "bib",
      "crib", "bassinet", "baby monitor"
    ],
  },
  {
    category: "Pet Food & Supplies",
    keywords: [
      "cat food", "dog food", "kibble", "pet", "puppy", "kitten", "litter",
      "cat litter", "leash", "collar", "harness", "chew toy", "treats", "dog treats",
      "poop bags", "flea", "tick", "aquarium", "bird seed"
    ],
  },
  {
    category: "Healthcare & Medical",
    keywords: [
      "ibuprofen", "advil", "tylenol", "acetaminophen", "allergy", "zyrtec", "claritin",
      "fluticasone", "cough", "cold medicine", "band-aid", "bandage", "gauze",
      "first aid", "thermometer", "blood pressure", "oximeter", "melatonin",
      "magnesium", "vitamin", "vitamins", "multivitamin", "omega-3", "fish oil",
      "probiotic", "supplement", "contact lens", "eye drops", "heating pad"
    ],
  },
  {
    category: "Auto Maintenance",
    keywords: [
      "wiper", "wiper blade", "motor oil", "synthetic oil", "oil filter",
      "cabin air filter", "engine air filter", "spark plug", "car mount",
      "dash cam", "headlight", "tire", "tire inflator", "jumper cables", "windshield",
      "car wash", "microfiber"
    ],
  },
  {
    category: "Subscriptions",
    keywords: [
      "subscription", "prime membership", "kindle unlimited", "audible membership",
      "paramount+", "starz", "hbo max", "max subscription", "mgm+", "icloud", "membership fee"
    ],
  },
  {
    category: "Entertainment",
    keywords: [
      "prime video", "rental", "hd rental", "uhd rental", "movie", "blu-ray",
      "vinyl", "record", "streaming", "concert", "ticket"
    ],
  },
  {
    category: "Books",
    keywords: [
      "book", "novel", "hardcover", "paperback", "history of", "edition",
      "author", "kindle", "ebook", "audiobook", "biography", "textbook", "manga"
    ],
  },
  {
    category: "Toys & Games",
    keywords: [
      "lego", "board game", "card game", "puzzle", "jigsaw", "action figure", "doll",
      "plush", "nerf", "play-doh", "crayola", "coloring book", "nintendo", "playstation",
      "xbox", "controller"
    ],
  },
  {
    category: "Fitness",
    keywords: [
      "yoga", "bolster", "protein powder", "whey", "electrolyte", "pre-workout",
      "workout", "weights", "kettlebell", "gym", "dumbbell", "barbell", "fitness",
      "exercise", "creatine", "resistance band", "foam roller", "jump rope",
      "treadmill", "peloton", "cycling", "pickleball", "tennis racket", "goggles"
    ],
  },
  {
    category: "Electronics & Software",
    keywords: [
      "synthesizer", "sequencer", "cable", "usb", "usb-c", "lightning cable", "hdmi",
      "displayport", "ethernet", "charger", "magsafe", "router", "modem", "mesh wifi",
      "wifi", "adapter", "docking station", "hub", "battery pack", "power bank",
      "bluetooth", "laptop", "macbook", "ipad", "tablet", "kindle scribe",
      "headphone", "headphones", "earbuds", "airpods", "speaker", "microphone",
      "webcam", "monitor", "keyboard", "mouse", "ssd", "hard drive", "sd card",
      "flash drive", "label maker", "printer", "ink cartridge", "toner", "smartwatch"
    ],
  },
  {
    category: "Office Supplies",
    keywords: [
      "notebook", "legal pad", "sticky notes", "post-it", "ballpoint", "pens",
      "sharpie", "highlighter", "marker", "markers", "pencil", "pencils", "binder",
      "file folder", "stapler", "staples", "paper clips", "copy paper", "printer paper",
      "envelopes", "shipping tape", "packing tape", "whiteboard", "planner"
    ],
  },
  {
    category: "Personal Care",
    keywords: [
      "shampoo", "conditioner", "hair mask", "soap", "hand soap", "body wash",
      "toothpaste", "toothbrush", "mouthwash", "floss", "skincare", "cleanser",
      "serum", "retinol", "sunscreen", "spf", "moisturizer", "lotion", "lip balm",
      "aquaphor", "deodorant", "antiperspirant", "razor", "shaving", "beard",
      "face paint", "cosmetics", "mascara", "concealer", "cotton swabs", "q-tips",
      "nail clipper", "tweezers"
    ],
  },
  {
    category: "Clothing",
    keywords: [
      "shirt", "t-shirt", "tee", "polo", "blouse", "pants", "trousers", "jeans",
      "leggings", "joggers", "sweatpants", "shoes", "sneakers", "loafers", "sandals",
      "clogs", "socks", "underwear", "boxers", "bra", "hoodie", "sweatshirt",
      "cardigan", "jacket", "parka", "coat", "vest", "sweater", "cashmere", "hat",
      "beanie", "cap", "belt", "shorts", "boots", "slippers", "fleece", "pajamas",
      "swimsuit", "dress", "skirt", "gloves", "scarf"
    ],
  },
  {
    category: "Home Improvement",
    keywords: [
      "drill", "screwdriver", "wrench", "hammer", "pliers", "saw", "tape measure",
      "sandpaper", "paint brush", "primer", "caulk", "drywall", "screws", "anchors",
      "hinge", "faucet", "showerhead", "plunger", "thermostat", "smoke detector",
      "extension cord", "surge protector", "duct tape", "flashlight", "ladder",
      "garden hose", "fertilizer", "mulch", "potting soil", "planter", "lawn"
    ],
  },
  {
    category: "Furniture & Housewares",
    keywords: [
      "desk", "office chair", "bookshelf", "nightstand", "mattress", "sofa", "couch",
      "ottoman", "rug", "curtain", "curtains", "lamp", "cookware", "skillet",
      "frying pan", "saucepan", "dutch oven", "baking sheet", "kettle", "blender",
      "toaster", "air fryer", "coffee maker", "aeropress", "mug", "tumbler",
      "water bottle", "dinnerware", "utensil", "tupperware", "storage bin",
      "candle", "candles", "tea light", "candle holder", "bird feeder", "birdhouse"
    ],
  },
  {
    category: "Home Supplies",
    keywords: [
      "dish soap", "dawn", "detergent", "laundry", "fabric softener", "dryer sheets",
      "paper towel", "paper towels", "toilet paper", "tissue", "facial tissue",
      "cleaner", "disinfectant", "bleach", "disinfecting wipes", "sponge", "scrubber", "trash bags",
      "garbage bags", "ziploc", "aluminum foil", "parchment paper", "plastic wrap",
      "battery", "batteries", "light bulb", "led bulb", "swiffer", "mop", "broom",
      "dustpan", "vacuum", "air freshener", "dishwasher", "dishwasher pods", "cascade",
      "towel", "bath towel", "blanket", "pillow", "bedding", "sheets", "duvet", "hanger"
    ],
  },
  {
    category: "Groceries",
    keywords: [
      "food", "snack", "snacks", "coffee", "espresso", "tea", "matcha", "organic",
      "seasoning", "sauce", "salsa", "spice", "cereal", "oatmeal", "granola", "candy",
      "chocolate", "protein bar", "protein", "bars", "apricot", "gummy", "soda",
      "sparkling water", "seltzer", "juice", "kombucha", "whole foods", "365 by whole foods",
      "amazon fresh", "roast", "salmon", "chicken", "beef", "steak", "pork", "turkey",
      "bacon", "sausage", "shrimp", "tuna", "deli", "cheese", "cheddar", "mozzarella",
      "parmesan", "feta", "brie", "cream cheese", "yogurt", "butter", "eggs", "bread",
      "sourdough", "baguette", "croissant", "bagel", "tortilla", "pasta", "noodles",
      "marinara", "rice", "quinoa", "beans", "lentils", "tofu", "hummus", "guacamole",
      "pesto", "olive oil", "avocado oil", "vinegar", "honey", "syrup", "mustard",
      "ketchup", "mayo", "mayonnaise", "pickles", "olives", "flour", "sugar", "baking",
      "almonds", "cashews", "walnuts", "pistachios", "peanut butter", "jelly", "crackers",
      "chips", "popcorn", "pretzels", "cookies", "ice cream", "oat milk", "almond milk",
      "adobo", "milk", "water", "grocery", "groceries", "produce", "berries", "strawberries",
      "blueberries", "apples", "bananas", "avocado", "avocados", "tomato", "tomatoes",
      "onion", "onions", "garlic", "potato", "potatoes", "carrot", "carrots", "broccoli",
      "asparagus", "cucumber", "lettuce", "arugula", "kale", "lemon", "lime", "mushroom",
      "mushrooms", "spinach", "salad", "frozen pizza", "broth", "soup"
    ],
  },
];

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const COMPILED_RULES = CATEGORY_RULES.map(rule => ({
  category: rule.category,
  patterns: rule.keywords.map(kw => new RegExp(`(?<![a-z0-9])${escapeRegex(kw)}(?![a-z0-9])`, "i")),
}));

/**
 * Map a product title or department hint to a Monarch category name.
 * Checks user-learned overrides first when provided.
 * @param {string} title
 * @param {Record<string, string>} [learnedRules={}] - Map of normalized keyword/title -> categoryName
 */
export function mapItemToCategory(title, learnedRules = {}) {
  if (!title) return "Shopping";
  const cleanTitle = String(title).trim();
  const lower = cleanTitle.toLowerCase();

  if (learnedRules && typeof learnedRules === "object") {
    if (learnedRules[lower]) {
      return learnedRules[lower];
    }
    for (const [key, cat] of Object.entries(learnedRules)) {
      if (key && key.length >= 4 && lower.includes(key)) {
        return cat;
      }
    }
  }

  for (const rule of COMPILED_RULES) {
    for (const pattern of rule.patterns) {
      if (pattern.test(cleanTitle)) {
        return rule.category;
      }
    }
  }

  return "Shopping";
}
