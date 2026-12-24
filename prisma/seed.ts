import { DiscountType, PrismaClient, Role, ShopStatus } from '@prisma/client';
import bcrypt from 'bcrypt';

const prisma = new PrismaClient();

interface SeedVariant {
  name: string;
  sku: string;
  price?: number;
  quantity: number;
  attributes: { name: string; value: string }[];
}

interface SeedProduct {
  name: string;
  slug: string;
  sku: string;
  category: string;
  brand: string | null;
  price: number;
  compareAtPrice?: number;
  shortDescription: string;
  description: string;
  isFeatured: boolean;
  tags: string[];
  specifications: { key: string; value: string }[];
  images: string[];
  stock: number;
  lowStockThreshold: number;
  variants?: SeedVariant[];
}

const categories = [
  { name: 'Audio & Headphones', slug: 'audio', description: 'Wireless headphones and earbuds tuned for immersive everyday listening.', sortOrder: 1 },
  { name: 'Speakers', slug: 'speakers', description: 'Portable Bluetooth speakers with room-filling sound.', sortOrder: 2 },
  { name: 'Charging & Power', slug: 'charging-power', description: 'Fast chargers, power banks and travel-ready charging essentials.', sortOrder: 3 },
  { name: 'Keyboards & Mice', slug: 'keyboards-mice', description: 'Precision input gear for a cleaner, more productive desk.', sortOrder: 4 },
  { name: 'Mobile Accessories', slug: 'mobile-accessories', description: 'MagSafe chargers, cables and everyday phone essentials.', sortOrder: 5 },
  { name: 'Wearables', slug: 'wearables', description: 'Smartwatches and fitness bands for health, sport and daily life.', sortOrder: 6 },
];

const brands = [
  { name: 'Apple', slug: 'apple', iconKey: 'phone', accentColor: '#0B1423', description: 'iPhone, Mac, Watch and audio accessories designed to work together.' },
  { name: 'Samsung', slug: 'samsung', iconKey: 'phone', accentColor: '#1046F9', description: 'Galaxy earbuds and smartwatches with Galaxy AI.' },
  { name: 'JBL', slug: 'jbl', iconKey: 'speaker', accentColor: '#EA580C', description: 'Bold portable sound built for every adventure.' },
  { name: 'Bose', slug: 'bose', iconKey: 'headphones', accentColor: '#0B1423', description: 'Premium audio engineered for deep, immersive sound.' },
  { name: 'Aspor', slug: 'aspor', iconKey: 'battery', accentColor: '#0D9488', description: 'Fast chargers, cables and power banks for everyday devices.' },
  { name: 'Green Lion', slug: 'green-lion', iconKey: 'cable', accentColor: '#0E9F6E', description: 'Smart accessories for work, travel and everyday carry.' },
  { name: 'Google', slug: 'google', iconKey: 'bolt', accentColor: '#0D37D2', description: 'Fitbit health and fitness tracking powered by Google.' },
];

