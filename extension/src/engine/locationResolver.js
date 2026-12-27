/**
 * Pure transaction location inference engine for Milkweed's Monarch Map tab.
 *
 * Extracts physical location clues from Monarch transaction fields (`plaidName`,
 * `merchant`, `notes`, `category`), classifies online/billing-only merchants,
 * resolves cities, ZIP-3 prefixes, airports, transit agencies, and state/country
 * fallbacks offline, computes home-area and travel-window bias coordinates, and
 * prepares deduplicated queries for optional OpenStreetMap Nominatim lookup.
 */

export const US_STATES = Object.freeze({
  AL: { name: "Alabama", lat: 32.8067, lng: -86.7911 },
  AK: { name: "Alaska", lat: 61.3707, lng: -152.4044 },
  AZ: { name: "Arizona", lat: 33.7298, lng: -111.4312 },
  AR: { name: "Arkansas", lat: 34.9697, lng: -92.3731 },
  CA: { name: "California", lat: 36.7783, lng: -119.4179 },
  CO: { name: "Colorado", lat: 39.0598, lng: -105.3111 },
  CT: { name: "Connecticut", lat: 41.5978, lng: -72.7554 },
  DE: { name: "Delaware", lat: 39.3185, lng: -75.5071 },
  DC: { name: "District of Columbia", lat: 38.9072, lng: -77.0369 },
  FL: { name: "Florida", lat: 27.7663, lng: -81.6868 },
  GA: { name: "Georgia", lat: 33.0406, lng: -83.6431 },
  HI: { name: "Hawaii", lat: 21.0943, lng: -157.4983 },
  ID: { name: "Idaho", lat: 44.2405, lng: -114.4788 },
  IL: { name: "Illinois", lat: 40.3495, lng: -88.9861 },
  IN: { name: "Indiana", lat: 39.8494, lng: -86.2583 },
  IA: { name: "Iowa", lat: 42.0115, lng: -93.2105 },
  KS: { name: "Kansas", lat: 38.5266, lng: -96.7265 },
  KY: { name: "Kentucky", lat: 37.6681, lng: -84.6701 },
  LA: { name: "Louisiana", lat: 31.1695, lng: -91.8678 },
  ME: { name: "Maine", lat: 44.6939, lng: -69.3819 },
  MD: { name: "Maryland", lat: 39.0639, lng: -76.8021 },
  MA: { name: "Massachusetts", lat: 42.2302, lng: -71.5301 },
  MI: { name: "Michigan", lat: 43.3266, lng: -84.5361 },
  MN: { name: "Minnesota", lat: 45.6945, lng: -93.9002 },
  MS: { name: "Mississippi", lat: 32.7416, lng: -89.6787 },
  MO: { name: "Missouri", lat: 38.4561, lng: -92.2884 },
  MT: { name: "Montana", lat: 46.9219, lng: -110.4544 },
  NE: { name: "Nebraska", lat: 41.1254, lng: -98.2681 },
  NV: { name: "Nevada", lat: 38.3135, lng: -117.0554 },
  NH: { name: "New Hampshire", lat: 43.4525, lng: -71.5639 },
  NJ: { name: "New Jersey", lat: 40.2989, lng: -74.521 },
  NM: { name: "New Mexico", lat: 34.8405, lng: -106.2485 },
  NY: { name: "New York", lat: 42.1657, lng: -74.9481 },
  NC: { name: "North Carolina", lat: 35.6301, lng: -79.8064 },
  ND: { name: "North Dakota", lat: 47.5289, lng: -99.784 },
  OH: { name: "Ohio", lat: 40.3888, lng: -82.7649 },
  OK: { name: "Oklahoma", lat: 35.5653, lng: -96.9289 },
  OR: { name: "Oregon", lat: 44.572, lng: -122.0709 },
  PA: { name: "Pennsylvania", lat: 40.5908, lng: -77.2098 },
  RI: { name: "Rhode Island", lat: 41.6809, lng: -71.5118 },
  SC: { name: "South Carolina", lat: 33.8569, lng: -80.945 },
  SD: { name: "South Dakota", lat: 44.2998, lng: -99.4388 },
  TN: { name: "Tennessee", lat: 35.7478, lng: -86.6923 },
  TX: { name: "Texas", lat: 31.0545, lng: -97.5635 },
  UT: { name: "Utah", lat: 40.15, lng: -111.8624 },
  VT: { name: "Vermont", lat: 44.0459, lng: -72.7107 },
  VA: { name: "Virginia", lat: 37.7693, lng: -78.17 },
  WA: { name: "Washington", lat: 47.4009, lng: -121.4905 },
  WV: { name: "West Virginia", lat: 38.4912, lng: -80.9545 },
  WI: { name: "Wisconsin", lat: 44.2685, lng: -89.6165 },
  WY: { name: "Wyoming", lat: 42.756, lng: -107.3025 },
  PR: { name: "Puerto Rico", lat: 18.2208, lng: -66.5901 },
});

export const CA_PROVINCES = Object.freeze({
  AB: { name: "Alberta", lat: 53.9333, lng: -116.5765 },
  BC: { name: "British Columbia", lat: 53.7267, lng: -127.6476 },
  MB: { name: "Manitoba", lat: 53.7609, lng: -98.8139 },
  NB: { name: "New Brunswick", lat: 46.5653, lng: -66.4619 },
  NL: { name: "Newfoundland and Labrador", lat: 53.1355, lng: -57.6604 },
  NS: { name: "Nova Scotia", lat: 44.682, lng: -63.7443 },
  ON: { name: "Ontario", lat: 51.2538, lng: -85.3232 },
  PE: { name: "Prince Edward Island", lat: 46.5107, lng: -63.4168 },
  QC: { name: "Quebec", lat: 52.9399, lng: -73.5491 },
  SK: { name: "Saskatchewan", lat: 52.9399, lng: -106.4509 },
});

