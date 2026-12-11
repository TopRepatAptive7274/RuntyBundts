import { database, rpc, stripeClient, stripeMode } from '../lib/payment-core.mjs';
import { notifyPaymentReady } from '../lib/payment-notifications.mjs';
import { startPayment } from '../lib/stripe-payments.mjs';
import { sendSmallerOrderReceipts } from '../lib/smaller-order-receipts.mjs';

// Netlify scheduled functions have no public URL. Runs only in production.
export const config = { schedule: '0 * * * *' };

export default async function handler() {
  const result = { notices: 0, balances: 0, receipts: 0, failed: 0 };
  try {
    const receipts = await sendSmallerOrderReceipts(stripeMode());
    result.receipts = receipts.sent;
    result.failed += receipts.failed;
  } catch {
    result.failed++;
    console.error('Smaller-event receipt retry failed.');
  }
  try {
    const jobs = await rpc('payment_job_orders', { p_mode: stripeMode() });
    if (jobs.overdueBalances) console.error('Overdue catering balances need manual review', JSON.stringify({ count: jobs.overdueBalances }));
    // Bound each hourly run; failed work remains pending for the next invocation.
    for (const item of (jobs.notices || []).slice(0, 2)) {
      if ((await notifyPaymentReady(item.id)).status === 'sent') result.notices++;
    }
    if ((jobs.balances || []).length) {
      const stripe = stripeClient();
      for (const item of jobs.balances.slice(0, 2)) {
        try {
          const rows = await database(`orders?id=eq.${item.id}&select=*`);
          if (rows[0]) {
            await startPayment(rows[0], 'catering_balance', item.billing_address, stripe);
            result.balances++;
          }
        } catch { result.failed++; }
      }
    }
  } catch {
    result.failed++;
    console.error('Payment maintenance failed', JSON.stringify({ reason: 'job_unavailable' }));
  }
  return Response.json(result);
}