const products: SeedProduct[] = [
  {
    name: 'Apple AirPods Max 2',
    slug: 'apple-airpods-max-2',
    sku: 'APL-APM2',
    category: 'audio',
    brand: 'apple',
    price: 579.0,
    compareAtPrice: 629.0,
    shortDescription:
      'Over-ear wireless headphones with Active Noise Cancellation, Personalized Spatial Audio and up to 20 hours of battery life.',
    description:
      'AirPods Max 2 surround you with high-fidelity audio and powerful Active Noise Cancellation in a distinctive over-ear design. Apple-designed dynamic drivers deliver deep bass, crisp highs and rich mids, while Adaptive EQ tailors sound to the fit of your cushions. Personalized Spatial Audio with dynamic head tracking places sound all around you, and Transparency mode lets the outside world in with a single press. Bluetooth 5.3, Siri support and a comfortable knit-mesh canopy make them an everyday listening companion.',
    isFeatured: true,
    tags: ['wireless', 'noise cancelling', 'bluetooth', 'over-ear'],
    specifications: [
      { key: 'Driver', value: 'Apple-designed dynamic driver' },
      { key: 'Noise cancellation', value: 'Active Noise Cancellation + Transparency mode' },
      { key: 'Battery life', value: 'Up to 20 hours' },
      { key: 'Connectivity', value: 'Bluetooth 5.3' },
      { key: 'Audio features', value: 'Adaptive EQ, Personalized Spatial Audio, Live Listen' },
      { key: 'Controls', value: 'Digital Crown, Siri voice assistant' },
    ],
    images: ['/products/airpods-max-2-blue.webp', '/products/airpods-max-2-silver.webp', '/products/airpods-max-2-grey.webp'],
    stock: 0,
    lowStockThreshold: 5,
    variants: [
      { name: 'Sky Blue', sku: 'APL-APM2-BLU', price: 579.0, quantity: 12, attributes: [{ name: 'Color', value: 'Sky Blue' }] },
      { name: 'Silver', sku: 'APL-APM2-SLV', price: 579.0, quantity: 9, attributes: [{ name: 'Color', value: 'Silver' }] },
      { name: 'Space Grey', sku: 'APL-APM2-GRY', price: 579.0, quantity: 7, attributes: [{ name: 'Color', value: 'Space Grey' }] },
    ],
  },
  {
    name: 'Apple AirPods Pro 3 with MagSafe Charging Case',
    slug: 'apple-airpods-pro-3',
    sku: 'APL-APP3',
    category: 'audio',
    brand: 'apple',
    price: 249.0,
    compareAtPrice: 289.0,
    shortDescription:
      'In-ear wireless earbuds with Active Noise Cancellation, Adaptive EQ, Live Translation and a MagSafe charging case.',
    description:
      'AirPods Pro 3 deliver immersive sound with Active Noise Cancellation that blocks out the world around you, plus Transparency mode when you need to stay aware. Adaptive EQ tunes music to your ear in real time, while Live Translation and Siri help you move through the day. The MagSafe charging case protects your earbuds and adds convenient wireless charging, with up to 24 hours of listening time.',
    isFeatured: true,
    tags: ['earbuds', 'anc', 'magsafe', 'bluetooth'],
    specifications: [
      { key: 'Type', value: 'In-ear true wireless earbuds' },
      { key: 'Connectivity', value: 'Bluetooth 5.3' },
      { key: 'Battery life', value: 'Up to 24 hours with charging case' },
      { key: 'Noise cancellation', value: 'Active Noise Cancellation + Transparency mode' },
      { key: 'Charging', value: 'MagSafe, USB-C and Apple Watch charger' },
      { key: 'Durability', value: 'IP54 dust, sweat and water resistant' },
      { key: 'Features', value: 'Adaptive EQ, Live Translation, Siri' },
    ],
    images: ['/products/airpods-pro-3-1.webp', '/products/airpods-pro-3-2.webp'],
    stock: 42,
    lowStockThreshold: 8,
  },
  {
    name: 'Samsung Galaxy Buds 4 Pro',
    slug: 'samsung-galaxy-buds-4-pro',
    sku: 'SAM-GB4P',
    category: 'audio',
    brand: 'samsung',
    price: 229.0,
    compareAtPrice: 259.0,
    shortDescription:
      'True wireless earbuds with Active Noise Cancellation, Super Clear Call, Galaxy AI and up to 30 hours of battery life with the case.',
    description:
      'Galaxy Buds 4 Pro pair premium sound with intelligent features that make every call and playlist better. Active Noise Cancellation shuts out distractions, Super Clear Call keeps your voice crisp, and Galaxy AI helps you communicate naturally across languages. With up to 30 hours of playback including the charging case and a comfortable in-ear fit, they are made for all-day listening.',
    isFeatured: false,
    tags: ['earbuds', 'anc', 'galaxy ai', 'bluetooth'],
    specifications: [
      { key: 'Type', value: 'In-ear true wireless earbuds' },
      { key: 'Connectivity', value: 'Bluetooth 6.1' },
      { key: 'Battery life', value: 'Up to 30 hours with charging case' },
      { key: 'Noise cancellation', value: 'Active Noise Cancellation' },
      { key: 'Features', value: 'Super Clear Call, Galaxy AI, voice assistant support' },
      { key: 'Colors', value: 'Black, White' },
    ],
    images: ['/products/galaxy-buds-4-pro-2.webp', '/products/galaxy-buds-4-pro-1.webp'],
    stock: 0,
    lowStockThreshold: 5,
    variants: [
      { name: 'Black', sku: 'SAM-GB4P-BLK', price: 229.0, quantity: 24, attributes: [{ name: 'Color', value: 'Black' }] },
      { name: 'White', sku: 'SAM-GB4P-WHT', price: 229.0, quantity: 18, attributes: [{ name: 'Color', value: 'White' }] },
    ],
  },
  {
    name: 'JBL Go 5 Ultra Portable Speaker',
    slug: 'jbl-go-5-ultra-portable-speaker',
    sku: 'JBL-GO5U',
    category: 'speakers',
    brand: 'jbl',
    price: 59.99,
    compareAtPrice: 74.99,
    shortDescription:
      'Pocket-sized Bluetooth speaker with JBL Pro Sound, Auracast multi-speaker pairing, IP68 protection and up to 10 hours of playtime.',
    description:
      'Big JBL sound in a grab-and-go package. The JBL Go 5 Ultra fills small spaces with punchy bass and clear vocals, while Auracast lets you pair multiple compatible speakers for a bigger soundstage. IP68 waterproof, dustproof and drop-proof construction means it is ready for the beach, shower or backyard, and the built-in loop clips onto bags and bikes. Enjoy up to 10 hours of battery life, ambient edge lighting and lossless USB-C audio.',
    isFeatured: true,
    tags: ['bluetooth speaker', 'waterproof', 'portable', 'auracast'],
    specifications: [
      { key: 'Sound', value: 'JBL Pro Sound with deep bass' },
      { key: 'Battery life', value: 'Up to 10 hours' },
      { key: 'Durability', value: 'IP68 waterproof, dustproof and drop-proof' },
      { key: 'Connectivity', value: 'Bluetooth, Auracast, USB-C lossless audio' },
      { key: 'App support', value: 'JBL Portable app' },
      { key: 'Extras', value: 'Ambient edge lighting effects' },
    ],
    images: ['/products/jbl-go-5-black.webp', '/products/jbl-go-5-blue.webp', '/products/jbl-go-5-purple.webp'],
    stock: 0,
    lowStockThreshold: 6,
    variants: [
      { name: 'Black', sku: 'JBL-GO5U-BLK', price: 59.99, quantity: 38, attributes: [{ name: 'Color', value: 'Black' }] },
      { name: 'Blue', sku: 'JBL-GO5U-BLU', price: 59.99, quantity: 22, attributes: [{ name: 'Color', value: 'Blue' }] },
      { name: 'Purple', sku: 'JBL-GO5U-PUR', price: 59.99, quantity: 15, attributes: [{ name: 'Color', value: 'Purple' }] },
    ],
  },
  {
    name: 'Bose SoundLink Revolve II Bluetooth Speaker',
    slug: 'bose-soundlink-revolve-ii',
    sku: 'BOS-SLR2',
    category: 'speakers',
    brand: 'bose',
    price: 199.0,
    compareAtPrice: 229.0,
    shortDescription:
      '360-degree Bluetooth speaker with deep, immersive sound, 13-hour battery life and a water-resistant design.',
    description:
      'The SoundLink Revolve II is engineered to deliver true 360-degree sound, so everyone in the room gets the same rich experience. Place it in the centre of a gathering or near a wall to reflect sound and fill the space. It pairs easily over Bluetooth, works with the Bose Connect app for custom EQ and party mode, and is built with a water-resistant IP55 rating for poolside listening. A built-in microphone lets you take calls straight from the speaker.',
    isFeatured: false,
    tags: ['bluetooth speaker', '360 sound', 'portable', 'bose'],
    specifications: [
      { key: 'Sound', value: '360-degree omnidirectional audio' },
      { key: 'Battery life', value: 'Up to 13 hours' },
      { key: 'Water resistance', value: 'IP55' },
      { key: 'Connectivity', value: 'Bluetooth 4.1, 3.5 mm AUX' },
      { key: 'App support', value: 'Bose Connect app with custom EQ and Party Mode' },
      { key: 'Extras', value: 'Built-in speakerphone, tripod thread mount' },
    ],
    images: ['/products/bose-revolve-ii-2.webp', '/products/bose-revolve-ii-silver.webp'],
    stock: 0,
    lowStockThreshold: 4,
    variants: [
      { name: 'Black', sku: 'BOS-SLR2-BLK', price: 199.0, quantity: 12, attributes: [{ name: 'Color', value: 'Black' }] },
      { name: 'Silver', sku: 'BOS-SLR2-SLV', price: 199.0, quantity: 7, attributes: [{ name: 'Color', value: 'Silver' }] },
    ],
  },
  {
    name: 'Aspor A336 20000mAh 22.5W Power Bank',
    slug: 'aspor-a336-20000mah-power-bank',
    sku: 'ASP-A336',
    category: 'charging-power',
    brand: 'aspor',
    price: 29.99,
    compareAtPrice: 39.99,
    shortDescription:
      'High-capacity 20,000mAh power bank with 22.5W fast charging, dual outputs and a clear digital battery display.',
    description:
      'Keep your phone, earbuds and tablet charged through long days and longer trips. The Aspor A336 packs a 20,000mAh battery (12,000mAh rated capacity) and delivers up to 22.5W fast charging to compatible devices. USB-A and USB-C outputs let you power two devices at once, while the LED display shows exactly how much battery is left. A compact, durable shell makes it easy to slip into a backpack or carry-on.',
    isFeatured: true,
    tags: ['power bank', 'fast charging', '20000mah', 'usb-c'],
    specifications: [
      { key: 'Capacity', value: '20,000mAh (12,000mAh rated capacity)' },
      { key: 'Output', value: 'Up to 22.5W fast charging' },
      { key: 'Ports', value: 'USB-A and USB-C outputs' },
      { key: 'Display', value: 'LED battery percentage readout' },
      { key: 'Charging', value: 'Simultaneous charging for multiple devices' },
      { key: 'Design', value: 'Compact, durable shell' },
    ],
    images: ['/products/aspor-a336-1.webp', '/products/aspor-a336-2.webp'],
    stock: 64,
    lowStockThreshold: 10,
  },
  {
    name: 'Aspor A313 PD 10000mAh MagSafe Power Bank',
    slug: 'aspor-a313-magsafe-power-bank',
    sku: 'ASP-A313',
    category: 'charging-power',
    brand: 'aspor',
    price: 24.99,
    compareAtPrice: 34.99,
    shortDescription:
      'Magnetic wireless power bank with 15W wireless charging, 22.5W USB-C PD output, a built-in stand and LED display.',
    description:
      'Snap the Aspor A313 onto a compatible phone for cable-free top-ups at up to 15W, or use the built-in USB-C cable for fast 22.5W wired charging. The 10,000mAh cell is enough for a full day of heavy use, and the fold-out phone stand keeps your screen visible while charging. An LED display shows remaining power, while multi-layer protection guards against overcharging, overheating and short circuits.',
    isFeatured: true,
    tags: ['magsafe', 'power bank', 'wireless charging', 'usb-c'],
    specifications: [
      { key: 'Capacity', value: '10,000mAh' },
      { key: 'Wireless output', value: '15W magnetic wireless charging' },
      { key: 'Wired output', value: '22.5W USB-C PD' },
      { key: 'Extras', value: 'Built-in USB-C cable, fold-out phone stand, LED display' },
      { key: 'Safety', value: 'Multi-protection chipset' },
    ],
    images: ['/products/aspor-a313-1.webp', '/products/aspor-a313-2.webp'],
    stock: 47,
    lowStockThreshold: 8,
  },
  {
    name: 'Aspor A892 Universal GaN 20W World Travel Charger',
    slug: 'aspor-a892-gan-20w-travel-charger',
    sku: 'ASP-A892',
    category: 'charging-power',
    brand: 'aspor',
    price: 27.99,
    compareAtPrice: 39.99,
    shortDescription:
      'Compact 20W GaN travel charger with PD 3.0 fast charging, universal 100–240V input and interchangeable international plugs.',
    description:
      'One charger for every trip. The Aspor A892 uses gallium nitride (GaN) technology to deliver 20W of PD 3.0 fast charging from a body that is smaller than a standard adapter. Universal 100–240V input and swappable plug heads cover the US, UK, EU and AU, so you can top up your phone or tablet wherever you land. Built-in short-circuit, over-current and over-temperature protection keeps your devices safe.',
    isFeatured: false,
    tags: ['gan charger', 'travel adapter', 'usb-c', 'pd 3.0'],
    specifications: [
      { key: 'Output', value: '20W GaN fast charging' },
      { key: 'Protocol', value: 'USB-C PD 3.0' },
      { key: 'Input', value: '100–240V universal' },
      { key: 'Plugs', value: 'Interchangeable US / UK / EU / AU' },
      { key: 'Safety', value: 'Short-circuit, over-current and over-temperature protection' },
      { key: 'Warranty', value: '6 months' },
    ],
    images: ['/products/aspor-a892-1.webp', '/products/aspor-a892-2.webp'],
    stock: 53,
    lowStockThreshold: 8,
  },
  {
    name: 'Apple Magic Keyboard with Touch ID and Numeric Keypad (USB-C)',
    slug: 'apple-magic-keyboard-touch-id',
    sku: 'APL-MK-TID',
    category: 'keyboards-mice',
    brand: 'apple',
    price: 229.0,
    compareAtPrice: 249.0,
    shortDescription:
      'Wireless keyboard with Touch ID, a full numeric keypad and USB-C charging, designed for Mac with Apple silicon.',
    description:
      'The Magic Keyboard with Touch ID and Numeric Keypad brings comfortable, precise typing and secure authentication to your Mac. Touch ID lets you unlock your Mac, authenticate purchases and switch user profiles with the touch of a finger. A full-size layout with document navigation keys and a numeric keypad speeds up spreadsheets and data entry, while the rechargeable battery lasts about a month or more per charge. Connect over Bluetooth and charge with the included USB-C cable.',
    isFeatured: true,
    tags: ['keyboard', 'wireless', 'touch id', 'usb-c'],
    specifications: [
      { key: 'Compatibility', value: 'Mac with Apple silicon (macOS 15.1 or later)' },
      { key: 'Layout', value: 'US English, full size with numeric keypad' },
      { key: 'Authentication', value: 'Touch ID' },
      { key: 'Connectivity', value: 'Bluetooth' },
      { key: 'Charging', value: 'USB-C cable included' },
      { key: 'Battery', value: 'Built-in rechargeable battery, month-long battery life' },
    ],
    images: ['/products/magic-keyboard-white.webp', '/products/magic-keyboard-black.webp'],
    stock: 0,
    lowStockThreshold: 4,
    variants: [
      { name: 'White keys', sku: 'APL-MK-TID-WHT', price: 229.0, quantity: 14, attributes: [{ name: 'Color', value: 'White' }] },
      { name: 'Black keys', sku: 'APL-MK-TID-BLK', price: 229.0, quantity: 9, attributes: [{ name: 'Color', value: 'Black' }] },
    ],
  },
  {
    name: 'Green Lion Wireless Turtle Mouse',
    slug: 'green-lion-wireless-turtle-mouse',
    sku: 'GRL-TURTLE',
    category: 'keyboards-mice',
    brand: 'green-lion',
    price: 24.99,
    compareAtPrice: 29.99,
    shortDescription:
      'Rechargeable multi-mode wireless mouse with 2.4GHz and dual Bluetooth connections and adjustable DPI up to 2400.',
    description:
      'The Green Lion Wireless Turtle Mouse connects to up to three devices and switches between them with a single button. Use the 2.4GHz USB or Type-C receiver for lag-free control, or pair over Bluetooth to two devices at once. An optical sensor with four DPI steps (800 / 1200 / 1600 / 2400) adapts from detailed design work to everyday browsing, and the 400mAh rechargeable battery keeps you going for days. The compact shell is comfortable in either hand and easy to pack.',
    isFeatured: false,
    tags: ['wireless mouse', 'bluetooth', 'rechargeable', '2400 dpi'],
    specifications: [
      { key: 'Connectivity', value: '2.4GHz USB/Type-C receiver + Bluetooth 1 + Bluetooth 2' },
      { key: 'Sensor', value: 'Optical, 800 / 1200 / 1600 / 2400 DPI' },
      { key: 'Battery', value: '400mAh rechargeable' },
      { key: 'Click life', value: '3 million clicks' },
      { key: 'Range', value: 'Up to 10 metres' },
      { key: 'Warranty', value: '6 months' },
    ],
    images: ['/products/green-lion-mouse-1.webp', '/products/green-lion-mouse-2.webp'],
    stock: 58,
    lowStockThreshold: 10,
  },
  {
    name: 'Apple MagSafe Charger (1m)',
    slug: 'apple-magsafe-charger',
    sku: 'APL-MAGSAFE',
    category: 'mobile-accessories',
    brand: 'apple',
    price: 45.0,
    compareAtPrice: 55.0,
    shortDescription:
      'Wireless charger with perfectly aligned magnets for up to 15W fast charging on MagSafe-compatible iPhones.',
    description:
      'Snap on and power up. The Apple MagSafe Charger uses a ring of magnets to align perfectly with MagSafe-compatible iPhones, delivering up to 15W of wireless charging without fiddling with cables. The integrated 1-metre USB-C cable is durable and travel-friendly, and the charger also works with Qi-compatible devices at standard wireless charging speeds. Pair it with a 20W USB-C power adapter for the fastest charge.',
    isFeatured: true,
    tags: ['magsafe', 'wireless charger', 'iphone', 'usb-c'],
    specifications: [
      { key: 'Wireless charging', value: 'Up to 15W with MagSafe-compatible iPhone' },
      { key: 'Compatibility', value: 'MagSafe and Qi-enabled devices' },
      { key: 'Cable', value: 'Integrated 1 m USB-C cable' },
      { key: 'Alignment', value: 'Magnetically aligned' },
      { key: 'Power adapter', value: 'Sold separately (20W USB-C recommended)' },
    ],
    images: ['/products/magsafe-charger-1.webp', '/products/magsafe-charger-2.webp'],
    stock: 76,
    lowStockThreshold: 12,
  },
  {
    name: 'Aspor A012 100W USB-C to USB-C Cable',
    slug: 'aspor-a012-100w-usb-c-cable',
    sku: 'ASP-A012',
    category: 'mobile-accessories',
    brand: 'aspor',
    price: 9.99,
    compareAtPrice: 13.99,
    shortDescription:
      'Nylon-braided 100W USB-C to USB-C cable for laptops, phones and tablets, with 480Mbps data transfer and reinforced connectors.',
    description:
      'A fast-charging cable built to last. The Aspor A012 supports up to 100W (20V/5A) power delivery, enough to charge USB-C laptops, tablets and phones at full speed, while transferring data at up to 480Mbps. The tightly braided nylon jacket and reinforced strain reliefs resist fraying and bending, and a built-in safety chip manages charging current. Available in 1m and 2m lengths.',
    isFeatured: false,
    tags: ['usb-c cable', '100w', 'braided', 'fast charging'],
    specifications: [
      { key: 'Power', value: 'Up to 100W (20V/5A)' },
      { key: 'Data transfer', value: 'Up to 480Mbps' },
      { key: 'Connectors', value: 'USB-C to USB-C, reinforced' },
      { key: 'Jacket', value: 'Nylon braided' },
      { key: 'Safety', value: 'Built-in smart charging chip' },
      { key: 'Warranty', value: '6 months' },
    ],
    images: ['/products/aspor-a012-cable-1.webp', '/products/aspor-a012-cable-2.webp'],
    stock: 0,
    lowStockThreshold: 15,
    variants: [
      { name: '1 metre', sku: 'ASP-A012-1M', price: 9.99, quantity: 90, attributes: [{ name: 'Length', value: '1 m' }] },
      { name: '2 metres', sku: 'ASP-A012-2M', price: 12.99, quantity: 60, attributes: [{ name: 'Length', value: '2 m' }] },
    ],
  },
  {
    name: 'Wireless Charging Pad 7.5W Special Edition',
    slug: 'wireless-charging-pad-7-5w',
    sku: 'VN-WCP-75',
    category: 'mobile-accessories',
    brand: null,
    price: 19.99,
    compareAtPrice: 27.99,
    shortDescription:
      'Slim 7.5W wireless charging pad with a 1.2m cable and non-slip surface for convenient bedside or desk top-ups.',
    description:
      'Drop your phone on the pad and let it charge. This slim wireless charging pad delivers up to 7.5W to compatible Qi devices and is compact enough for a nightstand, desk or hotel room. The non-slip top keeps your phone stable, while a subtle LED indicator confirms charging is active. A 1.2-metre USB cable is included so you can plug in and power up straight away.',
    isFeatured: false,
    tags: ['wireless charger', 'qi', 'charging pad', 'desk'],
    specifications: [
      { key: 'Output', value: 'Up to 7.5W wireless charging' },
      { key: 'Compatibility', value: 'Qi-enabled devices' },
      { key: 'Dimensions', value: '95 mm diameter × 14 mm' },
      { key: 'Cable', value: '1.2 m (4 ft) USB cable included' },
      { key: 'Surface', value: 'Non-slip charging surface' },
    ],
    images: ['/products/wireless-charging-pad-1.webp', '/products/wireless-charging-pad-2.webp'],
    stock: 41,
    lowStockThreshold: 8,
  },
  {
    name: 'Apple Watch Ultra 4',
    slug: 'apple-watch-ultra-4',
    sku: 'APL-AWU4',
    category: 'wearables',
    brand: 'apple',
    price: 899.0,
    compareAtPrice: 949.0,
    shortDescription:
      'Rugged 49mm titanium smartwatch with a flat sapphire LTPO3 OLED display, dual-band GPS and advanced health and adventure features.',
    description:
      'Built for endurance athletes and everyday adventurers, Apple Watch Ultra 4 is housed in lightweight Grade 5 titanium with a raised edge that protects the flat sapphire crystal display. The bright LTPO3 OLED screen stays readable in direct sunlight, while precision dual-frequency GPS and a long-lasting battery keep up with long runs, hikes and open-water swims. Advanced sensors track heart rate, sleep, workouts and recovery, and the Action button gives you instant control with gloves on.',
    isFeatured: true,
    tags: ['smartwatch', 'titanium', 'gps', 'fitness'],
    specifications: [
      { key: 'Case', value: 'Grade 5 titanium, 49 × 44 × 12 mm' },
      { key: 'Display', value: '422 × 514 px flat sapphire LTPO3 OLED, 3000 nits peak' },
      { key: 'Weight', value: '63 g (Natural) / 63.1 g (Black)' },
      { key: 'GPS', value: 'Precision dual-frequency GPS' },
      { key: 'Water resistance', value: 'Designed for water sports and diving' },
      { key: 'Finishes', value: 'Natural Titanium, Black Titanium' },
    ],
    images: ['/products/apple-watch-ultra-4-natural.webp', '/products/apple-watch-ultra-4-black.webp'],
    stock: 0,
    lowStockThreshold: 3,
    variants: [
      { name: '49mm Natural Titanium', sku: 'APL-AWU4-NAT', price: 899.0, quantity: 8, attributes: [{ name: 'Finish', value: 'Natural Titanium' }, { name: 'Case size', value: '49mm' }] },
      { name: '49mm Black Titanium', sku: 'APL-AWU4-BLK', price: 899.0, quantity: 5, attributes: [{ name: 'Finish', value: 'Black Titanium' }, { name: 'Case size', value: '49mm' }] },
    ],
  },
  {
    name: 'Samsung Galaxy Watch 8',
    slug: 'samsung-galaxy-watch-8',
    sku: 'SAM-GW8',
    category: 'wearables',
    brand: 'samsung',
    price: 279.0,
    compareAtPrice: 309.0,
    shortDescription:
      'Sleek Galaxy AI smartwatch with a Super AMOLED display, 3nm processor, dual-band GPS and up to 30 hours of battery life.',
    description:
      'Meet your everyday health and fitness companion. Galaxy Watch 8 pairs a bright Super AMOLED display with a fast 3nm processor and Galaxy AI features including Google Gemini, so you can get answers, log workouts and manage your day from your wrist. Dual-band GPS tracks routes accurately, while heart-rate, sleep, calorie and multi-sport monitoring help you understand your progress. It is water-resistant to IP68 and delivers up to 30 hours of battery life.',
    isFeatured: false,
    tags: ['smartwatch', 'galaxy ai', 'amoled', 'fitness'],
    specifications: [
      { key: 'Display', value: 'Super AMOLED' },
      { key: 'Processor', value: '3nm processor with Galaxy AI' },
      { key: 'Battery life', value: 'Up to 30 hours' },
      { key: 'Water resistance', value: 'IP68' },
      { key: 'GPS', value: 'Dual-band GPS' },
      { key: 'Health', value: 'Heart rate, sleep monitoring, calorie counter, multiple sports modes' },
      { key: 'Connectivity', value: 'Bluetooth calling, text and notifications' },
    ],
    images: ['/products/galaxy-watch-8-silver.webp', '/products/galaxy-watch-8-graphite.webp'],
    stock: 0,
    lowStockThreshold: 4,
    variants: [
      { name: '40mm Silver', sku: 'SAM-GW8-40S', price: 279.0, quantity: 16, attributes: [{ name: 'Case size', value: '40mm' }, { name: 'Color', value: 'Silver' }] },
      { name: '44mm Graphite', sku: 'SAM-GW8-44G', price: 279.0, quantity: 11, attributes: [{ name: 'Case size', value: '44mm' }, { name: 'Color', value: 'Graphite' }] },
    ],
  },
  {
    name: 'Google Fitbit Air',
    slug: 'google-fitbit-air',
    sku: 'GOO-FBAIR',
    category: 'wearables',
    brand: 'google',
    price: 129.99,
    compareAtPrice: 159.99,
    shortDescription:
      'Lightweight fitness band with up to 7 days of battery life, Gemini-powered health coaching and advanced sleep and recovery tracking.',
    description:
      'Fitbit Air is a slim, comfortable health tracker designed to be worn day and night. Its micro-adjustable band fits a wide range of wrists, while advanced sleep and recovery tracking helps you understand how ready you are for the day. Gemini-powered health coaching turns your data into practical guidance, and up to seven days of battery life means less time on the charger and more time moving.',
    isFeatured: false,
    tags: ['fitness band', 'sleep tracking', 'gemini', 'wearable'],
    specifications: [
      { key: 'Battery life', value: 'Up to 7 days' },
      { key: 'Coaching', value: 'Gemini-powered health coaching' },
      { key: 'Fit', value: 'Micro-adjustable comfortable band' },
      { key: 'Tracking', value: 'Advanced sleep and recovery tracking' },
      { key: 'Colors', value: 'Obsidian, Blue, Berry' },
      { key: 'Edition', value: 'Premium Stephen Curry edition design details' },
    ],
    images: ['/products/fitbit-air-black.webp', '/products/fitbit-air-blue.webp', '/products/fitbit-air-berry.webp'],
    stock: 0,
    lowStockThreshold: 5,
    variants: [
      { name: 'Obsidian', sku: 'GOO-FBAIR-OBS', price: 129.99, quantity: 26, attributes: [{ name: 'Color', value: 'Obsidian' }] },
      { name: 'Blue', sku: 'GOO-FBAIR-BLU', price: 129.99, quantity: 17, attributes: [{ name: 'Color', value: 'Blue' }] },
      { name: 'Berry', sku: 'GOO-FBAIR-BRY', price: 129.99, quantity: 12, attributes: [{ name: 'Color', value: 'Berry' }] },
    ],
  },
];