// Compact built-in gazetteer of major US, Canadian, and international cities:
// key = "city|STATE_OR_COUNTRY" -> [lat, lng, displayLabel]
const CITY_GAZETTEER_RAW = [
  // US Northeast & New England
  ["new york", "NY", 40.7128, -74.006, "New York, NY"],
  ["manhattan", "NY", 40.7831, -73.9712, "Manhattan, NY"],
  ["brooklyn", "NY", 40.6782, -73.9442, "Brooklyn, NY"],
  ["queens", "NY", 40.7282, -73.7949, "Queens, NY"],
  ["bronx", "NY", 40.8448, -73.8648, "Bronx, NY"],
  ["staten island", "NY", 40.5795, -74.1502, "Staten Island, NY"],
  ["buffalo", "NY", 42.8864, -78.8784, "Buffalo, NY"],
  ["rochester", "NY", 43.1566, -77.6088, "Rochester, NY"],
  ["syracuse", "NY", 43.0481, -76.1474, "Syracuse, NY"],
  ["albany", "NY", 42.6526, -73.7562, "Albany, NY"],
  ["white plains", "NY", 41.034, -73.7629, "White Plains, NY"],
  ["yonkers", "NY", 40.9312, -73.8987, "Yonkers, NY"],
  ["ithaca", "NY", 42.444, -76.5019, "Ithaca, NY"],
  ["boston", "MA", 42.3601, -71.0589, "Boston, MA"],
  ["cambridge", "MA", 42.3736, -71.1097, "Cambridge, MA"],
  ["somerville", "MA", 42.3876, -71.0995, "Somerville, MA"],
  ["brookline", "MA", 42.3318, -71.1212, "Brookline, MA"],
  ["newton", "MA", 42.337, -71.2092, "Newton, MA"],
  ["waltham", "MA", 42.3765, -71.2356, "Waltham, MA"],
  ["quincy", "MA", 42.2529, -71.0023, "Quincy, MA"],
  ["beverly", "MA", 42.5584, -70.88, "Beverly, MA"],
  ["danvers", "MA", 42.5751, -70.9301, "Danvers, MA"],
  ["salem", "MA", 42.5195, -70.8967, "Salem, MA"],
  ["peabody", "MA", 42.5279, -70.9287, "Peabody, MA"],
  ["gloucester", "MA", 42.6159, -70.662, "Gloucester, MA"],
  ["marblehead", "MA", 42.5001, -70.8578, "Marblehead, MA"],
  ["burlington", "MA", 42.5048, -71.1956, "Burlington, MA"],
  ["woburn", "MA", 42.4793, -71.1523, "Woburn, MA"],
  ["lexington", "MA", 42.4473, -71.2245, "Lexington, MA"],
  ["concord", "MA", 42.4604, -71.3489, "Concord, MA"],
  ["natick", "MA", 42.2834, -71.3495, "Natick, MA"],
  ["framingham", "MA", 42.2793, -71.4162, "Framingham, MA"],
  ["wellesley", "MA", 42.2968, -71.2924, "Wellesley, MA"],
  ["dedham", "MA", 42.2418, -71.1662, "Dedham, MA"],
  ["hingham", "MA", 42.2418, -70.8898, "Hingham, MA"],
  ["worcester", "MA", 42.2626, -71.8023, "Worcester, MA"],
  ["springfield", "MA", 42.1015, -72.5898, "Springfield, MA"],
  ["lowell", "MA", 42.6334, -71.3162, "Lowell, MA"],
  ["plymouth", "MA", 41.9584, -70.6673, "Plymouth, MA"],
  ["hyannis", "MA", 41.6529, -70.2881, "Hyannis, MA"],
  ["provincetown", "MA", 42.0584, -70.1786, "Provincetown, MA"],
  ["nantucket", "MA", 41.2835, -70.0995, "Nantucket, MA"],
  ["portsmouth", "NH", 43.0718, -70.7626, "Portsmouth, NH"],
  ["manchester", "NH", 42.9956, -71.4548, "Manchester, NH"],
  ["nashua", "NH", 42.7654, -71.4676, "Nashua, NH"],
  ["concord", "NH", 43.2081, -71.5376, "Concord, NH"],
  ["hanover", "NH", 43.7022, -72.2896, "Hanover, NH"],
  ["north conway", "NH", 44.0537, -71.1284, "North Conway, NH"],
  ["portland", "ME", 43.6591, -70.2568, "Portland, ME"],
  ["bar harbor", "ME", 44.3876, -68.2039, "Bar Harbor, ME"],
  ["bangor", "ME", 44.8016, -68.7712, "Bangor, ME"],
  ["kittery", "ME", 43.0884, -70.7362, "Kittery, ME"],
  ["burlington", "VT", 44.4759, -73.2121, "Burlington, VT"],
  ["stowe", "VT", 44.4654, -72.6874, "Stowe, VT"],
  ["montpelier", "VT", 44.2601, -72.5754, "Montpelier, VT"],
  ["providence", "RI", 41.824, -71.4128, "Providence, RI"],
  ["newport", "RI", 41.4901, -71.3128, "Newport, RI"],
  ["warwick", "RI", 41.7001, -71.4162, "Warwick, RI"],
  ["hartford", "CT", 41.7658, -72.6734, "Hartford, CT"],
  ["new haven", "CT", 41.3083, -72.9279, "New Haven, CT"],
  ["stamford", "CT", 41.0534, -73.5387, "Stamford, CT"],
  ["greenwich", "CT", 41.0262, -73.6282, "Greenwich, CT"],
  ["newark", "NJ", 40.7357, -74.1724, "Newark, NJ"],
  ["jersey city", "NJ", 40.7178, -74.0431, "Jersey City, NJ"],
  ["hoboken", "NJ", 40.744, -74.0324, "Hoboken, NJ"],
  ["princeton", "NJ", 40.3573, -74.6672, "Princeton, NJ"],
  ["atlantic city", "NJ", 39.3643, -74.4229, "Atlantic City, NJ"],
  ["philadelphia", "PA", 39.9526, -75.1652, "Philadelphia, PA"],
  ["pittsburgh", "PA", 40.4406, -79.9959, "Pittsburgh, PA"],
  ["harrisburg", "PA", 40.2732, -76.8867, "Harrisburg, PA"],
  ["king of prussia", "PA", 40.0893, -75.396, "King of Prussia, PA"],
  ["wilmington", "DE", 39.7447, -75.5484, "Wilmington, DE"],
  // US Mid-Atlantic & South
  ["baltimore", "MD", 39.2904, -76.6122, "Baltimore, MD"],
  ["bethesda", "MD", 38.9847, -77.0947, "Bethesda, MD"],
  ["annapolis", "MD", 38.9784, -76.4922, "Annapolis, MD"],
  ["washington", "DC", 38.9072, -77.0369, "Washington, DC"],
  ["arlington", "VA", 38.8816, -77.091, "Arlington, VA"],
  ["alexandria", "VA", 38.8048, -77.0469, "Alexandria, VA"],
  ["richmond", "VA", 37.5407, -77.436, "Richmond, VA"],
  ["virginia beach", "VA", 36.8529, -75.978, "Virginia Beach, VA"],
  ["charlottesville", "VA", 38.0293, -78.4767, "Charlottesville, VA"],
  ["mclean", "VA", 38.9339, -77.1773, "McLean, VA"],
  ["reston", "VA", 38.9586, -77.357, "Reston, VA"],
  ["charlotte", "NC", 35.2271, -80.8431, "Charlotte, NC"],
  ["raleigh", "NC", 35.7796, -78.6382, "Raleigh, NC"],
  ["durham", "NC", 35.994, -78.8986, "Durham, NC"],
  ["chapel hill", "NC", 35.9132, -79.0558, "Chapel Hill, NC"],
  ["asheville", "NC", 35.5951, -82.5515, "Asheville, NC"],
  ["charleston", "SC", 32.7765, -79.9311, "Charleston, SC"],
  ["columbia", "SC", 34.0007, -81.0348, "Columbia, SC"],
  ["greenville", "SC", 34.8526, -82.394, "Greenville, SC"],
  ["hilton head", "SC", 32.2163, -80.7526, "Hilton Head, SC"],
  ["atlanta", "GA", 33.749, -84.388, "Atlanta, GA"],
  ["savannah", "GA", 32.0809, -81.0912, "Savannah, GA"],
  ["miami", "FL", 25.7617, -80.1918, "Miami, FL"],
  ["miami beach", "FL", 25.7907, -80.13, "Miami Beach, FL"],
  ["fort lauderdale", "FL", 26.1224, -80.1373, "Fort Lauderdale, FL"],
  ["west palm beach", "FL", 26.7153, -80.0534, "West Palm Beach, FL"],
  ["boca raton", "FL", 26.3683, -80.1289, "Boca Raton, FL"],
  ["orlando", "FL", 28.5383, -81.3792, "Orlando, FL"],
  ["tampa", "FL", 27.9506, -82.4572, "Tampa, FL"],
  ["st petersburg", "FL", 27.7676, -82.6403, "St. Petersburg, FL"],
  ["jacksonville", "FL", 30.3322, -81.6557, "Jacksonville, FL"],
  ["naples", "FL", 26.142, -81.7948, "Naples, FL"],
  ["sarasota", "FL", 27.3364, -82.5307, "Sarasota, FL"],
  ["key west", "FL", 24.5551, -81.78, "Key West, FL"],
  ["tallahassee", "FL", 30.4383, -84.2807, "Tallahassee, FL"],
  ["nashville", "TN", 36.1627, -86.7816, "Nashville, TN"],
  ["memphis", "TN", 35.1495, -90.049, "Memphis, TN"],
  ["knoxville", "TN", 35.9606, -83.9207, "Knoxville, TN"],
  ["chattanooga", "TN", 35.0456, -85.3097, "Chattanooga, TN"],
  ["birmingham", "AL", 33.5186, -86.8104, "Birmingham, AL"],
  ["huntsville", "AL", 34.7304, -86.5861, "Huntsville, AL"],
  ["new orleans", "LA", 29.9511, -90.0715, "New Orleans, LA"],
  ["baton rouge", "LA", 30.4515, -91.1871, "Baton Rouge, LA"],
  ["louisville", "KY", 38.2527, -85.7585, "Louisville, KY"],
  ["lexington", "KY", 38.0406, -84.5037, "Lexington, KY"],
  ["little rock", "AR", 34.7465, -92.2896, "Little Rock, AR"],
  ["bentonville", "AR", 36.3729, -94.2088, "Bentonville, AR"],
  ["austin", "TX", 30.2672, -97.7431, "Austin, TX"],
  ["dallas", "TX", 32.7767, -96.797, "Dallas, TX"],
  ["fort worth", "TX", 32.7555, -97.3308, "Fort Worth, TX"],
  ["plano", "TX", 33.0198, -96.6989, "Plano, TX"],
  ["houston", "TX", 29.7604, -95.3698, "Houston, TX"],
  ["san antonio", "TX", 29.4241, -98.4936, "San Antonio, TX"],
  ["el paso", "TX", 31.7619, -106.485, "El Paso, TX"],
  ["oklahoma city", "OK", 35.4676, -97.5164, "Oklahoma City, OK"],
  ["tulsa", "OK", 36.154, -95.9928, "Tulsa, OK"],
  // US Midwest
  ["chicago", "IL", 41.8781, -87.6298, "Chicago, IL"],
  ["evanston", "IL", 42.0451, -87.6877, "Evanston, IL"],
  ["naperville", "IL", 41.7508, -88.1535, "Naperville, IL"],
  ["detroit", "MI", 42.3314, -83.0458, "Detroit, MI"],
  ["ann arbor", "MI", 42.2808, -83.743, "Ann Arbor, MI"],
  ["grand rapids", "MI", 42.9634, -85.6681, "Grand Rapids, MI"],
  ["minneapolis", "MN", 44.9778, -93.265, "Minneapolis, MN"],
  ["st paul", "MN", 44.9537, -93.09, "St. Paul, MN"],
  ["saint paul", "MN", 44.9537, -93.09, "St. Paul, MN"],
  ["milwaukee", "WI", 43.0389, -87.9065, "Milwaukee, WI"],
  ["madison", "WI", 43.0731, -89.4012, "Madison, WI"],
  ["indianapolis", "IN", 39.7684, -86.1581, "Indianapolis, IN"],
  ["columbus", "OH", 39.9612, -82.9988, "Columbus, OH"],
  ["cleveland", "OH", 41.4993, -81.6944, "Cleveland, OH"],
  ["cincinnati", "OH", 39.1031, -84.512, "Cincinnati, OH"],
  ["st louis", "MO", 38.627, -90.1994, "St. Louis, MO"],
  ["saint louis", "MO", 38.627, -90.1994, "St. Louis, MO"],
  ["kansas city", "MO", 39.0997, -94.5786, "Kansas City, MO"],
  ["omaha", "NE", 41.2565, -95.9345, "Omaha, NE"],
  ["des moines", "IA", 41.5868, -93.625, "Des Moines, IA"],
  ["wichita", "KS", 37.6872, -97.3301, "Wichita, KS"],
  // US West & Mountain
  ["denver", "CO", 39.7392, -104.9903, "Denver, CO"],
  ["boulder", "CO", 40.015, -105.2705, "Boulder, CO"],
  ["colorado springs", "CO", 38.8339, -104.8214, "Colorado Springs, CO"],
  ["aspen", "CO", 39.1911, -106.8175, "Aspen, CO"],
  ["vail", "CO", 39.6403, -106.3742, "Vail, CO"],
  ["breckenridge", "CO", 39.4817, -106.0384, "Breckenridge, CO"],
  ["salt lake city", "UT", 40.7608, -111.891, "Salt Lake City, UT"],
  ["park city", "UT", 40.6461, -111.498, "Park City, UT"],
  ["jackson", "WY", 43.4799, -110.7624, "Jackson, WY"],
  ["bozeman", "MT", 45.677, -111.0429, "Bozeman, MT"],
  ["boise", "ID", 43.615, -116.2023, "Boise, ID"],
  ["phoenix", "AZ", 33.4484, -112.074, "Phoenix, AZ"],
  ["scottsdale", "AZ", 33.4942, -111.9261, "Scottsdale, AZ"],
  ["tempe", "AZ", 33.4255, -111.94, "Tempe, AZ"],
  ["tucson", "AZ", 32.2226, -110.9747, "Tucson, AZ"],
  ["sedona", "AZ", 34.8697, -111.761, "Sedona, AZ"],
  ["albuquerque", "NM", 35.0844, -106.6504, "Albuquerque, NM"],
  ["santa fe", "NM", 35.687, -105.9378, "Santa Fe, NM"],
  ["las vegas", "NV", 36.1699, -115.1398, "Las Vegas, NV"],
  ["reno", "NV", 39.5296, -119.8138, "Reno, NV"],
  ["san francisco", "CA", 37.7749, -122.4194, "San Francisco, CA"],
  ["oakland", "CA", 37.8044, -122.2712, "Oakland, CA"],
  ["berkeley", "CA", 37.8715, -122.273, "Berkeley, CA"],
  ["san jose", "CA", 37.3382, -121.8863, "San Jose, CA"],
  ["palo alto", "CA", 37.4419, -122.143, "Palo Alto, CA"],
  ["mountain view", "CA", 37.3861, -122.0839, "Mountain View, CA"],
  ["sunnyvale", "CA", 37.3688, -122.0363, "Sunnyvale, CA"],
  ["cupertino", "CA", 37.323, -122.0322, "Cupertino, CA"],
  ["menlo park", "CA", 37.453, -122.1817, "Menlo Park, CA"],
  ["redwood city", "CA", 37.4852, -122.2364, "Redwood City, CA"],
  ["san mateo", "CA", 37.563, -122.3255, "San Mateo, CA"],
  ["santa clara", "CA", 37.3541, -121.9552, "Santa Clara, CA"],
  ["los gatos", "CA", 37.2358, -121.9624, "Los Gatos, CA"],
  ["marin", "CA", 38.0834, -122.7633, "Marin, CA"],
  ["sausalito", "CA", 37.8591, -122.4853, "Sausalito, CA"],
  ["napa", "CA", 38.2975, -122.2869, "Napa, CA"],
  ["sonoma", "CA", 38.2919, -122.458, "Sonoma, CA"],
  ["sacramento", "CA", 38.5816, -121.4944, "Sacramento, CA"],
  ["truckee", "CA", 39.328, -120.1833, "Truckee, CA"],
  ["south lake tahoe", "CA", 38.9399, -119.9772, "South Lake Tahoe, CA"],
  ["santa cruz", "CA", 36.9741, -122.0308, "Santa Cruz, CA"],
  ["monterey", "CA", 36.6002, -121.8947, "Monterey, CA"],
  ["carmel", "CA", 36.5552, -121.9233, "Carmel, CA"],
  ["santa barbara", "CA", 34.4208, -119.6982, "Santa Barbara, CA"],
  ["los angeles", "CA", 34.0522, -118.2437, "Los Angeles, CA"],
  ["santa monica", "CA", 34.0195, -118.4912, "Santa Monica, CA"],
  ["beverly hills", "CA", 34.0736, -118.4004, "Beverly Hills, CA"],
  ["west hollywood", "CA", 34.09, -118.3617, "West Hollywood, CA"],
  ["culver city", "CA", 34.0211, -118.3965, "Culver City, CA"],
  ["pasadena", "CA", 34.1478, -118.1445, "Pasadena, CA"],
  ["burbank", "CA", 34.1808, -118.309, "Burbank, CA"],
  ["long beach", "CA", 33.7701, -118.1937, "Long Beach, CA"],
  ["anaheim", "CA", 33.8366, -117.9143, "Anaheim, CA"],
  ["irvine", "CA", 33.6846, -117.8265, "Irvine, CA"],
  ["newport beach", "CA", 33.6189, -117.9289, "Newport Beach, CA"],
  ["palm springs", "CA", 33.8303, -116.5453, "Palm Springs, CA"],
  ["san diego", "CA", 32.7157, -117.1611, "San Diego, CA"],
  ["la jolla", "CA", 32.8328, -117.2713, "La Jolla, CA"],
  ["portland", "OR", 45.5152, -122.6784, "Portland, OR"],
  ["beaverton", "OR", 45.4871, -122.8037, "Beaverton, OR"],
  ["bend", "OR", 44.0582, -121.3153, "Bend, OR"],
  ["eugene", "OR", 44.0521, -123.0868, "Eugene, OR"],
  ["seattle", "WA", 47.6062, -122.3321, "Seattle, WA"],
  ["bellevue", "WA", 47.6101, -122.2015, "Bellevue, WA"],
  ["redmond", "WA", 47.674, -122.1215, "Redmond, WA"],
  ["kirkland", "WA", 47.6769, -122.206, "Kirkland, WA"],
  ["tacoma", "WA", 47.2529, -122.4443, "Tacoma, WA"],
  ["issaquah", "WA", 47.5301, -122.0326, "Issaquah, WA"],
  ["spokane", "WA", 47.6588, -117.426, "Spokane, WA"],
  ["honolulu", "HI", 21.3069, -157.8583, "Honolulu, HI"],
  ["lahaina", "HI", 20.8783, -156.6825, "Lahaina, HI"],
  ["kahului", "HI", 20.8893, -156.4729, "Kahului, HI"],
  ["kailua kona", "HI", 19.64, -155.9969, "Kailua-Kona, HI"],
  ["anchorage", "AK", 61.2181, -149.9003, "Anchorage, AK"],
  ["san juan", "PR", 18.4655, -66.1057, "San Juan, PR"],
  // Canada
  ["toronto", "ON", 43.6532, -79.3832, "Toronto, ON"],
  ["ottawa", "ON", 45.4215, -75.6972, "Ottawa, ON"],
  ["montreal", "QC", 45.5017, -73.5673, "Montreal, QC"],
  ["quebec", "QC", 46.8139, -71.208, "Quebec City, QC"],
  ["vancouver", "BC", 49.2827, -123.1207, "Vancouver, BC"],
  ["victoria", "BC", 48.4284, -123.3656, "Victoria, BC"],
  ["whistler", "BC", 50.1163, -122.9574, "Whistler, BC"],
  ["calgary", "AB", 51.0447, -114.0719, "Calgary, AB"],
  ["banff", "AB", 51.1784, -115.5708, "Banff, AB"],
  ["edmonton", "AB", 53.5461, -113.4938, "Edmonton, AB"],
  ["halifax", "NS", 44.6488, -63.5752, "Halifax, NS"],
  // International
  ["london", "GB", 51.5074, -0.1278, "London, UK"],
  ["edinburgh", "GB", 55.9533, -3.1883, "Edinburgh, UK"],
  ["manchester", "GB", 53.4808, -2.2426, "Manchester, UK"],
  ["dublin", "IE", 53.3498, -6.2603, "Dublin, Ireland"],
  ["paris", "FR", 48.8566, 2.3522, "Paris, France"],
  ["nice", "FR", 43.7102, 7.262, "Nice, France"],
  ["lyon", "FR", 45.764, 4.8357, "Lyon, France"],
  ["amsterdam", "NL", 52.3676, 4.9041, "Amsterdam, Netherlands"],
  ["brussels", "BE", 50.8503, 4.3517, "Brussels, Belgium"],
  ["berlin", "DE", 52.52, 13.405, "Berlin, Germany"],
  ["munich", "DE", 48.1351, 11.582, "Munich, Germany"],
  ["frankfurt", "DE", 50.1109, 8.6821, "Frankfurt, Germany"],
  ["zurich", "CH", 47.3769, 8.5417, "Zurich, Switzerland"],
  ["geneva", "CH", 46.2044, 6.1432, "Geneva, Switzerland"],
  ["vienna", "AT", 48.2082, 16.3738, "Vienna, Austria"],
  ["prague", "CZ", 50.0755, 14.4378, "Prague, Czechia"],
  ["rome", "IT", 41.9028, 12.4964, "Rome, Italy"],
  ["milan", "IT", 45.4642, 9.19, "Milan, Italy"],
  ["florence", "IT", 43.7696, 11.2558, "Florence, Italy"],
  ["venice", "IT", 45.4408, 12.3155, "Venice, Italy"],
  ["naples", "IT", 40.8518, 14.2681, "Naples, Italy"],
  ["madrid", "ES", 40.4168, -3.7038, "Madrid, Spain"],
  ["barcelona", "ES", 41.3874, 2.1686, "Barcelona, Spain"],
  ["seville", "ES", 37.3891, -5.9845, "Seville, Spain"],
  ["lisbon", "PT", 38.7223, -9.1393, "Lisbon, Portugal"],
  ["porto", "PT", 41.1579, -8.6291, "Porto, Portugal"],
  ["athens", "GR", 37.9838, 23.7275, "Athens, Greece"],
  ["santorini", "GR", 36.3932, 25.4615, "Santorini, Greece"],
  ["reykjavik", "IS", 64.1466, -21.9426, "Reykjavik, Iceland"],
  ["copenhagen", "DK", 55.6761, 12.5683, "Copenhagen, Denmark"],
  ["stockholm", "SE", 59.3293, 18.0686, "Stockholm, Sweden"],
  ["oslo", "NO", 59.9139, 10.7522, "Oslo, Norway"],
  ["helsinki", "FI", 60.1699, 24.9384, "Helsinki, Finland"],
  ["tokyo", "JP", 35.6762, 139.6503, "Tokyo, Japan"],
  ["kyoto", "JP", 35.0116, 135.7681, "Kyoto, Japan"],
  ["osaka", "JP", 34.6937, 135.5023, "Osaka, Japan"],
  ["seoul", "KR", 37.5665, 126.978, "Seoul, South Korea"],
  ["taipei", "TW", 25.033, 121.5654, "Taipei, Taiwan"],
  ["hong kong", "HK", 22.3193, 114.1694, "Hong Kong"],
  ["singapore", "SG", 1.3521, 103.8198, "Singapore"],
  ["bangkok", "TH", 13.7563, 100.5018, "Bangkok, Thailand"],
  ["sydney", "AU", -33.8688, 151.2093, "Sydney, Australia"],
  ["melbourne", "AU", -37.8136, 144.9631, "Melbourne, Australia"],
  ["auckland", "NZ", -36.8509, 174.7645, "Auckland, New Zealand"],
  ["mexico city", "MX", 19.4326, -99.1332, "Mexico City, Mexico"],
  ["cancun", "MX", 21.1619, -86.8515, "Cancun, Mexico"],
  ["cabo san lucas", "MX", 22.8905, -109.9167, "Cabo San Lucas, Mexico"],
  ["puerto vallarta", "MX", 20.6534, -105.2253, "Puerto Vallarta, Mexico"],
  ["playa del carmen", "MX", 20.6296, -87.0739, "Playa del Carmen, Mexico"],
  ["san jose", "CR", 9.9281, -84.0907, "San Jose, Costa Rica"],
  ["dubai", "AE", 25.2048, 55.2708, "Dubai, UAE"],
  ["istanbul", "TR", 41.0082, 28.9784, "Istanbul, Turkey"],
];

