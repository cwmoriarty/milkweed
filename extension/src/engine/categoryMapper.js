/**
 * Category Taxonomy Mapper.
 * Maps product titles, retail departments, and user-learned keyword overrides
 * to Monarch Money spending categories using word-boundary-safe patterns.
 */

const CATEGORY_RULES = [
  {
    category: "Gas",
    keywords: [
      "costco gas", "unleaded", "regular unleaded", "premium unleaded",
      "diesel", "gasoline", "fuel pump", "gas station", "reg unl", "prem unl",
    ],
  },
  {
    category: "Kids & Baby",
    keywords: [
      "diaper", "pampers", "huggies", "baby wipes", "infant", "toddler",
      "stroller", "car seat", "pacifier", "baby bottle", "baby formula",
      "infant formula", "enfamil", "similac", "onesie", "bib",
      "crib", "bassinet", "baby monitor"
    ],
  },
  {
    category: "Pet Food & Supplies",
    keywords: [
      "cat food", "dog food", "kibble", "pet food", "pet supplies", "puppy",
      "kitten", "litter", "cat litter", "leash", "dog collar", "cat collar",
      "dog harness", "chew toy", "dog treats", "cat treats", "pet treats",
      "poop bags", "flea", "tick", "aquarium", "bird seed"
    ],
  },
  {
    category: "Healthcare & Medical",
    keywords: [
      "ibuprofen", "advil", "tylenol", "acetaminophen", "aspirin", "naproxen",
      "aleve", "allergy", "zyrtec", "claritin", "allegra", "benadryl", "flonase",
      "fluticasone", "mucinex", "dayquil", "nyquil", "pepto", "tums", "pepcid",
      "miralax", "cough", "cold medicine", "band-aid", "bandage", "gauze",
      "first aid", "thermometer", "blood pressure", "oximeter", "melatonin",
      "magnesium", "zinc", "collagen", "vitamin", "multivitamin", "omega-3",
      "fish oil", "probiotic", "supplement", "contact lens", "eye drops",
      "heating pad", "covid test", "pharmacy"
    ],
  },
  {
    category: "Auto Maintenance",
    keywords: [
      "wiper", "wiper blade", "motor oil", "synthetic oil", "oil filter",
      "cabin air filter", "engine air filter", "spark plug", "car mount",
      "dash cam", "headlight", "tire", "tire inflator", "jumper cable", "windshield",
      "car wash"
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
      "vinyl", "streaming", "concert", "ticket"
    ],
  },
  {
    category: "Books",
    keywords: [
      "book", "novel", "hardcover", "paperback", "history of", "first edition",
      "revised edition", "author", "kindle", "ebook", "audiobook", "biography",
      "textbook", "manga"
    ],
  },
  {
    category: "Toys & Games",
    keywords: [
      "lego", "board game", "card game", "puzzle", "jigsaw", "action figure", "doll",
      "plush", "nerf", "play-doh", "crayola", "coloring book", "nintendo", "playstation",
      "xbox", "controller", "toy"
    ],
  },
  {
    category: "Fitness",
    keywords: [
      "yoga", "bolster", "protein powder", "whey", "electrolyte", "pre-workout",
      "workout", "kettlebell", "gym", "dumbbell", "barbell", "fitness",
      "exercise", "creatine", "resistance band", "foam roller", "jump rope",
      "treadmill", "peloton", "cycling", "pickleball", "tennis racket", "goggles"
    ],
  },
  {
    category: "Electronics & Software",
    keywords: [
      "synthesizer", "sequencer", "cable", "usb", "usb-c", "lightning cable", "hdmi",
      "displayport", "ethernet", "charger", "magsafe", "router", "modem", "mesh wifi",
      "wifi", "adapter", "docking station", "usb hub", "battery pack", "power bank",
      "power strip", "bluetooth", "laptop", "macbook", "ipad", "iphone", "phone case",
      "screen protector", "tablet", "kindle scribe", "roku", "apple tv", "camera",
      "headphone", "earbud", "airpods", "speaker", "microphone", "webcam",
      "monitor", "keyboard", "mouse", "ssd", "hard drive", "sd card",
      "flash drive", "label maker", "printer", "ink cartridge", "printer toner",
      "laser toner", "smartwatch"
    ],
  },
  {
    category: "Office Supplies",
    keywords: [
      "notebook", "legal pad", "sticky note", "post-it", "ballpoint", "pen",
      "sharpie", "highlighter", "marker", "pencil", "binder",
      "file folder", "stapler", "staple", "paper clip", "copy paper", "printer paper",
      "envelope", "shipping tape", "packing tape", "whiteboard", "planner"
    ],
  },
  {
    category: "Personal Care",
    keywords: [
      "shampoo", "conditioner", "hair mask", "hairbrush", "soap", "hand soap", "body wash",
      "face wash", "toothpaste", "toothbrush", "mouthwash", "floss", "crest", "colgate",
      "oral-b", "skincare", "cleanser", "facial toner", "serum", "retinol", "sunscreen",
      "spf", "moisturizer", "lotion", "lip balm", "aquaphor", "cerave", "cetaphil", "dove",
      "deodorant", "antiperspirant", "razor", "shaving", "beard", "tampon", "sanitary pad",
      "makeup", "face paint", "cosmetics", "mascara", "concealer", "perfume", "cologne",
      "cotton swab", "q-tip", "nail clipper", "tweezer", "micellar water"
    ],
  },
  {
    category: "Clothing",
    keywords: [
      "shirt", "t-shirt", "tee", "polo", "blouse", "pullover", "flannel",
      "pants", "trouser", "jeans", "legging", "jogger", "sweatpants",
      "shoe", "sneaker", "loafer", "sandal", "clog", "sock", "underwear",
      "boxer", "bra", "hoodie", "sweatshirt", "cardigan", "jacket", "parka",
      "coat", "vest", "sweater", "cashmere", "hat", "beanie", "baseball cap",
      "belt", "short", "boot", "slipper", "fleece", "pajamas", "swimsuit",
      "dress", "skirt", "glove", "scarf", "backpack", "luggage", "sunglasses", "tote"
    ],
  },
  {
    category: "Home Improvement",
    keywords: [
      "drill", "screwdriver", "wrench", "hammer", "pliers", "saw", "tape measure",
      "sandpaper", "paint brush", "paint primer", "wood primer", "caulk", "drywall",
      "screw", "anchor", "hinge", "faucet", "showerhead", "plunger", "thermostat",
      "smoke detector", "extension cord", "surge protector", "duct tape", "flashlight",
      "ladder", "garden hose", "fertilizer", "mulch", "potting soil", "planter", "lawn",
      "wood glue", "grab bar"
    ],
  },
  {
    category: "Furniture & Housewares",
    keywords: [
      "desk", "office chair", "bookshelf", "nightstand", "mattress", "sofa", "couch",
      "ottoman", "rug", "curtain", "lamp", "cookware", "skillet",
      "frying pan", "saucepan", "dutch oven", "baking sheet", "kettle", "blender",
      "toaster", "air fryer", "coffee maker", "aeropress", "mug", "tumbler",
      "water bottle", "dinnerware", "utensil", "tupperware", "storage bin",
      "candle", "tea light", "candle holder", "bird feeder", "birdhouse"
    ],
  },
  {
    category: "Home Supplies",
    keywords: [
      "dish soap", "dawn", "detergent", "tide", "laundry", "fabric softener", "dryer sheet",
      "paper towel", "bounty", "toilet paper", "charmin", "tissue", "kleenex", "napkin",
      "paper plate", "water filter", "air filter", "brita", "cleaner", "clorox", "lysol",
      "disinfectant", "bleach", "disinfecting wipes", "wipe", "sponge", "scrubber",
      "trash bag", "garbage bag", "glad", "hefty", "ziploc", "freezer bag",
      "aluminum foil", "parchment paper", "plastic wrap", "battery", "batteries",
      "light bulb", "led bulb", "swiffer", "mop", "broom", "dustpan", "vacuum",
      "air freshener", "dishwasher", "cascade", "microfiber",
      "towel", "bath towel", "blanket", "pillow", "bedding", "sheets", "duvet", "hanger"
    ],
  },
  {
    category: "Groceries",
    keywords: [
      "food", "snack", "coffee", "k-cup", "espresso", "tea", "matcha", "organic",
      "seasoning", "sauce", "soy sauce", "hot sauce", "salsa", "spice", "cereal",
      "oatmeal", "granola", "candy", "chocolate", "protein bar", "granola bar",
      "snack bar", "apricot", "gummy", "soda", "sparkling water", "bottled water",
      "spring water", "seltzer", "juice", "kombucha", "gatorade", "whole foods",
      "365 by whole foods", "amazon fresh", "roast", "rotisserie", "salmon", "chicken",
      "chkn", "beef", "ground beef", "ribeye", "steak", "pork", "ham", "salami",
      "turkey", "bacon", "sausage", "shrimp", "tuna", "deli", "cheese", "chse",
      "cheddar", "mozzarella", "parmesan", "feta", "brie", "cream cheese", "sour cream",
      "heavy cream", "half & half", "yogurt", "ygrt", "butter", "bttr", "egg", "bread",
      "sourdough", "baguette", "croissant", "bagel", "muffin", "waffle", "tortilla",
      "pasta", "noodle", "ramen", "marinara", "rice", "quinoa", "bean", "lentil",
      "tofu", "hummus", "guacamole", "pesto", "olive oil", "avocado oil", "vinegar",
      "honey", "syrup", "jam", "mustard", "ketchup", "mayo", "mayonnaise", "pickle",
      "olive", "flour", "sugar", "baking", "almond", "cashew", "walnut", "pistachio",
      "peanut butter", "jelly", "cracker", "chips", "popcorn", "pretzel", "cookie",
      "jerky", "ice cream", "oat milk", "almond milk", "adobo", "milk", "grocery",
      "groceries", "produce", "berr", "strawberries", "blueberries", "grape", "orange",
      "apple", "banana", "avocado", "tomato", "onion", "garlic", "potato", "carrot",
      "pepper", "celery", "corn", "peas", "broccoli", "asparagus", "cucumber",
      "lettuce", "arugula", "kale", "lemon", "lime", "mushroom", "spinach", "salad",
      "pizza", "broth", "soup", "rtry", "beer", "wine"
    ],
  },
];

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildKeywordRegex(kw) {
  const escaped = escapeRegex(kw);
  // Allow optional plural s/es on plain alphanumeric nouns of length >= 3 (excluding ones ending in s/y)
  const allowPlural = /^[a-z0-9][a-z0-9 -]{2,}$/i.test(kw) && !/(?:s|ing|ed|y)$/i.test(kw);
  const suffix = allowPlural ? "(?:e?s)?" : "";
  return new RegExp(`(?<![a-z0-9])${escaped}${suffix}(?![a-z0-9])`, "i");
}

const COMPILED_RULES = CATEGORY_RULES.map(rule => ({
  category: rule.category,
  patterns: rule.keywords.map(buildKeywordRegex),
}));

/**
 * Map a product title or department hint to a Monarch category name.
 * Checks user-learned overrides first when provided.
 * @param {string} title
 * @param {Record<string, string>} [learnedRules={}] - Map of normalized keyword/title -> categoryName
 * @param {string} [merchantName=""] - Optional merchant hint (e.g. "Costco Gas")
 */
export function mapItemToCategory(title, learnedRules = {}, merchantName = "") {
  const merchantLower = String(merchantName || "").trim().toLowerCase();
  if (/\bcostco\s+gas\b|\bgas\s+station\b/i.test(merchantLower)) {
    return "Gas";
  }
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