async function seedAdmin() {
  const username = (process.env.ADMIN_USERNAME || 'admin').trim().toLowerCase();
  const email = (process.env.ADMIN_EMAIL || 'admin@example.com').trim().toLowerCase();
  const name = (process.env.ADMIN_NAME || 'Main Administrator').trim();
  const password = process.env.ADMIN_PASSWORD;
  if (!password || password.length < 8) {
    throw new Error('ADMIN_PASSWORD must be set in backend/.env (minimum 8 characters).');
  }

  let admin = await prisma.user.findUnique({ where: { username } });
  if (!admin) admin = await prisma.user.findUnique({ where: { email } });

  if (!admin) {
    const passwordHash = await bcrypt.hash(password, 12);
    admin = await prisma.user.create({
      data: { username, email, name, passwordHash, role: Role.ADMIN, isActive: true },
    });
    console.log(`  ✓ Admin account created (username: ${username}, email: ${email})`);
  } else {
    const passwordUnchanged = await bcrypt.compare(password, admin.passwordHash);
    const data: {
      passwordHash?: string;
      role?: Role;
      isActive?: boolean;
      name?: string;
      email?: string;
      username?: string;
      failedLoginAttempts?: number;
      lockedUntil?: null;
    } = {};

    if (!passwordUnchanged) {
      data.passwordHash = await bcrypt.hash(password, 12);
      data.failedLoginAttempts = 0;
      data.lockedUntil = null;
    }
    if (admin.role !== Role.ADMIN) data.role = Role.ADMIN;
    if (!admin.isActive) data.isActive = true;
    if (admin.name !== name) data.name = name;
    if (admin.email !== email) {
      const emailOwner = await prisma.user.findUnique({ where: { email } });
      if (!emailOwner || emailOwner.id === admin.id) data.email = email;
      else console.warn(`  ! ADMIN_EMAIL ${email} is already used by another account; keeping ${admin.email}`);
    }
    if (admin.username !== username) {
      const usernameOwner = await prisma.user.findUnique({ where: { username } });
      if (!usernameOwner || usernameOwner.id === admin.id) data.username = username;
    }

    if (Object.keys(data).length > 0) {
      admin = await prisma.user.update({ where: { id: admin.id }, data });
    }
    console.log(
      `  ✓ Admin account exists (username: ${username}); password ${
        passwordUnchanged ? 'unchanged (env matches stored hash)' : 'updated because ADMIN_PASSWORD changed'
      }`,
    );
  }

  await prisma.auditLog.create({
    data: {
      userId: admin.id,
      action: 'ADMIN_SEEDED',
      entity: 'User',
      entityId: admin.id,
      description: 'Main administrator account ensured by database seed',
    },
  });
  return admin;
}

