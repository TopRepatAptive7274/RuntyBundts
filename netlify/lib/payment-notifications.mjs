import { ensurePaymentLink, rpc, stripeMode } from './payment-core.mjs';

export async function notifyPaymentReady(orderId, { queue = false } = {}) {
  if (queue) {
    try { await rpc('queue_payment_notice', { p_order_id: orderId }); } catch {
      return { status: 'failed' };
    }
  }
  const key = process.env.RESEND_API_KEY, from = process.env.ORDER_FROM_EMAIL, toConfigured = Boolean(process.env.ORDER_PAYMENT_SECRET);
  if (!key || !from || !toConfigured) return { status: 'pending' };
  let claimed;
  try {
    const { url, order } = await ensurePaymentLink(orderId);
    claimed = await rpc('claim_payment_notice', { p_order_id: orderId });
    if (claimed?.sent) return { status: 'sent' };
    if (claimed?.manual_review) return { status: 'failed' };
    if (!claimed?.payment_notice_attempt_id) return { status: 'pending' };
    const money = cents => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(cents / 100);
    const text = [
      ...(stripeMode() === 'test' ? ['TEST MODE — this is not a request for a real payment.', ''] : []),
      'Your Runty Bundts catering order is approved.', '',
      `Approved cake subtotal: ${money(order.approved_total_cents)}`,
      'Processing costs are included in the cake prices; no separate Stripe fee is added.', '',
      'View payment options:', url, '',
      'This private link lets you view and pay for this order; do not forward it.',
      'No payment is taken until you complete payment on Stripe.'
    ].join('\n');
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST', headers: {
        Authorization: `Bearer ${key}`, 'Content-Type': 'application/json',
        'Idempotency-Key': `catering-payment-ready/${order.id}`
      },
      body: JSON.stringify({ from, to: [order.customer_email], subject: `${stripeMode() === 'test' ? '[TEST] ' : ''}Payment options for Runty Bundts order #${order.order_number}`, text }),
      signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) {
      console.error('Customer payment email failed', JSON.stringify({ httpStatus: response.status }));
      throw new Error('Provider request failed.');
    }
    const result = await response.json();
    if (typeof result.id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(result.id)) throw new Error('Acceptance unconfirmed.');
    const updated = await rpc('finish_payment_notice', {
      p_order_id: orderId, p_attempt: claimed.payment_notice_attempt_id, p_email_id: result.id
    });
    return { status: updated ? 'sent' : 'pending' };
  } catch {
    console.error('Customer payment email failed', JSON.stringify({ reason: 'notification_unconfirmed' }));
    if (claimed?.payment_notice_attempt_id) {
      try { await rpc('finish_payment_notice', { p_order_id: orderId, p_attempt: claimed.payment_notice_attempt_id, p_email_id: null }); } catch { /* Retain saved order. */ }
    }
    return { status: 'failed' };
  }
}
