import { cakeSubtotalCents, orderRow, validateOrder } from '../lib/order-catalog.mjs';
import { PaymentError, UUID, errorReply, json, readPost, rpc } from '../lib/payment-core.mjs';
import { startPayment } from '../lib/stripe-payments.mjs';

export default async function handler(request) {
  try {
    const body = await readPost(request);
    if (!body || !UUID.test(body.submissionId || '') || !validateOrder(body.order, 'smaller')) {
      throw new PaymentError('Please check your smaller-event order, contact information, flavors and event date.', 400);
    }
    const { size, packageId, quantity, groups } = body.order;
    const total = cakeSubtotalCents('smaller', size, packageId, quantity, groups);
    const saved = await rpc('save_smaller_payment_order', {
      p_order: orderRow(body.order, 'smaller', body.submissionId), p_total_cents: total
    });
    if (!saved) throw new PaymentError('This order changed after an earlier checkout. Review the cart before trying again.', 409);
    return json(200, await startPayment(saved, 'smaller_full'));
  } catch (error) { return errorReply(error); }
}

