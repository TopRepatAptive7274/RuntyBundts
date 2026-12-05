'use strict';

(() => {
  const query = new URLSearchParams(location.search);
  const fragment = new URLSearchParams(location.hash.slice(1));
  const orderId = query.get('order');
  const token = fragment.get('token');
  // Keep the private token only in this page's memory, not browser storage.
  history.replaceState(null, '', location.pathname);

  const message = document.getElementById('page-message');
  const review = document.getElementById('order-review');
  const form = document.getElementById('approval-form');
  const quote = document.getElementById('quote');
  const button = document.getElementById('confirm-approval');
  const rejectButton = document.getElementById('reject-order');

  async function requestReview(action, extra = {}) {
    const response = await fetch('/.netlify/functions/review-catering', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId, token, action, ...extra }),
      signal: AbortSignal.timeout(45000)
    });
    let result;
    try { result = await response.json(); } catch {
      throw new Error('The review service is unavailable. Please try again later.');
    }
    if (!response.ok) {
      const error = new Error(result.error || 'The request could not be completed.');
      error.status = response.status;
      throw error;
    }
    return result;
  }

  function showOrder(order) {
    document.getElementById('order-heading').textContent = `Catering order for ${order.customerName}`;
    const details = document.getElementById('customer-event-details');
    for (const [label, value] of [
      ['Status', order.status], ['Customer', order.customerName],
      ['Email', order.customerEmail], ['Event date', order.eventDate],
      ['Location', order.eventLocation], ['Package', order.packageName],
      ['Cake size', order.cakeSize === 2 ? 'Minis (2 inch)' : 'Regulars (4 inch)'],
      ['Total cakes', String(order.quantity)]
    ]) {
      const term = document.createElement('dt'); term.textContent = label;
      const description = document.createElement('dd'); description.textContent = value;
      details.append(term, description);
    }
    const groups = new Map();
    for (const group of order.flavors) {
      groups.set(group.flavor, (groups.get(group.flavor) || 0) + group.quantity);
    }
    for (const [flavor, quantity] of groups) {
      const row = document.createElement('div'); row.className = 'flavor-row';
      const name = document.createElement('strong'); name.textContent = flavor;
      const count = document.createElement('p'); count.textContent = `Quantity: ${quantity}`;
      row.append(name, count); document.getElementById('order-flavors').append(row);
    }
    document.getElementById('customer-notes').textContent = order.notes || 'No additional notes.';
    document.getElementById('link-expiry').textContent =
      `This link expires ${new Date(order.expiresAt).toLocaleString()}. Reopen the email link if you refresh this page.`;
    if(Number.isSafeInteger(order.suggestedQuoteCents))quote.value=(order.suggestedQuoteCents/100).toFixed(2);
    message.textContent = '';
    review.hidden = false;
  }

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (button.disabled || rejectButton.disabled) return;
    const value = quote.value.trim();
    if (!/^\d{1,7}(?:\.\d{1,2})?$/.test(value)) {
      message.textContent = 'Enter the quote as dollars and cents, for example 250.00, without commas.';
      quote.focus(); return;
    }
    button.disabled = true; rejectButton.disabled = true; quote.readOnly = true;
    button.textContent = 'Recording approval…';
    message.textContent = 'Recording your decision…';
    try {
      const result = await requestReview('approve', { quote: value });
      const total = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' })
        .format(result.approvedTotalCents / 100);
      review.hidden = true;
      document.getElementById('approval-receipt').hidden = false;
      document.getElementById('receipt-details').textContent =
        `Order #${result.orderNumber} is approved for ${total}.`;
      document.getElementById('receipt-note').textContent = result.paymentNoticeStatus==='sent'
        ?'The customer’s payment-options email has been queued. Approving an order does not charge the customer.'
        :'The approval is saved. The customer’s payment-options email is pending or needs attention. Approving an order does not charge the customer.';
      message.textContent = result.alreadyApproved
        ? 'This approval was already recorded. Nothing has been changed.'
        : 'Your approval has been saved.';
    } catch (error) {
      message.textContent = error.name === 'TimeoutError' || error instanceof TypeError
        ? 'Confirmation could not be received. Retry with the same quote to check; a recorded approval will not be repeated.'
        : error.message;
      if ([409, 410].includes(error.status)) review.hidden = true;
    } finally {
      button.disabled = false; rejectButton.disabled = false; quote.readOnly = false;
      button.textContent = 'Confirm approval';
    }
  });

  rejectButton.addEventListener('click', async () => {
    if (button.disabled || rejectButton.disabled) return;
    if (!window.confirm('Reject this order because the cakes cannot be ready for the event?')) return;
    button.disabled = true; rejectButton.disabled = true; quote.readOnly = true;
    rejectButton.textContent = 'Recording rejection…';
    message.textContent = 'Recording your decision…';
    try {
      const result = await requestReview('reject');
      review.hidden = true;
      document.getElementById('approval-receipt').hidden = false;
      document.getElementById('receipt-heading').textContent = 'Order rejected';
      document.getElementById('receipt-details').textContent =
        `Order #${result.orderNumber} has been rejected.`;
      document.getElementById('receipt-note').textContent = 'No customer email or invoice has been sent.';
      message.textContent = result.alreadyRejected
        ? 'This rejection was already recorded. Nothing has been changed.'
        : 'Your rejection has been saved.';
    } catch (error) {
      message.textContent = error.name === 'TimeoutError' || error instanceof TypeError
        ? 'Confirmation could not be received. Retry rejection to check the recorded decision.'
        : error.message;
      if ([409, 410].includes(error.status)) review.hidden = true;
    } finally {
      button.disabled = false; rejectButton.disabled = false; quote.readOnly = false;
      rejectButton.textContent = 'Reject order';
    }
  });

  async function load() {
    if (!orderId || !token) {
      message.textContent = 'Open the private approval link from Cooper’s email. If you refreshed this page, reopen that email link.';
      return;
    }
    try {
      const { order } = await requestReview('preview');
      showOrder(order);
    } catch (error) {
      message.textContent = error.name === 'TimeoutError' || error instanceof TypeError
        ? 'The order could not be loaded. Reopen the email link to try again.'
        : error.message;
    }
  }
  load();
})();
