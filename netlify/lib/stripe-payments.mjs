import { PaymentError, cakeTaxCode, rpc, siteUrl, stripeClient, stripeMode } from './payment-core.mjs';
import { cakeUnitPriceCents, HOLIDAY_FLAVORS, HOLIDAY_PRICES_CENTS } from './order-catalog.mjs';

const PREVIOUS_HOLIDAY_PRICES_CENTS = { '2': 200, '4': 560 };

const REQUEST_ERRORS = {
  order_unavailable: 'This order is not available for payment.',
  quote_unavailable: 'The approved quote is not available for payment.',
  quote_changed: 'This quote has changed. Contact the bakery before paying.',
  manual_review: 'The bakery needs to check an earlier payment attempt. Please contact us before paying again.',
  payment_choice_locked: 'A payment page already exists for this order. Continue that payment option or contact the bakery to change it.',
  invalid_payment_choice: 'This payment option is not available.',
  billing_address_required: 'Enter your billing address.',
  payment_deadline_passed: 'This order’s payment deadline has passed. Contact the bakery to arrange payment.',
  payment_below_minimum: 'This payment is below Stripe’s minimum. Please contact the bakery.',
  payment_mode_mismatch: 'This order belongs to a different Stripe test/live environment. Contact the bakery before paying.'
};
export function billingAddress(value) {
  if (!value || typeof value !== 'object') return null;
  const limits = { line1: 200, city: 100, postal_code: 20, country: 2 };
  const result = {};
  for (const [field, limit] of Object.entries(limits)) {
    if (typeof value[field] !== 'string' || !value[field].trim() || value[field].length > limit) return null;
    result[field] = value[field].trim();
  }
  result.country = result.country.toUpperCase();
  if (!/^[A-Z]{2}$/.test(result.country)) return null;
  if (value.state !== undefined) {
    if (typeof value.state !== 'string' || value.state.length > 100) return null;
    result.state = value.state.trim();
  }
  if (['US', 'CA'].includes(result.country) && !result.state) return null;
  return result;
}

function checkoutLineItems(order, amountCents, taxCode) {
  const holidayGroups = order.flavors.filter(group => HOLIDAY_FLAVORS.has(group.flavor));
  const holidayQuantity = holidayGroups.reduce((total, group) => total + group.quantity, 0);
  const regularQuantity = order.quantity - holidayQuantity;
  const previousHolidayUnit = PREVIOUS_HOLIDAY_PRICES_CENTS[order.cake_size];
  const packageUnit = cakeUnitPriceCents('smaller', order.cake_size, order.package_id);
  // Match the saved subtotal when retrying a checkout created before the rate change.
  const previousTotal = regularQuantity * packageUnit + holidayQuantity * previousHolidayUnit;
  const holidayUnit = amountCents === previousTotal ? previousHolidayUnit : HOLIDAY_PRICES_CENTS[order.cake_size];
  const regularAmount = amountCents - holidayQuantity * holidayUnit;
  const regularUnit = regularQuantity ? regularAmount / regularQuantity : 0;
  if (regularQuantity < 0 || !Number.isSafeInteger(regularUnit) ||
      (regularQuantity ? regularUnit <= 0 : regularAmount !== 0)) {
    throw new PaymentError('The saved checkout price could not be confirmed. Contact the bakery before paying.');
  }

  const size = Number(order.cake_size) === 2 ? 'Minis (2 inch)' : 'Regulars (4 inch)';
  const lines = [];
  const addLine = (quantity, unit, groups, label) => {
    lines.push({
      quantity,
      price_data: {
        currency: 'usd', unit_amount: unit, tax_behavior: 'exclusive',
        product_data: {
          name: `Runty Bundts — ${size}${label}`,
          description: groups.map(group => `${group.quantity} × ${group.flavor}`).join('; ').slice(0, 500),
          tax_code: taxCode
        }
      }
    });
  };
  // Derive the non-holiday rate from the saved total so older orders keep their price.
  if (regularQuantity) addLine(regularQuantity, regularUnit, order.flavors.filter(group => !HOLIDAY_FLAVORS.has(group.flavor)), '');
  if (holidayQuantity) addLine(holidayQuantity, holidayUnit, holidayGroups, ' · Holiday Specials');
  return lines;
}

