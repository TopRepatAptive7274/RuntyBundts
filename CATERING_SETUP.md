Catering order submission
The website sends catering orders to /.netlify/functions/submit-catering.
The Netlify function validates the order and stores it in Supabase as
Awaiting Approval. Smaller orders continue to use the existing cart.
After saving, it attempts an email notification to Cooper through Resend. Email
acceptance is tracked separately; a notification failure does not lose the order.
This step does not reserve dates, create invoices, or take payments.
Database
Use the existing public.orders table from the Supabase setup instructions.
It must contain order_number, customer_name, customer_email, event_date,
event_location, package_id, package_name, cake_size, quantity, flavors
(JSONB), notes, category, and status. order_number must be generated
automatically. Keep row-level security enabled and public access revoked.

Run supabase/migrations/20261201000000_add_submission_id.sql in the project's
Supabase SQL Editor. This adds a unique submission ID to prevent duplicate rows
when a request is retried. It can be run again safely. Do not reset the database.
Netlify
Add these server-side environment variables to the Netlify project, scoped to
Functions if available:
- SUPABASE_URL: the project URL, such as https://PROJECT.supabase.co.
- SUPABASE_SECRET_KEY: a Supabase sb_secret_... key or legacy service_role
  key. Never place it in HTML, Git, client scripts, or chat.
Deploy index.html and netlify/functions/submit-catering.mjs together from
the repository root. Netlify discovers netlify/functions automatically; the
function has no third-party package dependencies. Use Node.js 22 or newer.
Redeploy after setting the variables. Opening downloaded HTML or hosting on
GitHub Pages cannot run the function.
Verification
For live verification, submit a real catering selection on the deployed site,
confirm the returned order number in Supabase, and retry unchanged details to
confirm that only one row exists. Editing and resubmitting different details
creates a new order; it does not update an order already submitted.

The sample walkthrough never submits to the database. A downloaded-file preview
shows a message explaining that the hosted website is needed.

The frontend reuses a submission ID for unchanged details during the current
page session. Reloading the page starts a new session. The ID is a retry
mechanism, not authentication or a replacement for abuse protection.

The private email-link approval page is included. Stripe payment workflow remains
separate work. This function does not enforce bakery capacity or
blocked dates; it currently enforces a 7-day notice period in Denver time.
Diagnosing a failed submission
The function logs Catering submission failed with a failure stage, HTTP status,
database error code when available, and a fixed reason. Known column/constraint
names may be included. It deliberately omits raw database messages, row details,
request payloads, credentials, and customer information.

After deploying an updated function, use Netlify's function logs to inspect a
failed request. database_permission_denied points to role/privilege issues;
database_api_key_invalid or database_token_invalid points to credentials;
column_missing_from_schema_cache points to a table-column mismatch. Resolve the
specific error rather than disabling row-level security or granting public access.
Cooper's email notification
1. Run supabase/migrations/20261201010000_order_notifications.sql in Supabase
   SQL Editor before deploying this version. It adds notification tracking and
   gives service_role permission to update only those tracking columns. It also
   preserves the backend's required insert, select and identity-sequence access.
   It does not grant public access or disable RLS.
2. Configure RESEND_API_KEY and ORDER_FROM_EMAIL in Netlify's production
   Functions environment. Approval requests go to runtybundts@gmail.com.
   The sender must use your Resend-verified
   domain, for example Runty Bundts <orders@runtybundtcakes.com> if that is the
   domain you verified. These values are read only on the backend.
3. Deploy both netlify/functions/submit-catering.mjs and
   netlify/lib/notify-cooper.mjs, together with the updated index.html.
4. Test on the hosted site. Confirm the order exists, check the notification
   columns, check Resend's email log, and confirm the email arrives in Cooper's
   inbox. Check spam if needed. No live email is sent by the automated tests.
The email contains the order number, customer contact details, event date and
location, package, size, total quantity, each flavor's count, notes, and a private
approval link. Reply-To is set to the customer's email. Follow the approval setup
below before deploying this version of the notification function.

notification_status = sent means Resend accepted the email, not that inbox
delivery has been confirmed. Other values are pending, sending, and failed.
The record also includes the provider email ID, attempt timestamps and acceptance
timestamp. Logs contain fixed error reasons, stages and HTTP statuses; provider
messages and customer information are not logged.

