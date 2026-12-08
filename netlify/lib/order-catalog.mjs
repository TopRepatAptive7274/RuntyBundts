export const CAKE_PRICES_CENTS = {
  smaller: { '2': 299, '4': 699 },
  catering: { '2': 269, '4': 699 }
};

export const PACKAGES = new Map([
  ['share-size', { name: 'The Share Size', category: 'smaller', quantities: { '2': 12, '4': 4 } }],
  ['party-pack', { name: 'The Party Pack', category: 'smaller', quantities: { '2': 24, '4': 8 } }],
  ['smaller-third', { name: 'The Colossal Combo', category: 'smaller', quantities: { '2': 48, '4': 16 }, miniFlavorCap: 3 }],
  ['custom-smaller', { name: 'Custom amount', category: 'smaller', custom: true }],
  ['big-bundtch', { name: 'Big Bundtch', category: 'catering', quantities: { '2': 100 } }],
  ['bigger-batch', { name: 'Bigger Batch', category: 'catering', quantities: { '2': 200 } }],
  ['biggest-bundtle', { name: 'Biggest Bundtle', category: 'catering', quantities: { '2': 250 } }],
  ['custom-catering', { name: 'Custom amount', category: 'catering', custom: true }]
]);

export const HOLIDAY_FLAVORS = new Set(['Chocolate Peppermint', 'Eggnog']);
export const HOLIDAY_PRICES_CENTS = { '2': 200, '4': 560 };

export const FLAVORS = new Set([
  'Brown Butter Pumpkin', 'Raspberry Cheesecake', 'Rootbeer Float',
  'Dark Chocolate Blueberry', 'Coconut Lime', 'Key Lime Pie',
  'Lemon Glazed', 'Lemon Blueberry', 'S’mores', ...HOLIDAY_FLAVORS
]);
const validText = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max;

export function validEventDate(value, now = new Date()) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const event = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(event.getTime()) || event.toISOString().slice(0, 10) !== value) return false;
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Denver', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(now);
  const part = type => parts.find(item => item.type === type).value;
  const earliest = new Date(`${part('year')}-${part('month')}-${part('day')}T00:00:00Z`);
  earliest.setUTCDate(earliest.getUTCDate() + 14);
  return event >= earliest;
}

export function validateOrder(order, category) {
  if (!order || typeof order !== 'object') return false;
  const pkg = PACKAGES.get(order.packageId);
  const size = String(order.size);
  if (!pkg || pkg.category !== category || !['2', '4'].includes(size)) return false;
  if (!Number.isInteger(order.quantity) || order.quantity < 1 || order.quantity > 100000) return false;
  if (!pkg.custom && pkg.quantities[size] !== order.quantity) return false;
  if (!validText(order.name, 100) || !validText(order.email, 180) ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(order.email.trim()) ||
      !validText(order.location, 200) || !validEventDate(order.date)) return false;
  if (order.phone !== undefined && (typeof order.phone !== 'string' || !/^[+0-9() .-]{7,40}$/.test(order.phone.trim()) || (order.phone.match(/\d/g) || []).length < 7)) return false;
  if (order.notes !== undefined && (typeof order.notes !== 'string' || order.notes.length > 2000)) return false;
  const step = category === 'smaller' ? (size === '2' ? 12 : 4) : (size === '2' ? 50 : 16);
  const cap = size === '2' && pkg.miniFlavorCap ? pkg.miniFlavorCap : Infinity;
  const count = Math.min(cap, Math.max(1, Math.floor(order.quantity / step)));
  return Array.isArray(order.groups) && order.groups.length === count &&
    order.groups.every((group, index) => group && FLAVORS.has(group.flavor) &&
      group.quantity === (index === count - 1 ? order.quantity - step * (count - 1) : step));
}

export function orderRow(order, category, submissionId) {
  return {
    submission_id: submissionId, customer_name: order.name.trim(),
    customer_email: order.email.trim(),
    ...(order.phone !== undefined ? { customer_phone: order.phone.trim() } : {}), event_date: order.date,
    event_location: order.location.trim(), package_id: order.packageId,
    package_name: PACKAGES.get(order.packageId).name, cake_size: Number(order.size),
    quantity: order.quantity, flavors: order.groups.map(({ flavor, quantity }) => ({ flavor, quantity })),
    notes: (order.notes || '').trim(), category,
    status: category === 'smaller' ? 'Approved' : 'Awaiting Approval'
  };
}

// Named packages have individual rates; custom orders keep their category rate.
export const MINI_PACKAGE_PRICES_CENTS = {
  'share-size': 299, 'party-pack': 284, 'smaller-third': 269,
  'big-bundtch': 254, 'bigger-batch': 239, 'biggest-bundtle': 224
};
export const REGULAR_PACKAGE_PRICES_CENTS = { 'share-size': 699, 'party-pack': 664, 'smaller-third': 629 };
export function cakeUnitPriceCents(category, size, packageId) {
  const rates = String(size) === '2' ? MINI_PACKAGE_PRICES_CENTS : REGULAR_PACKAGE_PRICES_CENTS;
  return rates[packageId] || CAKE_PRICES_CENTS[category][String(size)];
}

export function cakeSubtotalCents(category, size, packageId, quantity, groups) {
  const unit = cakeUnitPriceCents(category, size, packageId);
  const holidayQuantity = groups.reduce((total, group) =>
    total + (HOLIDAY_FLAVORS.has(group.flavor) ? group.quantity : 0), 0);
  return (quantity - holidayQuantity) * unit + holidayQuantity * HOLIDAY_PRICES_CENTS[size];
}
