/**
 * @file lib/constants.ts
 * @description Enterprise constants and configuration for OX Shoes Pakistan.
 * Strict TypeScript: ZERO `any`.
 */

export const APP_NAME = 'Bajaur OX Shoes';
export const APP_DESCRIPTION = 'Handcrafted Leather Footwear, Peshawari Chappal, Oxford Shoes, Formal Footwear & Sneakers in Pakistan | Bajaur OX Shoes';
export const CURRENCY_CODE = 'PKR';
export const GST_RATE = 0.17; // 17% Pakistani General Sales Tax
export const FREE_SHIPPING_THRESHOLD = 5000; // Free shipping over PKR 5,000
export const COD_MAX_LIMIT_WITHOUT_OTP = 10000; // Require OTP verification for COD > PKR 10,000
// Hard ceiling (in PKR) on any single admin wallet credit or debit adjustment (applies to both ADMIN and SUPER_ADMIN).
export const ADMIN_WALLET_ADJUSTMENT_MAX_PKR = 100_000;
// Threshold (in PKR) above which a single wallet adjustment requires SUPER_ADMIN clearance (ADMIN adjustments above this value are rejected).
// Currently equals ADMIN_WALLET_ADJUSTMENT_MAX_PKR; lower this value (e.g. 10_000) to cap ADMIN below SUPER_ADMIN.
export const ADMIN_WALLET_SUPER_ADMIN_ONLY_ABOVE_PKR = ADMIN_WALLET_ADJUSTMENT_MAX_PKR;

export const STORE_ADDRESS = {
  name: 'Bajaur OX Shoes',
  description: 'Bajaur OX Shoes Shop is located in District Bajaur, Inayat Killi Bazar, Bypass Road, near Inam Plaza.',
  street: 'Inayat Killi Bazar, Bypass Road, near Inam Plaza',
  area: 'Inayat Killi Bazar',
  road: 'Bypass Road',
  landmark: 'Near Inam Plaza',
  locality: 'Inayat Killi',
  district: 'Bajaur',
  country: 'Pakistan',
  plusCode: 'QF33+Q6F, Inayat Killi',
  latitude: 34.7544498,
  longitude: 71.4530333,
  whatsapp: '+92 300 0914546',
  whatsappRaw: '+923000914546',
  whatsappUrl: 'https://wa.me/923000914546',
  googleMapsUrl: 'https://www.google.com/maps/search/?api=1&query=34.7544498%2C71.4530333',
} as const;

export const NAV_LINKS = [
  { label: 'Men', labelUr: 'مردانہ', href: '/shop?category=Men' },
  { label: 'Women', labelUr: 'زنانہ', href: '/shop?category=Women' },
  { label: 'Kids', labelUr: 'بچوں کے', href: '/shop?category=Kids' },
  { label: 'Stores', labelUr: 'اسٹورز', href: '/stores' },
  { label: 'Track', labelUr: 'ٹریکنگ', href: '/track' },
  { label: 'About Us', labelUr: 'ہمارے بارے میں', href: '/about' },
  { label: 'Sale', labelUr: 'سیل', href: '/shop?onSale=true', highlight: true },
  { label: 'Ox Shoes', labelUr: 'آکس شوز', href: '/ox-shoes' },
];

export const PAKISTAN_MAJOR_CITIES = [
  'Lahore',
  'Karachi',
  'Islamabad',
  'Rawalpindi',
  'Peshawar',
  'Quetta',
  'Multan',
  'Faisalabad',
  'Sialkot',
  'Gujranwala',
  'Hyderabad',
  'Bahawalpur',
  'Sargodha',
  'Abbottabad',
  'Sukkur',
  'Mardan',
  'Kasur',
  'Sheikhupura',
  'Gujrat',
  'Sahiwal',
];

export const MALAKAND_DIVISION_DISTRICTS = [
  'Bajaur',
  'Buner',
  'Lower Chitral',
  'Upper Chitral',
  'Lower Dir',
  'Upper Dir',
  'Malakand',
  'Shangla',
  'Swat',
  'Bar Swat',
] as const;

export const DELIVERY_PARTNER_CITIES: string[] = Array.from(
  new Set<string>([...PAKISTAN_MAJOR_CITIES, ...MALAKAND_DIVISION_DISTRICTS])
);

export const PAYMENT_METHOD_DETAILS = {
  COD: {
    label: 'Cash on Delivery (COD)',
    labelUr: 'کیش آن ڈیلیوری',
    desc: 'Pay in cash when courier delivers to your doorstep anywhere in Pakistan. Open-box inspection allowed.',
    badge: '100% Cash on Delivery',
  },
} as const;

export const cityOptions = [
  // KPK - Top Priority (Updated with Malakand)
  { label: "Peshawar", value: "Peshawar" },
  { label: "Mardan", value: "Mardan" },
  { label: "Swat (Mingora)", value: "Mingora" },
  { label: "Abbottabad", value: "Abbottabad" },
  { label: "Mansehra", value: "Mansehra" },
  { label: "Nowshera", value: "Nowshera" },
  { label: "Charsadda", value: "Charsadda" },
  { label: "Bajaur (Khar)", value: "Bajaur" },
  { label: "Malakand (Batkhela)", value: "Malakand" },
  { label: "Bannu", value: "Bannu" },
  { label: "Kohat", value: "Kohat" },
  { label: "Dera Ismail Khan", value: "D.I. Khan" },
  // Other Pakistan
  { label: "Lahore", value: "Lahore" },
  { label: "Karachi", value: "Karachi" },
  { label: "Islamabad / Rawalpindi", value: "Islamabad" },
  { label: "Faisalabad", value: "Faisalabad" },
  { label: "Multan", value: "Multan" },
  { label: "Other (Manual Entry)", value: "Other" },
];