const CITY_BY_KEY = new Map();
const CITY_BY_NAME = new Map();
for (const [city, region, lat, lng, label] of CITY_GAZETTEER_RAW) {
  const entry = { city, region, lat, lng, label };
  CITY_BY_KEY.set(`${city}|${region}`, entry);
  if (region === "GB") CITY_BY_KEY.set(`${city}|UK`, entry);
  if (!CITY_BY_NAME.has(city)) CITY_BY_NAME.set(city, []);
  CITY_BY_NAME.get(city).push(entry);
}

// Precompiled word-boundary matchers for unambiguous >=5-char major cities (longest-first so "beverly hills" beats "beverly")
const UNIQUE_MAJOR_CITY_MATCHERS = [];
for (const [city, entries] of CITY_BY_NAME.entries()) {
  if (city.length < 5 || entries.length !== 1) continue;
  UNIQUE_MAJOR_CITY_MATCHERS.push({
    city,
    entry: entries[0],
    re: new RegExp(`\\b${city.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i"),
  });
}
UNIQUE_MAJOR_CITY_MATCHERS.sort((a, b) => b.city.length - a.city.length);

const INTL_COUNTRY_CODES = new Set([
  "GB", "UK", "IE", "FR", "NL", "BE", "DE", "CH", "AT", "CZ", "IT", "ES", "PT",
  "GR", "IS", "DK", "SE", "NO", "FI", "JP", "KR", "TW", "HK", "SG", "TH", "AU",
  "NZ", "MX", "CR", "AE", "TR", "CA",
]);

const AIRPORTS = Object.freeze({
  BOS: { label: "Boston Logan Airport (BOS)", lat: 42.3656, lng: -71.0096 },
  JFK: { label: "JFK Airport, NY", lat: 40.6413, lng: -73.7781 },
  LGA: { label: "LaGuardia Airport, NY", lat: 40.7769, lng: -73.874 },
  EWR: { label: "Newark Airport (EWR)", lat: 40.6895, lng: -74.1745 },
  SFO: { label: "San Francisco Airport (SFO)", lat: 37.6213, lng: -122.379 },
  SJC: { label: "San Jose Airport (SJC)", lat: 37.3639, lng: -121.9289 },
  OAK: { label: "Oakland Airport (OAK)", lat: 37.7126, lng: -122.2197 },
  LAX: { label: "Los Angeles Airport (LAX)", lat: 33.9416, lng: -118.4085 },
  SAN: { label: "San Diego Airport (SAN)", lat: 32.7338, lng: -117.1933 },
  SEA: { label: "Seattle-Tacoma Airport (SEA)", lat: 47.4502, lng: -122.3088 },
  PDX: { label: "Portland Airport (PDX)", lat: 45.5898, lng: -122.5951 },
  ORD: { label: "Chicago O'Hare Airport (ORD)", lat: 41.9742, lng: -87.9073 },
  MDW: { label: "Chicago Midway Airport (MDW)", lat: 41.7868, lng: -87.7522 },
  DFW: { label: "Dallas/Fort Worth Airport (DFW)", lat: 32.8998, lng: -97.0403 },
  AUS: { label: "Austin-Bergstrom Airport (AUS)", lat: 30.1975, lng: -97.6664 },
  IAH: { label: "Houston Intercontinental (IAH)", lat: 29.9902, lng: -95.3368 },
  DEN: { label: "Denver Airport (DEN)", lat: 39.8561, lng: -104.6737 },
  PHX: { label: "Phoenix Sky Harbor (PHX)", lat: 33.4373, lng: -112.0078 },
  LAS: { label: "Las Vegas Airport (LAS)", lat: 36.084, lng: -115.1537 },
  MIA: { label: "Miami Airport (MIA)", lat: 25.7959, lng: -80.287 },
  FLL: { label: "Fort Lauderdale Airport (FLL)", lat: 26.0742, lng: -80.1506 },
  MCO: { label: "Orlando Airport (MCO)", lat: 28.4312, lng: -81.3081 },
  ATL: { label: "Atlanta Airport (ATL)", lat: 33.6407, lng: -84.4277 },
  CLT: { label: "Charlotte Airport (CLT)", lat: 35.214, lng: -80.9431 },
  IAD: { label: "Dulles Airport (IAD)", lat: 38.9531, lng: -77.4565 },
  DCA: { label: "Reagan National Airport (DCA)", lat: 38.8512, lng: -77.0402 },
  BWI: { label: "Baltimore/Washington Airport (BWI)", lat: 39.1774, lng: -76.6684 },
  PHL: { label: "Philadelphia Airport (PHL)", lat: 39.8744, lng: -75.2424 },
  MSP: { label: "Minneapolis-St Paul Airport (MSP)", lat: 44.8848, lng: -93.2223 },
  DTW: { label: "Detroit Metro Airport (DTW)", lat: 42.2162, lng: -83.3554 },
  SLC: { label: "Salt Lake City Airport (SLC)", lat: 40.7899, lng: -111.9791 },
  HNL: { label: "Honolulu Airport (HNL)", lat: 21.3245, lng: -157.9251 },
  LHR: { label: "London Heathrow (LHR)", lat: 51.47, lng: -0.4543 },
  CDG: { label: "Paris Charles de Gaulle (CDG)", lat: 49.0097, lng: 2.5479 },
  NRT: { label: "Tokyo Narita (NRT)", lat: 35.772, lng: 140.3929 },
  HND: { label: "Tokyo Haneda (HND)", lat: 35.5494, lng: 139.7798 },
});

const REGIONAL_TRANSIT_RULES = [
  { re: /\b(?:mbta|charliecard|massdot|ezdrivema|masspike|logan express)\b/i, label: "Boston, MA", lat: 42.3601, lng: -71.0589, region: "MA" },
  { re: /\b(?:mta\*?nyct|omny|lirr|metro-?north|nj transit|port authority)\b/i, label: "New York, NY", lat: 40.7128, lng: -74.006, region: "NY" },
  { re: /\b(?:clipper\s*card|bart\b|sfmta|muni\b|caltrain|fastrak)\b/i, label: "San Francisco, CA", lat: 37.7749, lng: -122.4194, region: "CA" },
  { re: /\b(?:wmata|smartrip)\b/i, label: "Washington, DC", lat: 38.9072, lng: -77.0369, region: "DC" },
  { re: /\b(?:ventra|cta\b|metra\b|illinois tollway|ipass)\b/i, label: "Chicago, IL", lat: 41.8781, lng: -87.6298, region: "IL" },
  { re: /\b(?:septa)\b/i, label: "Philadelphia, PA", lat: 39.9526, lng: -75.1652, region: "PA" },
  { re: /\b(?:orca card|sound transit|wsdot(?:\s+good to go)?|good to go!?\s*toll)\b/i, label: "Seattle, WA", lat: 47.6062, lng: -122.3321, region: "WA" },
  { re: /\b(?:marta\b|peach pass)\b/i, label: "Atlanta, GA", lat: 33.749, lng: -84.388, region: "GA" },
  { re: /\b(?:trimet)\b/i, label: "Portland, OR", lat: 45.5152, lng: -122.6784, region: "OR" },
  { re: /\b(?:tfl\.gov|transport for london|tfl\s+oyster|oyster\s+card)\b/i, label: "London, UK", lat: 51.5074, lng: -0.1278, region: "GB" },
  { re: /\b(?:suica|pasmo|jr east)\b/i, label: "Tokyo, Japan", lat: 35.6762, lng: 139.6503, region: "JP" },
  { re: /\b(?:ratp|navigo|sncf)\b/i, label: "Paris, France", lat: 48.8566, lng: 2.3522, region: "FR" },
  { re: /\b(?:presto\s*card|ttc\b)\b/i, label: "Toronto, ON", lat: 43.6532, lng: -79.3832, region: "ON" },
];

// Compact US 3-digit ZIP prefix -> state code mapping for instant offline ZIP resolution
const ZIP3_RANGES = [
  [10, 27, "MA"], [28, 29, "RI"], [30, 38, "NH"], [39, 49, "ME"],
  [50, 59, "VT"], [60, 69, "CT"], [70, 89, "NJ"], [100, 149, "NY"],
  [150, 196, "PA"], [197, 199, "DE"], [200, 205, "DC"], [206, 219, "MD"],
  [220, 246, "VA"], [247, 268, "WV"], [270, 289, "NC"], [290, 299, "SC"],
  [300, 319, "GA"], [320, 349, "FL"], [350, 369, "AL"], [370, 385, "TN"],
  [386, 397, "MS"], [400, 427, "KY"], [430, 459, "OH"], [460, 479, "IN"],
  [480, 499, "MI"], [500, 528, "IA"], [530, 549, "WI"], [550, 567, "MN"],
  [570, 577, "SD"], [580, 588, "ND"], [590, 599, "MT"], [600, 629, "IL"],
  [630, 658, "MO"], [660, 679, "KS"], [680, 693, "NE"], [700, 714, "LA"],
  [716, 729, "AR"], [730, 749, "OK"], [750, 799, "TX"], [800, 816, "CO"],
  [820, 831, "WY"], [832, 838, "ID"], [840, 847, "UT"], [850, 865, "AZ"],
  [870, 884, "NM"], [889, 898, "NV"], [900, 961, "CA"], [967, 968, "HI"],
  [970, 979, "OR"], [980, 994, "WA"], [995, 999, "AK"],
];

// Fine-grained ZIP-3 metro centroids for major regions
const ZIP3_METRO = Object.freeze({
  "019": [42.558, -70.88, "North Shore, MA"],
  "018": [42.633, -71.21, "Middlesex, MA"],
  "017": [42.34, -71.43, "MetroWest, MA"],
  "021": [42.36, -71.06, "Boston, MA"],
  "022": [42.35, -71.06, "Boston, MA"],
  "024": [42.33, -71.21, "Newton / Brookline, MA"],
  "100": [40.76, -73.98, "Manhattan, NY"],
  "112": [40.66, -73.95, "Brooklyn, NY"],
  "191": [39.95, -75.16, "Philadelphia, PA"],
  "200": [38.91, -77.04, "Washington, DC"],
  "303": [33.75, -84.39, "Atlanta, GA"],
  "331": [25.77, -80.19, "Miami, FL"],
  "606": [41.88, -87.63, "Chicago, IL"],
  "752": [32.78, -96.8, "Dallas, TX"],
  "770": [29.76, -95.37, "Houston, TX"],
  "787": [30.27, -97.74, "Austin, TX"],
  "802": [39.74, -104.99, "Denver, CO"],
  "900": [34.05, -118.24, "Los Angeles, CA"],
  "940": [37.55, -122.3, "SF Peninsula, CA"],
  "941": [37.77, -122.42, "San Francisco, CA"],
  "943": [37.44, -122.14, "Palo Alto, CA"],
  "946": [37.8, -122.27, "Oakland, CA"],
  "950": [37.33, -122.02, "South Bay, CA"],
  "951": [37.34, -121.89, "San Jose, CA"],
  "972": [45.52, -122.68, "Portland, OR"],
  "981": [47.61, -122.33, "Seattle, WA"],
});

const ONLINE_MERCHANT_RE =
  /\b(?:amazon|amzn|prime video|audible|kindle|apple\.com\/bill|itunes|app store|netflix|spotify|hulu|disney\s*plus|disney\+|paramount\+|peacock|max\.com|hbo|openai|chatgpt|anthropic|claude\.ai|google\s*\*?\s*(?:one|cloud|play|storage|fi|workspace|fiber)|youtube|icloud|dropbox|github|gitlab|cloudflare|vercel|netlify|heroku|digitalocean|aws\b|amazon web|adobe|microsoft\s*\*|office\s*365|xbox|playstation|steamgames|steampowered|nintendo|patreon|substack|medium\.com|nytimes|wsj|washington post|economist|etsy|ebay|chewy|wayfair|zappos|shein|temu|aliexpress|paypal|venmo|zelle|cash app|stripe|shopify|shop pay|kickstarter|gofundme|mailchimp|notion|figma|linear\.app|slack|zoom\.us|1password|bitwarden|proton|fastmail|namecheap|godaddy|squarespace|wix\.com|comcast|xfinity|verizon wireless|at&t|t-mobile|mint mobile|geico|progressive|state farm|allstate|lemonade ins|blue cross|aetna|cigna|unitedhealth|monarch money|turbotax|intuit)\b/i;

const TRANSFER_OR_FINANCIAL_CAT_RE =
  /\b(?:transfers?|credit card payments?|loan payments?|debt payments?|paychecks?|income|interest|dividends?|investments?|brokerage|401k|ira|mortgage|rent|loans?|taxes?|internal|balance adjustments?)\b/i;

const TRANSFER_OR_MERCHANT_RE =
  /\b(?:wire transfer|direct dep|payroll|irs\b|us treasury|fidelity|vanguard|schwab|robinhood|coinbase|wealthfront|betterment|sofi|chase credit crd|amex epayment|citi card online|capital one mobile pmt|discover e-payment|barclaycard|bank of america payment|(?:chase|amex|citi|capital one|discover|wells fargo|bofa|bank of america|us bank|barclays|synchrony|ally|marcus|goldman)\b.*(?:autopay|online payment|ach\b))\b/i;

// Words that must NEVER be accepted as a city name right before an ambiguous 2-letter state code
const CITY_STOP_WORDS = new Set([
  "inc", "llc", "ltd", "corp", "co", "company", "store", "stores", "shop", "market",
  "online", "bill", "billing", "pay", "payment", "payments", "web", "app", "digital",
  "pos", "debit", "credit", "card", "purchase", "checkcard", "recurring", "auto",
  "order", "orders", "service", "services", "center", "group", "holdings", "usa",
  "us", "com", "net", "org", "www", "http", "https", "phone", "tel", "toll",
  "coffee", "cafe", "bakery", "pizza", "grill", "bar", "pub", "kitchen", "diner",
  "hotel", "inn", "suites", "resort", "air", "airlines", "airways", "parking",
  "gas", "fuel", "oil", "pharmacy", "drug", "grocery", "foods", "food", "liquor",
  "wine", "beer", "books", "hardware", "auto", "parts", "supply", "supplies",
  "dental", "medical", "clinic", "hospital", "vet", "salon", "spa", "fitness",
  "gym", "club", "theater", "cinema", "museum", "park", "zoo", "golf", "bowl",
  "the", "and", "for", "with", "from", "this", "that", "your", "check", "sign",
  "trip", "ride", "eats", "delivery", "express", "direct", "supercenter", "whse",
  "wholesale", "mart", "target", "walmart", "costco", "starbucks", "dunkin",
  "chipotle", "panera", "subway", "mcdonalds", "wendys", "chick", "shell", "exxon",
  "mobil", "chevron", "bp", "sunoco", "citgo", "cvs", "walgreens", "home", "depot",
  "lowes", "best", "buy", "apple", "trader", "whole", "wholefds", "stop", "shaw",
  "shaws", "wegmans", "kroger", "safeway", "publix", "aldi", "lidl", "sprouts",
  "roofing", "plumbing", "electric", "electrical", "heating", "cooling", "hvac",
  "painting", "moving", "trading", "brewing", "roasting", "distilling", "catering",
  "design", "studio", "media", "tech", "labs", "works", "craft", "pro", "plus",
  "supply", "construction", "contracting", "landscaping", "cleaning", "insurance",
  "realty", "mortgage", "consulting", "partners", "associates", "solutions",
]);

const BRAND_CITY_FALSE_POSITIVE_RE =
  /\b(?:buffalo\s+wild\s+wings|boston\s+(?:market|pizza|beer|cracker)|chicago\s+(?:pizza|dog|style)|new\s+york\s+(?:pizza|bagel|deli|times|style)|philly\s+cheese\s*steak|california\s+pizza\s+kitchen|texas\s+roadhouse|outback\s+steakhouse|kansas\s+city\s+bbq|kentucky\s+fried\s+chicken|popeyes?\s+louisiana|jersey\s+mike'?s?|napa\s+auto\s+parts|miami\s+subs|portland\s+leather|seattle'?s\s+best|denver\s+mattress|london\s+drugs|victoria'?s?\s+secret|aspen\s+dental|paris\s+baguette|venice\s+beach|columbia\s+(?:sportswear|records|bank|pictures)|madison\s+(?:ave|avenue|sq|square)|tokyo\s+(?:sushi|ramen|grill|express|bowl|joe)|bangkok\s+(?:thai|kitchen|bistro|cuisine|express)|hawaii(?:an)?\s+(?:bbq|grill|bros)|seoul\s+(?:kitchen|bbq|garden)|kyoto\s+(?:sushi|steakhouse|grill)|naples\s+pizza|florence\s+pizza|rome\s+pizza|vienna\s+beef)\b/gi;

const AMBIGUOUS_AIRPORT_FOLLOW_RE = Object.freeze({
  SAN: /\bSAN\s+(?:FRANCISCO|JOSE|MATEO|ANTONIO|DIEGO|RAFAEL|BRUNO|CARLOS|LEANDRO|RAMON|LUIS|JUAN|MARCOS|PEDRO|BERNARDINO)\b/i,
  OAK: /\bOAK\s+(?:ST|STREET|AVE|AVENUE|RD|ROAD|BLVD|PARK|GROVE|RIDGE|HILL|CREEK|LAND|BROOK|TREE)\b/i,
  LAS: /\bLAS\s+(?:VEGAS|CRUCES|PALMAS)\b/i,
  DEN: /\bDEN\s+(?:VER|TAL|IM|NY)\b/i,
  AUS: /\bAUS\s+(?:TIN|TRALIA|TRIA)\b/i,
  SEA: /\bSEA\s+(?:BREEZE|FOOD|SIDE|PORT|WORLD|VIEW|SHORE|SHELL|SALT|WALL)\b/i,
});

const AMBIGUOUS_STATE_CODES = new Set([
  "IN", "OR", "ME", "OK", "HI", "DE", "LA", "CO", "ID", "OH", "AL", "PA", "MA", "MD",
  "ON", "NO", "IT", "AT", "BE", "IS", "SE", "IE",
]);

export function normalizeMerchantKey(name) {
  return cleanMerchantSearchName(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function cleanMerchantSearchName(raw) {
  let s = String(raw || "").trim();
  if (!s) return "";
  // Strip payment processor / POS prefixes
  s = s.replace(
    /^(?:sq\s*\*|tst\s*\*|sp\s+|pp\s*\*|py\s*\*|cke\s*\*|dd\s*\*|ue\s*\*|ic\s*\*|aplpay\s+|apple\s+pay\s+|pos\s+(?:debit|purchase)\s+|checkcard\s+\d{0,4}\s*|debit\s+card\s+purchase\s*|purchase\s+authorized\s+on\s+\d+\/\d+\s*)/i,
    ""
  );
  // Strip trailing store numbers, phone numbers, transaction codes, state suffixes
  s = s
    .replace(/\b\d{3}[-.\s]?\d{3}[-.\s]?\d{4}\b/g, " ")
    .replace(/(?:#|no\.?\s*|store\s*)\d{1,6}\b/gi, " ")
    .replace(/\b\d{5,}\b/g, " ")
    .replace(/\s*\*+\s*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return s;
}

function titleCase(str) {
  return String(str || "")
    .toLowerCase()
    .replace(/\b([a-z])/g, (_, ch) => ch.toUpperCase());
}

export function lookupZip3(zipStr) {
  const digits = String(zipStr || "").replace(/\D/g, "");
  if (digits.length < 5) return null;
  const prefix3 = digits.slice(0, 3);
  if (ZIP3_METRO[prefix3]) {
    const [lat, lng, label] = ZIP3_METRO[prefix3];
    return { lat, lng, label, zip: digits.slice(0, 5), precision: "zip" };
  }
  const n = Number.parseInt(prefix3, 10);
  if (!Number.isFinite(n)) return null;
  for (const [lo, hi, st] of ZIP3_RANGES) {
    if (n >= lo && n <= hi && US_STATES[st]) {
      return {
        lat: US_STATES[st].lat,
        lng: US_STATES[st].lng,
        label: `${US_STATES[st].name} (${digits.slice(0, 5)})`,
        state: st,
        zip: digits.slice(0, 5),
        precision: "zip",
      };
    }
  }
  return null;
}

export function lookupGazetteerCity(cityRaw, regionRaw = "") {
  const city = String(cityRaw || "")
    .toLowerCase()
    .replace(/[.,]+/g, " ")
    .replace(/\bst\b/g, "st")
    .replace(/\s+/g, " ")
    .trim();
  const region = String(regionRaw || "").toUpperCase().trim();
  if (!city) return null;

  if (region) {
    const exact = CITY_BY_KEY.get(`${city}|${region}`);
    if (exact) return exact;
    // Try Saint / St normalization
    if (city.startsWith("st ")) {
      const alt = CITY_BY_KEY.get(`saint ${city.slice(3)}|${region}`);
      if (alt) return alt;
    } else if (city.startsWith("saint ")) {
      const alt = CITY_BY_KEY.get(`st ${city.slice(6)}|${region}`);
      if (alt) return alt;
    }
    return null;
  }

  const hits = CITY_BY_NAME.get(city);
  if (hits && hits.length === 1) return hits[0];
  return null;
}

export function searchLocalGazetteer(query, limit = 6) {
  const q = String(query || "").toLowerCase().trim();
  if (q.length < 2) return [];
  const results = [];
  const seen = new Set();

  // Check 5-digit ZIP directly
  if (/^\d{5}$/.test(q)) {
    const z = lookupZip3(q);
    if (z) {
      results.push({ label: z.label, lat: z.lat, lng: z.lng, source: "gazetteer" });
    }
  }

  for (const [, , lat, lng, label] of CITY_GAZETTEER_RAW) {
    if (label.toLowerCase().includes(q) && !seen.has(label)) {
      seen.add(label);
      results.push({ label, lat, lng, source: "gazetteer" });
      if (results.length >= limit) break;
    }
  }

  if (results.length < limit) {
    for (const [code, info] of Object.entries(US_STATES)) {
      if (
        info.name.toLowerCase().includes(q) ||
        code.toLowerCase() === q
      ) {
        const lbl = `${info.name}, USA`;
        if (!seen.has(lbl)) {
          seen.add(lbl);
          results.push({ label: lbl, lat: info.lat, lng: info.lng, source: "gazetteer" });
          if (results.length >= limit) break;
        }
      }
    }
  }
  return results;
}

/**
 * Determine whether a transaction is online/digital/transfer rather than an in-person location.
 */
export function classifyTransactionChannel(tx) {
  const rawMerchant = typeof tx?.merchant === "object" ? tx?.merchant?.name : tx?.merchant;
  const rawCategory = typeof tx?.category === "object" ? tx?.category?.name : tx?.category;
  const merchant = String(rawMerchant || tx?.merchantName || "").trim();
  const plaid = String(tx?.plaidName || tx?.description || "").trim();
  const notes = String(tx?.notes || "").trim();
  const category = String(tx?.categoryName || rawCategory || "").trim();
  const combined = `${merchant} ${plaid}`;

  const isTransfer =
    TRANSFER_OR_FINANCIAL_CAT_RE.test(category) || TRANSFER_OR_MERCHANT_RE.test(combined);

  // Explicit physical warehouse/in-store markers override generic retailer names (e.g. Costco Warehouse, Target in-store)
  const hasPhysicalMarker =
    /\b(?:whse|warehouse|in-?warehouse|in-?store|supercenter|store\s*#?\d+|#\d{3,5})\b/i.test(
      `${plaid} ${notes}`
    ) && !/\b(?:amazon|amzn|apple\.com\/bill)\b/i.test(combined);

  const hasWebOrTollFree =
    /\b(?:www\.|[a-z0-9-]+\.(?:com|io|app|org|net|co)\b|800-|888-|877-|866-|855-|844-|833-)/i.test(
      plaid
    );

  const isOnline = !hasPhysicalMarker && (ONLINE_MERCHANT_RE.test(combined) || hasWebOrTollFree);

  return { isOnline, isTransfer };
}

function cleanCityCandidate(rawWords) {
  const words = rawWords.filter(Boolean);
  while (words.length > 0 && (CITY_STOP_WORDS.has(words[0].toLowerCase()) || /^\d+$/.test(words[0]))) {
    words.shift();
  }
  while (words.length > 0 && /^\d+$/.test(words[words.length - 1])) {
    words.pop();
  }
  return words.join(" ").trim();
}

function tryMatchCityRegionInText(rawText) {
  const text = String(rawText || "")
    .replace(/[*_/|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return null;

  // 1. Explicit "City, ST 12345" or "City ST 12345"
  const zipCityRe =
    /\b([A-Za-z][A-Za-z.'-]*(?:\s+[A-Za-z][A-Za-z.'-]*){0,2})[,\s]+([A-Z]{2})\s+(\d{5})(?:-\d{4})?\b/g;
  let m;
  let lastZipMatch = null;
  while ((m = zipCityRe.exec(text)) !== null) {
    const st = m[2].toUpperCase();
    if (!US_STATES[st]) continue;
    const words = m[1].trim().split(/\s+/);
    let picked = null;
    for (let take = Math.min(3, words.length); take >= 1; take--) {
      const cand = words.slice(words.length - take).join(" ");
      const gaz = lookupGazetteerCity(cand, st);
      if (gaz) {
        picked = { city: titleCase(gaz.city), region: st, country: "US", zip: m[3], gaz };
        break;
      }
    }
    if (!picked) {
      const cleaned = cleanCityCandidate(words.slice(-2));
      if (cleaned && cleaned.length >= 3) {
        picked = { city: titleCase(cleaned), region: st, country: "US", zip: m[3], gaz: null };
      }
    }
    if (picked) lastZipMatch = picked;
  }
  if (lastZipMatch) return lastZipMatch;

  // 2. Trailing "... CITY ST" or "... CITY, ST" (optionally followed by US / USA)
  const stripped = text
    .replace(BRAND_CITY_FALSE_POSITIVE_RE, " ")
    .replace(/\b(?:USA|US|UNITED STATES|CAN|CANADA)\s*$/i, "")
    .replace(/\b\d{5}(?:-\d{4})?\s*$/, "")
    .trim();

  const tailRe = /(?:^|[\s,])([A-Za-z][A-Za-z.'-]*(?:\s+[A-Za-z][A-Za-z.'-]*){0,3})[,\s]+([A-Z]{2})$/;
  const tail = tailRe.exec(stripped);
  if (tail) {
    const region = tail[2].toUpperCase();
    const isUS = Boolean(US_STATES[region]);
    const isCA = Boolean(CA_PROVINCES[region]);
    const isIntl = INTL_COUNTRY_CODES.has(region);
    if (isUS || isCA || isIntl) {
      const words = tail[1].trim().split(/\s+/);
      // Try longest gazetteer match at the tail first (handles "BLUE BOTTLE SAN FRANCISCO" -> "San Francisco")
      for (let take = Math.min(3, words.length); take >= 1; take--) {
        const cand = words.slice(words.length - take).join(" ");
        const gaz = lookupGazetteerCity(cand, region);
        if (gaz) {
          const resolvedCountry =
            isIntl && Number.isFinite(gaz.lng) && gaz.lng > -20
              ? region
              : isUS
                ? "US"
                : isCA
                  ? "CA"
                  : region;
          return {
            city: titleCase(gaz.city),
            region,
            country: resolvedCountry,
            gaz,
          };
        }
      }

      // Not in built-in top-250 gazetteer: still extract trailing town name if unambiguous
      // Require an explicit comma for ambiguous 2-letter codes (IN/CO/MD/ON/IT/NO/AT/etc.) and non-US intl codes
      const hasComma = /,\s*[A-Z]{2}$/.test(stripped);
      if (hasComma || (!AMBIGUOUS_STATE_CODES.has(region) && (isUS || !isIntl))) {
        // Take the last 1–2 non-stop words (preferring 2 words if first is North/South/East/West/New/San/Santa/Los/Las/Fort/Mount/Port/St/Saint/West/East)
        const multiPrefix = /^(?:new|san|santa|los|las|el|la|st\.?|saint|ft\.?|fort|mt\.?|mount|port|north|south|east|west|lake|grand|palm|long|cape|key|bar|little|big|upper|lower|old|oak|cedar|pine|white|red|blue|green|silver|golden|royal|king|queen)$/i;
        let candidateWords = [];
        if (words.length >= 2 && multiPrefix.test(words[words.length - 2])) {
          candidateWords = words.slice(-2);
        } else if (words.length >= 1) {
          candidateWords = [words[words.length - 1]];
        }
        const cleaned = cleanCityCandidate(candidateWords);
        // Reject single-word stop words or ultra-short abbreviations when ambiguous
        if (
          cleaned &&
          cleaned.length >= 3 &&
          !CITY_STOP_WORDS.has(cleaned.toLowerCase()) &&
          !(AMBIGUOUS_STATE_CODES.has(region) && !hasComma && cleaned.length < 4)
        ) {
          return {
            city: titleCase(cleaned),
            region,
            country: isUS ? "US" : isCA ? "CA" : region,
            gaz: null,
          };
        }
      }
    }
  }

  // 3. Multi-line notes with explicit "CITY, ST" anywhere
  const commaCityRe = /\b([A-Za-z][A-Za-z.'-]*(?:\s+[A-Za-z][A-Za-z.'-]*){0,2}),\s*([A-Z]{2})\b/g;
  while ((m = commaCityRe.exec(text)) !== null) {
    const region = m[2].toUpperCase();
    if (!US_STATES[region] && !CA_PROVINCES[region]) continue;
    const words = m[1].trim().split(/\s+/);
    for (let take = Math.min(3, words.length); take >= 1; take--) {
      const cand = words.slice(words.length - take).join(" ");
      const gaz = lookupGazetteerCity(cand, region);
      if (gaz) {
        return {
          city: titleCase(gaz.city),
          region,
          country: US_STATES[region] ? "US" : "CA",
          gaz,
        };
      }
    }
    const cleaned = cleanCityCandidate(words.slice(-2));
    if (cleaned && cleaned.length >= 3 && !CITY_STOP_WORDS.has(cleaned.toLowerCase())) {
      return {
        city: titleCase(cleaned),
        region,
        country: US_STATES[region] ? "US" : "CA",
        gaz: null,
      };
    }
  }

  return null;
}

/**
 * Extract structured location clues and an optional Nominatim search candidate from one transaction.
 */
export function extractTransactionLocationClue(tx) {
  const rawMerchant = typeof tx?.merchant === "object" ? tx?.merchant?.name : tx?.merchant;
  const merchant = String(rawMerchant || tx?.merchantName || "").trim();
  const plaid = String(tx?.plaidName || tx?.description || "").trim();
  const notes = String(tx?.notes || "").trim();
  const { isOnline, isTransfer } = classifyTransactionChannel(tx);
  const cleanedMerchant = cleanMerchantSearchName(merchant || plaid);
  const merchantKey = normalizeMerchantKey(merchant || plaid);

  // 1. Check plaidName, then notes, then merchant for City + State/Province/Country
  const parsed =
    tryMatchCityRegionInText(plaid) ||
    tryMatchCityRegionInText(notes) ||
    tryMatchCityRegionInText(merchant);

  if (parsed) {
    const regionSuffix = parsed.region;
    const placeLabel = parsed.gaz ? parsed.gaz.label : `${parsed.city}, ${regionSuffix}`;
    const cityStateKey = `place:${parsed.city.toLowerCase()}|${regionSuffix.toLowerCase()}`;
    const merchantPlaceKey =
      cleanedMerchant.length >= 3 && !isOnline
        ? `mp:${merchantKey}|${parsed.city.toLowerCase()}|${regionSuffix.toLowerCase()}`
        : cityStateKey;

    if (parsed.gaz) {
      return {
        isOnline,
        isTransfer,
        merchantKey,
        cleanedMerchant,
        lat: parsed.gaz.lat,
        lng: parsed.gaz.lng,
        label: parsed.gaz.label,
        city: parsed.city,
        region: parsed.region,
        country: parsed.country,
        precision: "city",
        source: "parsed_city",
        clue: plaid || notes || merchant,
        // Can still optionally refine to exact store/POI when user enables OSM search
        geocodeCandidate:
          !isOnline && cleanedMerchant.length >= 3
            ? {
                cacheKey: merchantPlaceKey,
                query: `${cleanedMerchant}, ${parsed.city}, ${parsed.region}`,
                fallbackQuery: `${parsed.city}, ${parsed.region}${parsed.country === "US" ? ", USA" : ""}`,
                city: parsed.city,
                region: parsed.region,
                country: parsed.country,
                refinesExisting: true,
              }
            : null,
      };
    }

    // Town not in compact top-250 gazetteer -> use ZIP-3 or state centroid immediately + high-priority OSM lookup
    const zipHit = parsed.zip ? lookupZip3(parsed.zip) : null;
    const regionObj = US_STATES[parsed.region] || CA_PROVINCES[parsed.region] || null;
    const fallbackLat = zipHit?.lat ?? regionObj?.lat ?? null;
    const fallbackLng = zipHit?.lng ?? regionObj?.lng ?? null;

    const hasMerchantQuery = !isOnline && cleanedMerchant.length >= 3;
    return {
      isOnline,
      isTransfer,
      merchantKey,
      cleanedMerchant,
      lat: fallbackLat,
      lng: fallbackLng,
      label: placeLabel,
      city: parsed.city,
      region: parsed.region,
      country: parsed.country,
      precision: zipHit ? "zip" : "state",
      source: zipHit ? "parsed_zip" : "parsed_state",
      clue: plaid || notes || merchant,
      geocodeCandidate: {
        // Scope cacheKey to merchant+place whenever merchantQuery is attached so a POI result
        // never pollutes the town-wide `place:city|region` cache entry for other merchants.
        cacheKey: hasMerchantQuery ? merchantPlaceKey : cityStateKey,
        query: `${parsed.city}, ${parsed.region}${parsed.country === "US" ? ", USA" : ""}`,
        merchantQuery: hasMerchantQuery ? `${cleanedMerchant}, ${parsed.city}, ${parsed.region}` : null,
        city: parsed.city,
        region: parsed.region,
        country: parsed.country,
        refinesExisting: false,
      },
    };
  }

  // 2. Check regional transit & toll agencies
  const combinedAll = `${merchant} ${plaid} ${notes}`;
  for (const rule of REGIONAL_TRANSIT_RULES) {
    if (rule.re.test(combinedAll)) {
      return {
        isOnline,
        isTransfer,
        merchantKey,
        cleanedMerchant,
        lat: rule.lat,
        lng: rule.lng,
        label: rule.label,
        region: rule.region,
        precision: "city",
        source: "parsed_transit",
        clue: plaid || merchant,
        geocodeCandidate: null,
      };
    }
  }

  // 3. Check airport codes when paired with explicit airline/airport cues (not bare parking/delta/united)
  if (/\b(?:airport|airlines?|airways|terminal|duty free|airport lounge|flight|delta air|united air|american air|jetblue|southwest air|alaska air|british air|lufthansa|air france|tsa precheck|sky club)\b/i.test(combinedAll)) {
    const tokens = combinedAll.toUpperCase().match(/\b[A-Z]{3}\b/g) || [];
    for (const tok of tokens) {
      if (AIRPORTS[tok]) {
        const falseFollowRe = AMBIGUOUS_AIRPORT_FOLLOW_RE[tok];
        if (falseFollowRe && falseFollowRe.test(combinedAll)) {
          continue;
        }
        return {
          isOnline: false,
          isTransfer,
          merchantKey,
          cleanedMerchant,
          lat: AIRPORTS[tok].lat,
          lng: AIRPORTS[tok].lng,
          label: AIRPORTS[tok].label,
          precision: "poi",
          source: "parsed_airport",
          clue: `${tok} (${plaid || merchant})`,
          geocodeCandidate: null,
        };
      }
    }
  }

  // 4. Standalone 5-digit US ZIP in notes or plaidName (labeled or trailing)
  const zipMatch = /\b(?:zip[:\s#]*|,\s*[A-Z]{2}\s+)(\d{5})\b/i.exec(`${notes} ${plaid}`);
  if (zipMatch) {
    const z = lookupZip3(zipMatch[1]);
    if (z) {
      return {
        isOnline,
        isTransfer,
        merchantKey,
        cleanedMerchant,
        lat: z.lat,
        lng: z.lng,
        label: z.label,
        region: z.state || "",
        precision: "zip",
        source: "parsed_zip",
        clue: `ZIP ${zipMatch[1]}`,
        geocodeCandidate: {
          cacheKey: `zip:${zipMatch[1]}`,
          query: `${zipMatch[1]}, USA`,
          refinesExisting: false,
        },
      };
    }
  }

  // 5. Bare international / major city mention in plaidName (e.g. "TATE MODERN LONDON", "CAFE DE FLORE PARIS")
  const lowerPlaid = plaid.replace(BRAND_CITY_FALSE_POSITIVE_RE, " ").toLowerCase();
  if (lowerPlaid.length >= 5) {
    for (const { city, entry: hit, re } of UNIQUE_MAJOR_CITY_MATCHERS) {
      if (CITY_STOP_WORDS.has(city)) continue;
      if (!lowerPlaid.includes(city)) continue;
      if (re.test(lowerPlaid)) {
        return {
          isOnline,
          isTransfer,
          merchantKey,
          cleanedMerchant,
          lat: hit.lat,
          lng: hit.lng,
          label: hit.label,
          city: titleCase(hit.city),
          region: hit.region,
          precision: "city",
          source: "parsed_city",
          clue: plaid,
          geocodeCandidate: null,
        };
      }
    }
  }

  // 6. Unlocated locally — eligible for opt-in OSM merchant search (biased to home / travel window) if physical!
  const canSearchOsm =
    !isOnline &&
    !isTransfer &&
    cleanedMerchant.length >= 3 &&
    !/^(?:check|atm|withdrawal|deposit|cash|fee|interest|misc|unknown|retail)$/i.test(cleanedMerchant);

  return {
    isOnline,
    isTransfer,
    merchantKey,
    cleanedMerchant,
    lat: null,
    lng: null,
    label: "",
    precision: "none",
    source: "unlocated",
    clue: plaid || merchant,
    geocodeCandidate: canSearchOsm
      ? {
          cacheKey: `merchant:${merchantKey}`,
          query: cleanedMerchant,
          needsLocalBias: true,
          refinesExisting: false,
        }
      : null,
  };
}

/**
 * Estimate the user's primary home/local center from high-confidence physical transactions
 * using median lat/lng (robust against occasional cross-country flights).
 */
export function inferHomeCentroid(resolvedItems) {
  const pts = [];
  for (const item of resolvedItems || []) {
    if (
      item &&
      !item.isOnline &&
      !item.isTransfer &&
      Number.isFinite(item.lat) &&
      Number.isFinite(item.lng) &&
      ["custom", "osm", "parsed_city", "parsed_transit", "parsed_zip"].includes(item.source)
    ) {
      pts.push({ lat: item.lat, lng: item.lng });
    }
  }
  if (pts.length === 0) return null;

  // Coarse grid voting (1°×1° cells) picks the densest cluster so a 2-week Europe trip doesn't drag the median into the Atlantic
  const buckets = new Map();
  for (const p of pts) {
    const key = `${Math.round(p.lat)}:${Math.round(p.lng)}`;
    const b = buckets.get(key) || { count: 0, latSum: 0, lngSum: 0 };
    b.count += 1;
    b.latSum += p.lat;
    b.lngSum += p.lng;
    buckets.set(key, b);
  }
  let best = null;
  for (const b of buckets.values()) {
    if (!best || b.count > best.count) best = b;
  }
  if (!best) return null;
  return {
    lat: Number((best.latSum / best.count).toFixed(4)),
    lng: Number((best.lngSum / best.count).toFixed(4)),
    sampleCount: best.count,
  };
}

/**
 * Infer a travel-day bias coordinate for a transaction date if the user had high-confidence
 * physical transactions within ±2 days (e.g. an unlocated coffee shop while visiting San Francisco).
 * Assumes `datedPoints` is sorted ascending by `ms` for O(log n) lookup.
 */
function inferTemporalBias(txDate, datedPoints, homeCenter) {
  if (!txDate || datedPoints.length === 0) return homeCenter;
  const targetMs = Date.parse(`${txDate}T12:00:00Z`);
  if (!Number.isFinite(targetMs)) return homeCenter;

  const WINDOW_MS = 2 * 86_400_000;
  const loMs = targetMs - WINDOW_MS;
  const hiMs = targetMs + WINDOW_MS;

  // Binary search for first point with ms >= targetMs - 2d
  let lo = 0;
  let hi = datedPoints.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (datedPoints[mid].ms < loMs) lo = mid + 1;
    else hi = mid;
  }

  let bestLat = 0;
  let bestLng = 0;
  let weightSum = 0;
  for (let i = lo; i < datedPoints.length; i++) {
    const p = datedPoints[i];
    if (p.ms > hiMs) break;
    const diffDays = Math.abs(p.ms - targetMs) / 86_400_000;
    const w = 1 / (1 + diffDays);
    bestLat += p.lat * w;
    bestLng += p.lng * w;
    weightSum += w;
  }
  if (weightSum > 0) {
    return {
      lat: Number((bestLat / weightSum).toFixed(4)),
      lng: Number((bestLng / weightSum).toFixed(4)),
    };
  }
  return homeCenter;
}

/**
 * Resolve locations for a batch of Monarch transactions, merging:
 *   1. User manual overrides (per transaction ID or per merchant key)
 *   2. Local parser + built-in gazetteer + ZIP-3 + transit + airport rules
 *   3. Cached OpenStreetMap Nominatim results (`geocodeCache`)
 * Also returns deduplicated pending OSM geocode jobs biased by home/travel context.
 */
export function resolveTransactionLocations(
  transactions,
  { geocodeCache = {}, overrides = {} } = {}
) {
  const cacheObj = geocodeCache && typeof geocodeCache === "object" ? geocodeCache : {};
  const overrideObj = overrides && typeof overrides === "object" ? overrides : {};

  // First pass: local clues + overrides + cache lookups (skipping pending, undated, and positive credit/refund rows)
  const resolved = [];
  for (const raw of transactions || []) {
    if (!raw || raw.pending) continue;
    const id = String(raw.id || "");
    const date = String(raw.date || "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const amount = Number(raw.amount || 0);
    if (!Number.isFinite(amount) || amount >= 0) continue;
    const merchant = String(raw?.merchant?.name || raw?.merchant || raw?.plaidName || "Unknown").trim();
    const plaidName = String(raw?.plaidName || raw?.description || "").trim();
    const notes = String(raw?.notes || "").trim();
    const category = String(raw?.category?.name || raw?.categoryName || raw?.category || "Uncategorized").trim();
    const account = String(raw?.account?.displayName || raw?.accountName || raw?.account || "").trim();
    const tags = Array.isArray(raw?.tags)
      ? raw.tags.map((t) => (typeof t === "string" ? t : t?.name)).filter(Boolean)
      : [];

    const baseClue = extractTransactionLocationClue({
      merchant,
      plaidName,
      notes,
      category,
    });

    const txOverride = overrideObj[`tx:${id}`] || overrideObj[`merchant:${baseClue.merchantKey}`] || null;
    let lat = baseClue.lat;
    let lng = baseClue.lng;
    let label = baseClue.label;
    let precision = baseClue.precision;
    let source = baseClue.source;
    let isOnline = baseClue.isOnline;
    let geocodeCandidate = baseClue.geocodeCandidate;

    if (txOverride && Number.isFinite(Number(txOverride.lat)) && Number.isFinite(Number(txOverride.lng))) {
      lat = Number(txOverride.lat);
      lng = Number(txOverride.lng);
      label = String(txOverride.label || label || merchant);
      precision = "custom";
      source = "custom";
      isOnline = false;
      geocodeCandidate = null;
    } else if (geocodeCandidate) {
      const cached = cacheObj[geocodeCandidate.cacheKey];
      if (cached) {
        if (cached.found && Number.isFinite(Number(cached.lat)) && Number.isFinite(Number(cached.lng))) {
          lat = Number(cached.lat);
          lng = Number(cached.lng);
          label = String(cached.label || label || geocodeCandidate.query);
          precision = cached.precision || "poi";
          source = "osm";
          geocodeCandidate = null;
        } else if (cached.notFound) {
          // Negative cache prevents hammering Nominatim on repeat renders
          geocodeCandidate = null;
        }
      }
    }

    resolved.push({
      id,
      date,
      amount,
      spend: amount < 0 ? Math.abs(amount) : 0,
      merchant,
      merchantKey: baseClue.merchantKey,
      plaidName,
      notes,
      category,
      account,
      tags,
      lat,
      lng,
      label,
      city: baseClue.city || "",
      region: baseClue.region || "",
      precision,
      source,
      clue: baseClue.clue,
      isOnline,
      isTransfer: baseClue.isTransfer,
      geocodeCandidate,
    });
  }

  // Second pass: infer home center & dated travel points for biasing pending OSM queries
  const homeCenter = inferHomeCentroid(resolved);
  const datedPoints = resolved
    .filter(
      (r) =>
        !r.isOnline &&
        !r.isTransfer &&
        Number.isFinite(r.lat) &&
        Number.isFinite(r.lng) &&
        r.date &&
        ["custom", "osm", "parsed_city", "parsed_transit"].includes(r.source)
    )
    .map((r) => ({
      ms: Date.parse(`${r.date}T12:00:00Z`),
      lat: r.lat,
      lng: r.lng,
    }))
    .filter((p) => Number.isFinite(p.ms))
    .sort((a, b) => a.ms - b.ms);

  // Deduplicate pending OSM queries, prioritizing non-located / state-fallback items with highest spend
  const pendingMap = new Map();
  for (const r of resolved) {
    if (!r.geocodeCandidate || r.isTransfer) continue;
    const cand = r.geocodeCandidate;
    // If bare merchant needs local bias, scope its cacheKey to the nearest coarse ~25mi grid cell
    let bias = homeCenter;
    let effectiveCacheKey = cand.cacheKey;
    if (cand.needsLocalBias) {
      bias = inferTemporalBias(r.date, datedPoints, homeCenter);
      if (!bias) {
        // Without a home or travel anchor, bare merchant names would match random foreign places
        r.geocodeCandidate = null;
        continue;
      }
      if (bias) {
        effectiveCacheKey = `${cand.cacheKey}@${bias.lat.toFixed(1)},${bias.lng.toFixed(1)}`;
        // Check cache again with biased key!
        const biasedCached = cacheObj[effectiveCacheKey];
        if (biasedCached) {
          if (biasedCached.found && Number.isFinite(Number(biasedCached.lat)) && Number.isFinite(Number(biasedCached.lng))) {
            r.lat = Number(biasedCached.lat);
            r.lng = Number(biasedCached.lng);
            r.label = String(biasedCached.label || r.merchant);
            r.precision = biasedCached.precision || "poi";
            r.source = "osm";
            r.geocodeCandidate = null;
            continue;
          }
          if (biasedCached.notFound) {
            r.geocodeCandidate = null;
            continue;
          }
        }
      }
    }

    r.geocodeCandidate = {
      ...cand,
      cacheKey: effectiveCacheKey,
      biasLat: bias?.lat ?? null,
      biasLng: bias?.lng ?? null,
    };

    const existing = pendingMap.get(effectiveCacheKey);
    if (existing) {
      existing.totalSpend += r.spend;
      existing.txCount += 1;
    } else {
      pendingMap.set(effectiveCacheKey, {
        cacheKey: effectiveCacheKey,
        query: cand.query,
        merchantQuery: cand.merchantQuery || null,
        fallbackQuery: cand.fallbackQuery || null,
        needsLocalBias: Boolean(cand.needsLocalBias),
        refinesExisting: Boolean(cand.refinesExisting),
        biasLat: bias?.lat ?? null,
        biasLng: bias?.lng ?? null,
        totalSpend: r.spend,
        txCount: 1,
      });
    }
  }

  // Sort: unlocated/state-level first, then highest spend
  const pendingGeocodes = Array.from(pendingMap.values()).sort((a, b) => {
    if (a.refinesExisting !== b.refinesExisting) return a.refinesExisting ? 1 : -1;
    return b.totalSpend - a.totalSpend || b.txCount - a.txCount;
  });

  // Clean geocodeCandidate down to cacheKey on serialized rows
  const cleanRows = resolved.map((r) => ({
    ...r,
    geocodeKey: r.geocodeCandidate?.cacheKey || null,
    geocodeCandidate: undefined,
  }));

  const locatedCount = cleanRows.filter((r) => Number.isFinite(r.lat) && Number.isFinite(r.lng) && !r.isTransfer).length;
  const physicalLocatedCount = cleanRows.filter(
    (r) => Number.isFinite(r.lat) && Number.isFinite(r.lng) && !r.isOnline && !r.isTransfer
  ).length;
  const unlocatedPhysicalCount = cleanRows.filter(
    (r) => (!Number.isFinite(r.lat) || !Number.isFinite(r.lng)) && !r.isOnline && !r.isTransfer
  ).length;

  return {
    transactions: cleanRows,
    homeCenter,
    pendingGeocodes,
    summary: {
      totalCount: cleanRows.length,
      locatedCount,
      physicalLocatedCount,
      unlocatedPhysicalCount,
      onlineCount: cleanRows.filter((r) => r.isOnline && !r.isTransfer).length,
      transferCount: cleanRows.filter((r) => r.isTransfer).length,
      pendingGeocodeCount: pendingGeocodes.length,
    },
  };
}