async function seedCatalog() {
  const categoryIds = new Map<string, string>();
  for (const category of categories) {
    const record = await prisma.category.upsert({
      where: { slug: category.slug },
      update: {},
      create: { ...category, isActive: true },
    });
    categoryIds.set(category.slug, record.id);
  }

  const brandIds = new Map<string, string>();
  for (const brand of brands) {
    const record = await prisma.brand.upsert({
      where: { slug: brand.slug },
      update: { iconKey: brand.iconKey, accentColor: brand.accentColor },
      create: { ...brand, isActive: true },
    });
    brandIds.set(brand.slug, record.id);
  }

  let warehouse =
    (await prisma.warehouse.findFirst({ where: { isDefault: true, isActive: true } })) ??
    (await prisma.warehouse.findFirst({ where: { isActive: true }, orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }] }));
  if (!warehouse) {
    warehouse = await prisma.warehouse.create({
      data: {
        name: 'ZapCart Dispatch Hub',
        code: 'MAIN',
        location: 'ZapCart Dispatch Hub, Trincomalee',
        line1: 'ZapCart Dispatch Hub',
        city: 'Trincomalee',
        state: 'Eastern',
        postalCode: '31000',
        country: 'Sri Lanka',
        latitude: 8.5874,
        longitude: 81.2152,
        isDefault: true,
        isActive: true,
      },
    });
  }
  const warehouseId = warehouse.id;

  let createdProducts = 0;
  for (const item of products) {
    const existing = await prisma.product.findUnique({ where: { slug: item.slug } });
    if (existing) continue;

    const categoryId = categoryIds.get(item.category);
    const brandId = item.brand ? brandIds.get(item.brand) : null;
    if (!categoryId || (item.brand && !brandId)) continue;

    await prisma.$transaction(async (tx) => {
      const product = await tx.product.create({
        data: {
          name: item.name,
          slug: item.slug,
          sku: item.sku,
          categoryId,
          brandId: brandId ?? null,
          price: item.price,
          compareAtPrice: item.compareAtPrice ?? null,
          shortDescription: item.shortDescription,
          description: item.description,
          isActive: true,
          isFeatured: item.isFeatured,
          tags: item.tags,
          specifications: item.specifications,
          images: {
            create: item.images.map((url, index) => ({
              url,
              altText: item.name,
              sortOrder: index,
              isPrimary: index === 0,
            })),
          },
        },
      });

      await tx.inventory.create({
        data: {
          productId: product.id,
          warehouseId,
          quantity: item.stock,
          lowStockThreshold: item.lowStockThreshold,
        },
      });

      for (const variant of item.variants ?? []) {
        const createdVariant = await tx.productVariant.create({
          data: {
            productId: product.id,
            name: variant.name,
            sku: variant.sku,
            price: variant.price ?? item.price,
            compareAtPrice: item.compareAtPrice ?? null,
            attributes: variant.attributes,
            isActive: true,
          },
        });
        await tx.inventory.create({
          data: {
            productId: product.id,
            variantId: createdVariant.id,
            warehouseId,
            quantity: variant.quantity,
            lowStockThreshold: item.lowStockThreshold,
          },
        });
      }
    });
    createdProducts += 1;
  }

  return {
    categories: categories.length,
    brands: brands.length,
    products: products.length,
    createdProducts,
  };
}