Concurrent requests use an atomic claim before sending. An unchanged retry uses
a stable Resend idempotency key. A claim abandoned for more than two minutes can
be reclaimed on a subsequent retry. No automatic background retry job is included:
retrying the same saved submission in the current page session can retry email.
After 23 hours from the first attempt, unresolved notifications require manual
review in Supabase and Resend before any resend, because Resend's idempotency
window is limited to 24 hours. This avoids promising permanent exactly-once email
delivery. Refreshing and placing a new order is not an email retry.

Private approval links (no password sign-in)
Run supabase/migrations/20261201020000_order_approval.sql in Supabase SQL Editor.
The previous two migrations must already be applied. If the orders table has a
status check constraint, the migration extends it to also allow Approved. This adds approval/audit
columns and two database functions. Their execution is restricted to
service_role; anonymous and authenticated public clients cannot call them.
RLS remains enabled.

Add these Netlify production Functions variables:
- SITE_URL (optional): the HTTPS address of the site, for example
  https://rundtybundts.netlify.app. When it is not set, Netlify's built-in
  production URL is used. Use your configured website address, not a customer input.
- ORDER_APPROVAL_SECRET: a separate cryptographically random secret of at least
  32 characters. Do not reuse Supabase or Resend keys. Generate it with a password
  manager or run this on your own trusted computer and store the output directly
  in Netlify; do not put it in Git or chat:
  node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))"
If ORDER_APPROVAL_SECRET is missing, Cooper's email is held as pending (the
order is still saved) so that an email is never sent without its approval link.
Keep the secret stable across deploys so retried notifications use the same
approval link and email payload. Existing issued links are checked against their
stored hashes and expiry; changing the signing secret alone does not revoke them.
Do not clear expiry/hash fields or regenerate a link as a way to retry an email.

Upload these files together, preserving paths, and deploy through GitHub/Netlify:
approve-order.html
assets/order-approval.css
assets/order-approval.js
_headers
netlify/functions/review-catering.mjs
netlify/functions/submit-catering.mjs
netlify/lib/order-approval.mjs
netlify/lib/notify-cooper.mjs
Merge the included approval-page rules into an existing _headers file if your
live repository already has one. They disable caching, restrict framing/content
sources, and suppress referrers for the private page. This checkout's _headers
file contains only those rules.

Each new notification initializes a 48-hour approval link once. Supabase stores
only its SHA-256 hash and expiry. The token is carried in the email URL fragment,
then removed from browser history and kept only in page memory. The page sends it
to the same-origin backend in a POST body. No customer details are returned until
the token is verified. Do not add analytics to this page; avoid click tracking on
private approval emails.

The link is a bearer credential: anyone possessing it can approve, including a
person to whom the email is forwarded. It is not proof of Cooper's identity. The
audit column records reviewed_via = email_link. Cooper does not need a Supabase
Auth account, COOPER_USER_ID, a password, or a sign-in page for this workflow.

Opening the link previews the order without approving or consuming it. Cooper
enters the final full quote in USD and presses Confirm approval. A database
transaction locks the order, verifies the link and its expiry, saves the decision,
and consumes the link atomically. Repeated confirmation with exactly the same
quote returns only the existing receipt; a different quote cannot overwrite it.
Consumed links no longer load the customer's details. An expired unused link
cannot approve an order. There is no decline action or link-reissue interface in
this milestone.

For production verification, submit a new test catering order after deployment
and open its new email link. Previously sent emails do not gain a link. Confirm
the order remains Awaiting Approval when opened, then approve and check
status, approved_total_cents, approval_used_at, reviewed_at and
reviewed_via in Supabase. Opening a downloaded HTML file cannot test the API.

Approval does not reserve capacity, collect money, create a Stripe invoice or
email the customer. Those are later steps. Never share a live approval link in
chat or screenshots, because it authorizes the holder to review and approve.

The approval transaction was additionally exercised in an isolated embedded
PostgreSQL runtime. No tests deploy changes, send live emails, or write to the
production Supabase project.

## Smaller-event payment receipts for the bakery

Apply `supabase/migrations/20261211000000_smaller_order_receipts.sql` to the
Supabase project used by the deployed site. The receipt queue is server-only.
It uses the existing `RESEND_API_KEY` and `ORDER_FROM_EMAIL` configuration and
sends to runtybundts@gmail.com.

The Stripe webhook queues one receipt per order after it records a paid
Smaller Events checkout. The hourly payment job retries unconfirmed sends.
Test-mode receipts are labeled. The same Resend idempotency key is used for
each order. If acceptance remains uncertain 23 hours after the first attempt,
check the Resend delivery log before manually sending a receipt.
