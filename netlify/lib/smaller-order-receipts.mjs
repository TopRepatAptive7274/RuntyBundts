import { database, rpc } from './payment-core.mjs';

const RECEIPT_RECIPIENT = 'runtybundts@gmail.com';
const RECEIPTS = 'smaller_order_receipts';
const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const money = cents => dollars.format(cents / 100);

export async function queueSmallerOrderReceipt(orderId, { base, tax, gross, mode }) {
  const [order] = await database(`orders?id=eq.${orderId}&category=eq.smaller&select=order_number,customer_name,customer_email,customer_phone,event_date,event_location,package_name,cake_size,quantity,flavors,notes`);
  if (!order) throw new Error('Paid smaller-event order unavailable for receipt.');

  const flavors = new Map();
  for (const { flavor, quantity } of order.flavors) {
    flavors.set(flavor, (flavors.get(flavor) || 0) + quantity);
  }
  const size = Number(order.cake_size) === 2 ? 'minis (2 inch)' : 'regulars (4 inch)';
  const body = [
    ...(mode === 'test' ? ['TEST MODE — no live payment was received.', ''] : []),
    `Customer: ${order.customer_name}`,
    `Email: ${order.customer_email}`,
    `Phone: ${order.customer_phone || 'Not provided'}`,
    `Event date: ${order.event_date}`,
    `Event location: ${order.event_location}`,
    `Package: ${order.package_name} · ${order.quantity} ${size}`,
    '',
    'Flavors:',
    ...Array.from(flavors, ([flavor, quantity]) => `${quantity} × ${flavor}`),
    '',
    `Cake subtotal: ${money(base)}`,
    `Sales tax: ${money(tax)}`,
    `Total paid: ${money(gross)}`,
    `Notes: ${order.notes || 'No additional notes.'}`
  ].join('\n');

  await database(`${RECEIPTS}?on_conflict=order_id`, {
    method: 'POST',
    headers: { Prefer: 'resolution=ignore-duplicates,return=representation' },
    body: JSON.stringify({
      order_id: orderId, mode, body, reply_to: order.customer_email,
      subject: `${mode === 'test' ? '[TEST] ' : ''}Paid smaller-event order #${order.order_number} — Runty Bundts`
    })
  });
}

export async function sendSmallerOrderReceipts(mode, orderId = null) {
  const key = process.env.RESEND_API_KEY;
  const from = process.env.ORDER_FROM_EMAIL;
  const outcome = { sent: 0, failed: 0 };
  if (!key || !from) {
    console.error('Smaller-event receipt email is not configured.');
    return outcome;
  }
  const receipts = await rpc('claim_smaller_order_receipts', { p_mode: mode, p_order_id: orderId });
  for (const receipt of receipts) {
    try {
      const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${key}`, 'Content-Type': 'application/json',
          'Idempotency-Key': `smaller-order-receipt/${receipt.order_id}`
        },
        body: JSON.stringify({
          from, to: [RECEIPT_RECIPIENT], reply_to: receipt.reply_to,
          subject: receipt.subject, text: receipt.body
        }),
        signal: AbortSignal.timeout(8000)
      });
      if (!response.ok) throw new Error('Receipt provider rejected the request.');
      const { id } = await response.json();
      if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) {
        throw new Error('Receipt acceptance could not be confirmed.');
      }
      const updated = await database(`${RECEIPTS}?order_id=eq.${receipt.order_id}&claim_token=eq.${receipt.claim_token}&sent_at=is.null&select=order_id`, {
        method: 'PATCH',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify({ email_id: id, sent_at: new Date().toISOString(), body: '', reply_to: '' })
      });
      if (updated.length === 0) throw new Error('Receipt claim was lost.');
      outcome.sent++;
    } catch {
      // Keep the claim until its lease expires; the same Resend key is reused.
      outcome.failed++;
      console.error('Smaller-event receipt acceptance could not be confirmed.');
    }
  }
  return outcome;
}