async function seedSeller() {
  const username = (process.env.SELLER_USERNAME || 'seller').trim().toLowerCase();
  const email = (process.env.SELLER_EMAIL || 'seller@example.com').trim().toLowerCase();
  const name = (process.env.SELLER_NAME || 'Demo Shop Owner').trim();
  const password = process.env.SELLER_PASSWORD || 'SellerPassword123!';
  if (password.length < 8) throw new Error('SELLER_PASSWORD must be at least 8 characters.');

  let seller = await prisma.user.findUnique({ where: { username } });
  if (!seller) seller = await prisma.user.findUnique({ where: { email } });

  if (!seller) {
    const passwordHash = await bcrypt.hash(password, 12);
    seller = await prisma.user.create({
      data: { username, email, name, passwordHash, role: Role.SELLER, isActive: true },
    });
    console.log(`  ✓ Shop owner account created (username: ${username}, email: ${email})`);
  } else {
    const data: { role?: Role; isActive?: boolean; passwordHash?: string } = {};
    if (seller.role !== Role.SELLER) data.role = Role.SELLER;
    if (!seller.isActive) data.isActive = true;
    if (process.env.SELLER_PASSWORD && !(await bcrypt.compare(password, seller.passwordHash))) {
      data.passwordHash = await bcrypt.hash(password, 12);
    }
    if (Object.keys(data).length > 0) seller = await prisma.user.update({ where: { id: seller.id }, data });
    console.log(`  ✓ Shop owner account exists (username: ${username})`);
  }

  let shop = await prisma.shop.findUnique({ where: { ownerId: seller.id } });
  if (!shop) {
    const baseSlug = 'zapcart-partner-store';
    let slug = baseSlug;
    let n = 2;
    while (await prisma.shop.findUnique({ where: { slug } })) slug = `${baseSlug}-${n++}`;
    shop = await prisma.shop.create({
      data: {
        ownerId: seller.id,
        name: process.env.SHOP_NAME || 'Zapcart Partner Store',
        slug,
        description: 'Official partner shop — quality-tested electronics accessories with fast dispatch and full warranty support.',
        location: 'United States',
        status: ShopStatus.ACTIVE,
        isFeatured: true,
      },
    });
    console.log(`  ✓ Partner shop created (${shop.name})`);
  }
  return { seller, shop };
}

