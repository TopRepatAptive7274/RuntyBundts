import { json, rpc, stripeClient, stripeMode, UUID } from '../lib/payment-core.mjs';
import { queueSmallerOrderReceipt, sendSmallerOrderReceipts } from '../lib/smaller-order-receipts.mjs';

export async function processStripeEvent(event, stripe) {
  const isSession = ['checkout.session.completed', 'checkout.session.async_payment_succeeded', 'checkout.session.expired'].includes(event.type);
  const isInvoice = ['invoice.paid', 'invoice.voided'].includes(event.type);
  if (!isSession && !isInvoice) return 'ignored';
  const object = isSession
    ? await stripe.checkout.sessions.retrieve(event.data.object.id)
    : await stripe.invoices.retrieve(event.data.object.id);
  const requestId = object.metadata?.payment_request_id;
  if (!UUID.test(requestId || '')) return 'unrelated';
  const record = await rpc('payment_request_details', { p_id: requestId });
  if (!record || record.order_id !== object.metadata?.order_id) throw new Error('Payment reference mismatch.');
  if (event.livemode !== (stripeMode() === 'live') || object.livemode !== event.livemode || record.mode !== stripeMode()) throw new Error('Stripe environment mismatch.');
  if (event.type === 'checkout.session.expired' || event.type === 'invoice.voided') {
    if ((isSession && object.status !== 'expired') || (!isSession && object.status !== 'void')) return 'ignored';
    await rpc('close_stripe_payment_request', { p_request: requestId, p_object_id: object.id, p_state: isSession ? 'expired' : 'void' });
    return 'closed';
  }
  if ((isSession && object.payment_status !== 'paid') || (!isSession && object.status !== 'paid')) return 'pending';
  const base = isSession ? object.amount_subtotal : object.subtotal_excluding_tax ?? object.subtotal;
  const gross = isSession ? object.amount_total : object.amount_paid;
  const tax = isSession ? object.total_details?.amount_tax ?? 0 : gross - base;
  if (object.currency !== 'usd' || base !== record.amount_cents ||
      !Number.isSafeInteger(gross) || !Number.isSafeInteger(tax) || tax < 0 || gross !== base + tax ||
      (!isSession && object.amount_paid !== object.total)) throw new Error('Payment amount mismatch.');
  const result = await rpc('record_stripe_payment', {
    p_event_id: event.id, p_event_type: event.type, p_request: requestId,
    p_object_id: object.id, p_object_kind: isSession ? 'session' : 'invoice',
    p_base: base, p_tax: tax, p_gross: gross, p_currency: object.currency, p_mode: stripeMode()
  });
  if (isSession && object.metadata?.kind === 'smaller_full') {
    const paid = await rpc('payment_request_details', { p_id: requestId });
    if (paid?.state === 'paid' && paid.stripe_session_id === object.id) {
      const mode = stripeMode();
      await queueSmallerOrderReceipt(record.order_id, { base, tax, gross, mode });
      try {
        await sendSmallerOrderReceipts(mode, record.order_id);
      } catch {
        console.error('Smaller-event receipt is queued for retry.');
      }
    }
  }
  return result;
}

export default async function handler(request) {
  if (request.method !== 'POST') return json(405, { error: 'Only POST requests are accepted.' });
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) return json(503, { error: 'Stripe webhook is not configured.' });
  let stripe, event;
  try { stripe = stripeClient(); } catch { return json(503, { error: 'Stripe payments are not configured.' }); }
  try {
    const raw = await request.text();
    event = stripe.webhooks.constructEvent(raw, request.headers.get('stripe-signature'), secret);
  } catch { return json(400, { error: 'Invalid Stripe webhook signature.' }); }
  try {
    return json(200, { received: true, result: await processStripeEvent(event, stripe) });
  } catch {
    console.error('Stripe webhook processing failed', JSON.stringify({ eventType: event.type }));
    return json(500, { error: 'Payment confirmation could not be saved. Stripe should retry.' });
  }
}
