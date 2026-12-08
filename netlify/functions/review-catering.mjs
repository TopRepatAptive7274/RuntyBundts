import { hashApprovalToken, parseQuoteCents } from '../lib/order-approval.mjs';
import { cakeSubtotalCents, PACKAGES } from '../lib/order-catalog.mjs';
import { notifyPaymentReady } from '../lib/payment-notifications.mjs';

function reply(status, body) {
  return Response.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }
  });
}

export default async function handler(request) {
  if (request.method !== 'POST') {
    return reply(405, { error: 'Only POST requests are accepted.' });
  }
  if (request.headers.get('origin') !== new URL(request.url).origin) {
    return reply(403, { error: 'Open the private approval link from the email.' });
  }
  if (!request.headers.get('content-type')?.includes('application/json')) {
    return reply(415, { error: 'Send the request as JSON.' });
  }
  const raw = await request.text();
  if (new TextEncoder().encode(raw).length > 4096) {
    return reply(413, { error: 'The request is too large.' });
  }
  let body;
  try { body = JSON.parse(raw); } catch {
    return reply(400, { error: 'The request could not be read.' });
  }
  const { orderId, token, action, quote } = body || {};
  if (typeof orderId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(orderId) ||
      typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token) ||
      !['preview', 'approve', 'reject'].includes(action)) {
    return reply(400, { error: 'This approval link is invalid. Reopen the link from your email.' });
  }
  const cents = action === 'approve' ? parseQuoteCents(quote) : null;
  if (action === 'approve' && cents === null) {
    return reply(400, { error: 'Enter a quote between $0.01 and $999,999.99, using at most two decimal places and no commas.' });
  }
  const projectUrl = process.env.SUPABASE_URL;
  const secret = process.env.SUPABASE_SECRET_KEY;
  if (!projectUrl || !secret) {
    return reply(503, { error: 'Order review is not configured yet. Please try again later.' });
  }
  try {
    const rpc = {
      preview: 'get_catering_order_for_review',
      approve: 'approve_catering_order',
      reject: 'reject_catering_order'
    }[action];
    const response = await fetch(new URL(`/rest/v1/rpc/${rpc}`, projectUrl), {
      method: 'POST',
      headers: {
        apikey: secret, 'Content-Type': 'application/json',
        ...(!secret.startsWith('sb_secret_') ? { Authorization: `Bearer ${secret}` } : {})
      },
      body: JSON.stringify({
        p_order_id: orderId, p_token_hash: hashApprovalToken(token),
        ...(action === 'approve' ? { p_total_cents: cents } : {})
      }),
      signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) {
      // Deliberately exclude response bodies, tokens and order/customer details.
      console.error('Catering review failed', JSON.stringify({
        stage: action, reason: 'approval_database_request_failed', httpStatus: response.status
      }));
      return reply(503, { error: 'Order review is unavailable. Please try again.' });
    }
    const result = await response.json();
    if (!result) {
      return reply(410, { error: 'This link is invalid, expired, or already used. Contact the bakery to review this order.' });
    }
    if (result.outcome === 'already_reviewed') {
      return reply(409, { error: 'This order has already been reviewed. Its decision has not been changed.' });
    }
    if (action === 'preview') {
      const packageId = [...PACKAGES].find(([, pkg]) => pkg.category === 'catering' && pkg.name === result.package_name)?.[0];
      return reply(200, {
        order: {
          orderNumber: result.order_number, status: result.status,
          customerName: result.customer_name, customerEmail: result.customer_email,
          eventDate: result.event_date, eventLocation: result.event_location,
          packageName: result.package_name, cakeSize: result.cake_size,
          quantity: result.quantity, flavors: result.flavors, notes: result.notes,
          expiresAt: result.approval_expires_at,
          suggestedQuoteCents: cakeSubtotalCents('catering', result.cake_size, packageId, result.quantity, result.flavors || [])
        }
      });
    }
    if (action === 'reject') {
      return reply(200, {
        orderNumber: result.order_number, status: result.status,
        alreadyRejected: result.already_rejected === true
      });
    }
    const paymentNotice = await notifyPaymentReady(orderId, { queue: true });
    return reply(200, {
      orderNumber: result.order_number, status: result.status,
      approvedTotalCents: result.approved_total_cents,
      alreadyApproved: result.already_approved === true,
      paymentNoticeStatus: paymentNotice.status
    });
  } catch (error) {
    console.error('Catering review failed', JSON.stringify({
      stage: action, reason: error.name === 'TimeoutError' ? 'approval_request_timeout' : 'approval_request_failed'
    }));
    return reply(503, {
      error: action === 'reject'
        ? 'Confirmation is unavailable. Your rejection may have succeeded; retry rejection to check.'
        : 'Confirmation is unavailable. Your request may have succeeded; retry with the same quote to check.'
    });
  }
}