async function seedCoupons() {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 365 * 86_400_000);
  const coupons = [
    {
      code: 'WELCOME10',
      description: '10% off your first order over $50 (max $25 discount)',
      discountType: DiscountType.PERCENTAGE,
      discountValue: 10,
      minOrderAmount: 50,
      maxDiscountAmount: 25,
      usageLimit: 500,
      perUserLimit: 1,
      expiresAt,
    },
    {
      code: 'SAVE20',
      description: '$20 off orders over $150',
      discountType: DiscountType.FIXED,
      discountValue: 20,
      minOrderAmount: 150,
      maxDiscountAmount: null,
      usageLimit: 100,
      perUserLimit: 1,
      expiresAt,
    },
  ];
  let created = 0;
  for (const coupon of coupons) {
    const existing = await prisma.coupon.findUnique({ where: { code: coupon.code } });
    if (existing) continue;
    await prisma.coupon.create({ data: { ...coupon, isActive: true } });
    created += 1;
  }
  return { total: coupons.length, created };
}

const heroSlides = [
  {
    id: '00000000-0000-4000-8000-000000000001',
    eyebrow: 'New season drop',
    headline: 'AESTHETIC UNBOUND',
    subtitle: 'Perfect blend of cutting-edge technology and craftsmanship.',
    productName: 'AirPods Max 2',
    productTagline: 'Sky Blue · Active Noise Cancellation',
    ctaLabel: 'Shop Now',
    ctaHref: '/products/apple-airpods-max-2',
    theme: 'sky',
    imageUrl: '/hero/headphones-blue.png',
    imageAlt: 'Apple AirPods Max 2 in Sky Blue',
    badgeImageUrl: '/hero/headphones-grey.png',
    badgeLabel: "Editor's pick",
    productSlug: 'apple-airpods-max-2',
    sortOrder: 1,
  },
  {
    id: '00000000-0000-4000-8000-000000000002',
    eyebrow: 'Sound on the go',
    headline: 'SOUND IN MOTION',
    subtitle: 'Big, room-filling sound in a speaker that goes wherever you do.',
    productName: 'JBL Go 5 Ultra',
    productTagline: 'Blue · Bold portable sound',
    ctaLabel: 'Shop Now',
    ctaHref: '/products/jbl-go-5-ultra-portable-speaker',
    theme: 'sky',
    imageUrl: '/hero/speaker-blue.png',
    imageAlt: 'JBL Go 5 Ultra portable speaker in blue',
    badgeImageUrl: '/hero/speaker-black.png',
    badgeLabel: 'Party starter',
    productSlug: 'jbl-go-5-ultra-portable-speaker',
    sortOrder: 2,
  },
  {
    id: '00000000-0000-4000-8000-000000000003',
    eyebrow: 'Wearables',
    headline: 'TIME REDEFINED',
    subtitle: 'Your health, workouts and notifications — beautifully in sync on your wrist.',
    productName: 'Galaxy Watch 8',
    productTagline: 'Graphite · Health & fitness tracking',
    ctaLabel: 'Shop Now',
    ctaHref: '/products/samsung-galaxy-watch-8',
    theme: 'sky',
    imageUrl: '/hero/watch-graphite.png',
    imageAlt: 'Samsung Galaxy Watch 8 in graphite',
    badgeImageUrl: '/hero/watch-ultra.png',
    badgeLabel: 'Wearable tech',
    productSlug: 'samsung-galaxy-watch-8',
    sortOrder: 3,
  },
  {
    id: '00000000-0000-4000-8000-000000000004',
    eyebrow: 'Travel essential',
    headline: 'POWER UNPLUGGED',
    subtitle: 'A slim MagSafe battery that keeps your phone charged without the cable clutter.',
    productName: 'Aspor A313 MagSafe Power Bank',
    productTagline: '10,000mAh · Snap-and-go charging',
    ctaLabel: 'Shop Now',
    ctaHref: '/products/aspor-a313-magsafe-power-bank',
    theme: 'sky',
    imageUrl: '/hero/powerbank.png',
    imageAlt: 'Aspor A313 MagSafe power bank',
    badgeImageUrl: '/hero/charger.png',
    badgeLabel: 'Travel essential',
    productSlug: 'aspor-a313-magsafe-power-bank',
    sortOrder: 4,
  },
];

