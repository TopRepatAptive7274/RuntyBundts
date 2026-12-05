import { randomUUID } from 'node:crypto';
import { ensureApprovalLink } from './order-approval.mjs';

// Resend retains idempotency keys for 24 hours. Leave a safety margin and
// require manual review after 23 hours if acceptance is still uncertain.
const RETRY_WINDOW_MS = 23 * 60 * 60 * 1000;
const CLAIM_LEASE_MS = 2 * 60 * 1000;

function logFailure(reason, extra = {}) {
  // Do not print addresses, messages, customer data, headers or credentials.
  console.error('Catering notification failed', JSON.stringify({ reason, ...extra }));
}

function emailText(order, approvalUrl) {
  const flavors = new Map();
  for (const group of order.flavors) {
    flavors.set(group.flavor, (flavors.get(group.flavor) || 0) + group.quantity);
  }
  return [
    `Customer: ${order.customer_name}`,
    `Email: ${order.customer_email}`,
    `Phone: ${order.customer_phone || 'Not provided'}`,
    `Event date: ${order.event_date}`,
    `Location: ${order.event_location}`,
    `Package: ${order.package_name}`,
    `Cake size: ${order.cake_size === 2 ? 'Minis (2 inch)' : 'Regulars (4 inch)'}`,
    `Total cakes: ${order.quantity}`,
    '',
    'Flavors:',
    ...Array.from(flavors, ([flavor, quantity]) => `${quantity} × ${flavor}`),
    '',
    `Notes: ${order.notes || 'No additional notes.'}`,
    '',
    'Reply to this email to contact the customer.',
    '',
    'Review and approve this order:',
    approvalUrl,
    '',
    'Confirm the quote on the review page.'
  ].join('\n');
}

function escapeHtml(value) {
  return value.replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[character]);
}

function emailHtml(text, approvalUrl) {
  return `<div style="font-family:Arial,sans-serif;line-height:1.6;color:#111">
    <pre style="font:inherit;white-space:pre-wrap">${escapeHtml(text)}</pre>
    <p><a href="${escapeHtml(approvalUrl)}" style="display:inline-block;padding:16px 24px;background:#111;color:#fff;text-decoration:none;border-radius:6px">Approve order</a></p>
  </div>`;
}

export async function notifyCooper(order, database) {
  if (order.notification_status === 'sent') return { status: 'sent' };

  const key = process.env.RESEND_API_KEY;
  const from = process.env.ORDER_FROM_EMAIL;
  const to = process.env.COOPER_EMAIL;
  if (!key || !from || !to) {
    logFailure('email_configuration_missing', {
      keyConfigured: Boolean(key), senderConfigured: Boolean(from),
      recipientConfigured: Boolean(to)
    });
    return { status: 'pending' };
  }
  if (!['pending', 'sending', 'failed'].includes(order.notification_status)) {
    logFailure('notification_migration_required');
    return { status: 'failed' };
  }

  const firstAttempt = order.notification_first_attempted_at;
  const now = Date.now();
  if (firstAttempt && (!Number.isFinite(Date.parse(firstAttempt)) ||
      now - Date.parse(firstAttempt) >= RETRY_WINDOW_MS)) {
    logFailure('notification_manual_review_required');
    return { status: 'failed' };
  }

  const attemptId = randomUUID();
  let stage = 'claim_notification';
  async function patchNotification(filters, values) {
    const url = new URL('/rest/v1/orders', database.projectUrl);
    url.searchParams.set('submission_id', `eq.${order.submission_id}`);
    for (const [field, value] of Object.entries(filters)) {
      url.searchParams.set(field, value);
    }
    const response = await fetch(url, {
      method: 'PATCH',
      headers: { ...database.headers, Prefer: 'return=representation' },
      body: JSON.stringify(values), signal: AbortSignal.timeout(5000)
    });
    if (!response.ok) {
      logFailure('notification_database_update_failed', {
        stage, httpStatus: response.status
      });
      throw new Error('Notification database update failed.');
    }
    const result = await response.json();
    if (!Array.isArray(result)) throw new Error('Invalid notification response.');
    return result;
  }

  // Only the invocation holding this attempt's claim may mark its outcome.
  const claimFilter = {
    notification_status: 'eq.sending',
    notification_attempt_id: `eq.${attemptId}`
  };
  try {
    const leaseCutoff = new Date(now - CLAIM_LEASE_MS).toISOString();
    const claimed = await patchNotification({
      or: `(notification_status.in.(pending,failed),and(notification_status.eq.sending,notification_attempted_at.lt.${leaseCutoff}))`
    }, {
      notification_status: 'sending',
      notification_attempt_id: attemptId,
      notification_attempted_at: new Date(now).toISOString(),
      notification_first_attempted_at: firstAttempt || new Date(now).toISOString()
    });
    if (!claimed.length) return { status: 'pending' };

    stage = 'prepare_approval_link';
    const approvalUrl = await ensureApprovalLink(claimed[0], database);
    const text = emailText(order, approvalUrl);
    stage = 'send_email';
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': `catering-order/${order.submission_id}`
      },
      body: JSON.stringify({
        from, to: [to], reply_to: order.customer_email,
        subject: `New catering order #${order.order_number} — Runty Bundts`,
        text, html: emailHtml(text, approvalUrl)
      }),
      signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) {
      logFailure('email_provider_rejected_request', { httpStatus: response.status });
      throw new Error('Email provider rejected request.');
    }
    const result = await response.json();
    if (typeof result.id !== 'string' ||
        !/^[a-zA-Z0-9_-]{1,128}$/.test(result.id)) {
      throw new Error('Email acceptance could not be confirmed.');
    }

    stage = 'record_email_acceptance';
    const updated = await patchNotification(claimFilter, {
      notification_status: 'sent',
      notification_sent_at: new Date().toISOString(),
      notification_email_id: result.id
    });
    return { status: updated.length ? 'sent' : 'pending' };
  } catch (error) {
    const approvalFailures = new Set([
      'approval_secret_missing_or_too_short', 'approval_site_url_invalid',
      'approval_link_database_update_failed', 'approval_link_database_response_invalid',
      'approval_link_unavailable', 'approval_link_secret_changed'
    ]);
    logFailure(approvalFailures.has(error.message) ? error.message :
      error.name === 'TimeoutError' ? 'notification_timeout' :
      'notification_attempt_failed', { stage });
    if (stage === 'send_email' || stage === 'prepare_approval_link') {
      // A timeout can occur after Resend accepted the email. An unchanged retry
      // uses the same idempotency key and payload within the retry window.
      try {
        stage = 'record_email_failure';
        await patchNotification(claimFilter, { notification_status: 'failed' });
      } catch {
        // Preserve the order even if recording the email outcome also fails.
      }
    }
    return { status: stage === 'record_email_acceptance' ? 'pending' : 'failed' };
  }
}