export async function startPayment(order, kind, address = null, stripe = stripeClient()) {
  const taxCode = cakeTaxCode();
  const site = siteUrl();
  const request = await rpc('begin_payment_request', {
    p_order_id: order.id, p_kind: kind, p_address: address, p_mode: stripeMode()
  });
  if (request?.error) throw new PaymentError(REQUEST_ERRORS[request.error] || 'This order needs the bakery’s attention.', 409);
  if (request?.paid) return { paid: true, orderNumber: request.orderNumber };
  if (!request?.id) throw new PaymentError('Payment preparation could not be confirmed. Please retry.');
  if (!request.can_create) {
    if (request.payment_url) return { url: request.payment_url };
    throw new PaymentError('Your payment page is being prepared. Please retry in a moment.', 409);
  }
  const key = `runty-payment/${request.id}`;
  const metadata = { order_id: order.id, payment_request_id: request.id, kind };
  let stage = kind === 'smaller_full' ? 'create_checkout' : 'create_customer';
  try {
    let customerId, sessionId = null, invoiceId = null, url;
    if (kind === 'smaller_full') {
      const success = new URL('/payment-result.html', site);
      success.searchParams.set('session_id', '{CHECKOUT_SESSION_ID}');
      const session = await stripe.checkout.sessions.create({
        mode: 'payment', payment_method_types: ['card'],
        customer_email: order.customer_email,
        customer_creation: 'always', billing_address_collection: 'required',
        automatic_tax: { enabled: true },
        metadata,
        line_items: checkoutLineItems(order, request.amount_cents, taxCode),
        success_url: success.href.replace('%7BCHECKOUT_SESSION_ID%7D', '{CHECKOUT_SESSION_ID}'),
        cancel_url: new URL('/?checkout=cancelled', site).href
      }, { idempotencyKey: `${key}/checkout` });
      sessionId = session.id;
      customerId = typeof session.customer === 'string' ? session.customer : session.customer?.id || null;
      url = session.url;
    } else {
      const customer = await stripe.customers.create({
        name: order.customer_name, email: order.customer_email,
        address: request.billing_address,
        tax: { validate_location: 'immediately' }, metadata: { order_id: order.id }
      }, { idempotencyKey: `${key}/customer` });
      customerId = customer.id;
      stage = 'create_invoice';
      const invoice = await stripe.invoices.create({
        customer: customerId, collection_method: 'send_invoice',
        due_date: Math.floor(Date.parse(request.due_at) / 1000),
        automatic_tax: { enabled: true }, auto_advance: false,
        pending_invoice_items_behavior: 'exclude',
        payment_settings: { payment_method_types: ['card'] }, metadata,
        description: `Runty Bundts catering order #${order.order_number} — ${kind === 'catering_deposit' ? '50% cake-subtotal deposit' : kind === 'catering_balance' ? 'remaining cake-subtotal balance' : 'full cake subtotal'}. Sales tax is added by Stripe. Processing costs are included in cake prices.`
      }, { idempotencyKey: `${key}/invoice` });
      invoiceId = invoice.id;
      stage = 'create_invoice_item';
      await stripe.invoiceItems.create({
        customer: customerId, invoice: invoiceId, currency: 'usd',
        amount: request.amount_cents, tax_behavior: 'exclusive', tax_code: taxCode,
        description: `Order #${order.order_number} — ${kind === 'catering_deposit' ? '50% deposit' : kind === 'catering_balance' ? 'remaining balance' : 'full payment'}`
      }, { idempotencyKey: `${key}/item` });
      stage = 'finalize_invoice';
      await stripe.invoices.finalizeInvoice(invoiceId, { auto_advance: false }, { idempotencyKey: `${key}/finalize` });
      stage = 'send_invoice';
      await stripe.invoices.sendInvoice(invoiceId, {}, { idempotencyKey: `${key}/send` });
      const current = await stripe.invoices.retrieve(invoiceId);
      url = current.hosted_invoice_url;
    }
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || !['checkout.stripe.com', 'invoice.stripe.com'].includes(parsed.hostname)) {
      throw new Error('Unexpected payment URL.');
    }
    const saved = await rpc('finish_payment_request', {
      p_id: request.id, p_attempt: request.attempt_id, p_customer: customerId,
      p_session: sessionId, p_invoice: invoiceId, p_url: parsed.href
    });
    if (!saved) throw new Error('Payment page could not be recorded.');
    return saved.state === 'paid'
      ? { paid: true, orderNumber: order.order_number }
      : { url: parsed.href };
  } catch (error) {
    try {
      // No invoice can exist if customer creation did not return. Permit a
      // corrected billing address; an orphan customer cannot charge anyone.
      await rpc(stage === 'create_customer' ? 'abort_unbilled_payment_request' : 'release_payment_request', {
        p_id: request.id, p_attempt: request.attempt_id
      });
    } catch { /* Keep the original request locked for safe recovery. */ }
    const code = typeof error.code === 'string' && /^[a-z_]{1,64}$/.test(error.code) ? error.code : null;
    console.error('Stripe payment creation failed', JSON.stringify({ kind, code, stage }));
    throw error instanceof PaymentError ? error : new PaymentError(stage === 'create_customer'
      ? 'Stripe could not validate the billing address. Check it and retry this order; if it persists, contact the bakery.'
      : 'Stripe could not prepare this payment. Retry without changing the order; if it persists, contact the bakery.');
  }
}