async function seedHeroSlides() {
  let created = 0;
  for (const slide of heroSlides) {
    const { productSlug, ...data } = slide;
    const existing = await prisma.heroSlide.findUnique({ where: { id: slide.id } });
    if (existing) continue;
    const product = await prisma.product.findUnique({ where: { slug: productSlug }, select: { id: true } });
    await prisma.heroSlide.create({ data: { ...data, productId: product?.id ?? null } });
    created += 1;
  }
  return { total: heroSlides.length, created };
}

async function seedDeliveryFeeRules() {
  const existing = await prisma.deliveryFeeRule.count();
  if (existing > 0) return { created: 0 };
  const rules = [
    { label: '0 – 5 km', minKm: 0, maxKm: 5, fee: 2.99, sortOrder: 1 },
    { label: '5 – 10 km', minKm: 5.01, maxKm: 10, fee: 4.99, sortOrder: 2 },
    { label: '10 – 20 km', minKm: 10.01, maxKm: 20, fee: 7.99, sortOrder: 3 },
    { label: '20 – 50 km', minKm: 20.01, maxKm: 50, fee: 12.99, sortOrder: 4 },
  ];
  await prisma.deliveryFeeRule.createMany({ data: rules });
  return { created: rules.length };
}

async function main() {
  console.log('Seeding Zapcart database...');
  const admin = await seedAdmin();
  const catalog = await seedCatalog();
  const seller = await seedSeller();
  const coupons = await seedCoupons();
  const hero = await seedHeroSlides();
  const fees = await seedDeliveryFeeRules();
  console.log(
    `  ✓ Catalog ready: ${catalog.categories} categories, ${catalog.brands} brands, ${catalog.products} products (${catalog.createdProducts} newly created)`,
  );
  console.log(`  ✓ Coupons ready: ${coupons.total} (${coupons.created} newly created)`);
  console.log(`  ✓ Hero slides ready: ${hero.total} (${hero.created} newly created)`);
  console.log(`  ✓ Delivery fee rules ready: ${fees.created} newly created`);
  console.log(`Seed complete. Admin ID: ${admin.id} · Shop owner ID: ${seller.seller.id} · Shop: ${seller.shop.name}`);
}

main()
  .catch((error) => {
    console.error('Seed failed:', error);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
