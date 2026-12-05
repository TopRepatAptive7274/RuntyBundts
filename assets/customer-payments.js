'use strict';
(() => {
  const orderId = new URLSearchParams(location.search).get('order');
  const token = new URLSearchParams(location.hash.slice(1)).get('token');
  history.replaceState(null, '', location.pathname);
  const message = document.getElementById('payment-message');
  const form = document.getElementById('customer-payment-form');
  const button = document.getElementById('open-invoice');
  const country = document.getElementById('billing-country');
  const countryNames = new Intl.DisplayNames([navigator.language || 'en'], { type: 'region' });
  const countryCodes = 'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW'.split(' ');
  for (const code of countryCodes.sort((a, b) => countryNames.of(a).localeCompare(countryNames.of(b)))) {
    const option = document.createElement('option'); option.value = code; option.textContent = countryNames.of(code); country.append(option);
  }
  country.value = 'US';
  country.addEventListener('change', () => { document.getElementById('billing-state').required = ['US', 'CA'].includes(country.value); });
  const money = cents => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(cents / 100);
  function redirect(url) {
    const target = new URL(url);
    if (target.protocol !== 'https:' || !['invoice.stripe.com', 'checkout.stripe.com'].includes(target.hostname)) throw new Error('The payment URL could not be verified.');
    location.assign(target.href);
  }
  async function call(action, extra = {}) {
    const response = await fetch('/.netlify/functions/customer-payments', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId, token, action, ...extra }), signal: AbortSignal.timeout(55000)
    });
    const value = await response.json();
    if (!response.ok) throw new Error(value.error || 'Payment preparation could not be confirmed.');
    return value;
  }
  form.addEventListener('submit', async event => {
    event.preventDefault(); if (button.disabled) return;
    const data = new FormData(form); const address = {};
    for (const field of ['line1', 'city', 'state', 'postal_code', 'country']) address[field] = String(data.get(field) || '').trim();
    button.disabled = true; button.textContent = 'Preparing your Stripe invoice…';
    message.textContent = 'Preparing the selected invoice. Please keep this page open.';
    try {
      const result = await call('pay', { choice: data.get('choice'), address });
      if (result.paid) { message.textContent = `Order #${result.orderNumber} is already paid. No new invoice was created.`; form.hidden = true; return; }
      redirect(result.url);
    } catch (error) {
      message.textContent = error instanceof SyntaxError || error instanceof TypeError || error.name === 'TimeoutError'
        ? 'Confirmation was interrupted. Retry the same option; do not place another order.' : error.message;
    } finally { button.disabled = false; button.textContent = 'Continue to Stripe invoice'; }
  });
  async function load() {
    if (!orderId || !token) { message.textContent = 'Reopen the private payment link from your order email.'; return; }
    try {
      const order = await call('preview');
      const details = document.getElementById('payment-details');
      for (const [label, value] of [
        ['Payment status', order.paymentStatus], ['Approved cake subtotal', money(order.totalCents)],
        ['Cake subtotal paid', money(order.paidBaseCents)],
        ['Cake subtotal remaining', money(Math.max(0, order.totalCents - order.paidBaseCents))],
        ['Remaining balance due', `${order.dueDate} (3 days before the event)`]
      ]) {
        const dt = document.createElement('dt'); dt.textContent = label;
        const dd = document.createElement('dd'); dd.textContent = value; details.append(dt, dd);
      }
      document.getElementById('full-label').textContent = `Pay full cake subtotal — ${money(order.totalCents)} plus tax`;
      document.getElementById('deposit-label').textContent = `Pay 50% cake-subtotal deposit — ${money(order.depositCents)} plus tax`;
      document.getElementById('deposit-option').hidden = !order.depositAvailable;
      if (order.paidBaseCents > 0) {
        document.getElementById('full-option').hidden = true;
        document.getElementById('deposit-option').hidden = true;
        document.getElementById('balance-option').hidden = false;
        form.elements.choice.value = 'balance';
      }
      if (order.paymentStatus === 'Paid in Full') { form.hidden = true; message.textContent = 'Your order is paid in full. Thank you.'; }
      else if (order.activeUrl) {
        form.hidden = true;
        const resume = document.getElementById('continue-payment'); resume.hidden = false;
        resume.addEventListener('click', () => { try { redirect(order.activeUrl); } catch (error) { message.textContent = error.message; } });
        message.textContent = 'A Stripe payment page already exists. Continue it below; contact the bakery if you need to change your payment option.';
      } else {
        if (order.activeKind) form.elements.choice.value = order.activeKind.replace('catering_', '');
        message.textContent = 'Choose a payment option and enter your billing address. No payment is taken on this page.';
      }
      document.getElementById('payment-summary').hidden = false;
    } catch (error) { message.textContent = error instanceof TypeError ? 'The payment page could not be loaded. Reopen your email link to retry.' : error.message; }
  }
  load();
})();
