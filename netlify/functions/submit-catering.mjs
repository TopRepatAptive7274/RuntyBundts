import { notifyCooper } from '../lib/notify-cooper.mjs';
import { FLAVORS } from '../lib/order-catalog.mjs';

const PACKAGES = new Map([
  ['big-bundtch', { name: 'Big Bundtch', size: 2, quantity: 100 }],
  ['bigger-batch', { name: 'Bigger Batch', size: 2, quantity: 200 }],
  ['biggest-bundtle', { name: 'Biggest Bundtle', size: 2, quantity: 250 }],
  ['custom-catering', { name: 'Custom amount' }]
]);

function reply(status, body) {
  return Response.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store' }
  });
}

function validText(value, maximum) {
  return typeof value === 'string' &&
    value.trim().length > 0 && value.length <= maximum;
}

function validEventDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const event = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(event.getTime()) ||
      event.toISOString().slice(0, 10) !== value) return false;

  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Denver', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date());
  const part = type => parts.find(item => item.type === type).value;
  const earliest = new Date(`${part('year')}-${part('month')}-${part('day')}T00:00:00Z`);
  earliest.setUTCDate(earliest.getUTCDate() + 14);
  return event >= earliest;
}

function validateOrder(order) {
  if (!order || typeof order !== 'object') return false;
  const pkg = PACKAGES.get(order.packageId);
  const size = Number(order.size);
  if (!pkg || ![2, 4].includes(size)) return false;
  if (!Number.isInteger(order.quantity) ||
      order.quantity < 1 || order.quantity > 100000) return false;
  if (pkg.quantity &&
      (order.quantity !== pkg.quantity || size !== pkg.size)) return false;
  if (!validText(order.name, 100) || !validText(order.email, 180) ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(order.email.trim()) ||
      !validText(order.location, 200) || !validEventDate(order.date)) return false;
  if (order.phone !== undefined && (typeof order.phone !== 'string' || !/^[+0-9() .-]{7,40}$/.test(order.phone.trim()) || (order.phone.match(/\d/g) || []).length < 7)) return false;
  if (order.notes !== undefined &&
      (typeof order.notes !== 'string' || order.notes.length > 2000)) return false;

  const step = size === 2 ? 50 : 16;
  const groupCount = Math.max(1, Math.floor(order.quantity / step));
  if (!Array.isArray(order.groups) || order.groups.length !== groupCount) return false;
  return order.groups.every((group, index) => {
    const expected = index === groupCount - 1
      ? order.quantity - step * (groupCount - 1) : step;
    return group && FLAVORS.has(group.flavor) && group.quantity === expected;
  });
}

function sameOrder(saved, row) {
  // Supabase JSONB may return object properties in a different order.
  const { flavors, status, ...fields } = row;
  return Object.entries(fields).every(([key, value]) => saved[key] === value) &&
    Array.isArray(saved.flavors) && saved.flavors.length === flavors.length &&
    flavors.every((group, index) =>
      saved.flavors[index]?.flavor === group.flavor &&
      saved.flavors[index]?.quantity === group.quantity);
}

async function databaseError(response, stage) {
  let body;
  try { body = await response.json(); } catch { body = {}; }
  // Never log raw database messages, details, hints, headers, URLs or orders.
  // PostgreSQL details can contain the entire rejected customer record.
  const code = typeof body?.code === 'string' &&
    /^(?:[0-9A-Z]{5}|PGRST\d{3})$/.test(body.code) ? body.code : null;
  const reasons = {
    '42501': 'database_permission_denied',
    '42P01': 'orders_table_missing',
    '42703': 'database_column_missing',
    '42P10': 'submission_id_unique_index_missing',
    '23502': 'required_database_column_missing_value',
    '23503': 'database_foreign_key_failed',
    '23505': 'database_unique_constraint_failed',
    '23514': 'database_check_constraint_failed',
    '22P02': 'invalid_database_value',
    PGRST204: 'column_missing_from_schema_cache',
    PGRST205: 'table_missing_from_schema_cache',
    PGRST301: 'database_token_invalid',
    PGRST302: 'database_authentication_required',
    PGRST303: 'database_token_claims_invalid'
  };
  const message = typeof body?.message === 'string' ? body.message : '';
  const columns = new Set([
    'id', 'order_number', 'created_at', 'submission_id', 'customer_name',
    'customer_email', 'customer_phone', 'event_date', 'event_location',
    'package_id', 'package_name', 'cake_size', 'quantity', 'flavors', 'notes',
    'category', 'status', 'notification_status', 'notification_first_attempted_at',
    'notification_attempted_at', 'notification_attempt_id',
    'notification_sent_at', 'notification_email_id'
  ]);
  const column = message.match(/column ["']([a-z_]+)["']/)?.[1] ||
    message.match(/'([a-z_]+)' column/)?.[1];
  const constraints = new Set([
    'orders_pkey', 'orders_order_number_key', 'orders_submission_id_key',
    'orders_flavors_check', 'orders_cake_size_check', 'orders_category_check',
    'orders_quantity_check', 'orders_status_check'
  ]);
  const constraint = message.match(/constraint ["']([a-z_]+)["']/)?.[1];
  const error = new Error('Supabase request failed.');
  error.diagnostic = {
    stage, httpStatus: response.status, code,
    reason: reasons[code] ||
      (/invalid api key/i.test(message) ? 'database_api_key_invalid' :
        response.status === 401 ? 'database_authentication_failed' :
          response.status === 403 ? 'database_access_denied' : 'database_request_failed'),
    ...(columns.has(column) ? { column } : {}),
    ...(constraints.has(constraint) ? { constraint } : {})
  };
  return error;
}

export default async function handler(request) {
  if (request.method !== 'POST') {
    return reply(405, { error: 'Only POST requests are accepted.' });
  }
  const origin = request.headers.get('origin');
  if (origin && origin !== new URL(request.url).origin) {
    return reply(403, { error: 'Submission origin is not allowed.' });
  }
  if (!request.headers.get('content-type')?.includes('application/json')) {
    return reply(415, { error: 'Send the order as JSON.' });
  }

  const raw = await request.text();
  if (new TextEncoder().encode(raw).length > 65536) {
    return reply(413, { error: 'The order is too large.' });
  }
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return reply(400, { error: 'The order could not be read.' });
  }
  const { submissionId, order } = body || {};
  if (typeof submissionId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(submissionId) ||
      !validateOrder(order)) {
    return reply(400, {
      error: 'Please check your contact details, date, package, and flavors.'
    });
  }

  const projectUrl = process.env.SUPABASE_URL;
  const secret = process.env.SUPABASE_SECRET_KEY;
  if (!projectUrl || !secret) {
    console.error('Catering submission failed', JSON.stringify({
      stage: 'configuration', reason: 'database_configuration_missing',
      urlConfigured: Boolean(projectUrl), keyConfigured: Boolean(secret)
    }));
    return reply(503, {
      error: 'Order submission is not configured yet. Please try again later.'
    });
  }
  const row = {
    submission_id: submissionId,
    customer_name: order.name.trim(),
    customer_email: order.email.trim(),
    ...(order.phone !== undefined ? { customer_phone: order.phone.trim() } : {}),
    event_date: order.date,
    event_location: order.location.trim(),
    package_id: order.packageId,
    package_name: PACKAGES.get(order.packageId).name,
    cake_size: Number(order.size),
    quantity: order.quantity,
    flavors: order.groups.map(({ flavor, quantity }) => ({ flavor, quantity })),
    notes: (order.notes || '').trim(),
    category: 'catering',
    status: 'Awaiting Approval'
  };
  const headers = {
    apikey: secret,
    'Content-Type': 'application/json',
    // Modern secret keys are exchanged by Supabase's gateway.
    // Legacy service_role JWTs also need a bearer authorization header.
    ...(!secret.startsWith('sb_secret_') ? { Authorization: `Bearer ${secret}` } : {})
  };

  let stage = 'build_insert_url';
  try {
    const insertUrl = new URL('/rest/v1/orders', projectUrl);
    insertUrl.searchParams.set('on_conflict', 'submission_id');
    stage = 'insert_request';
    const response = await fetch(insertUrl, {
      method: 'POST',
      headers: {
        ...headers,
        Prefer: 'resolution=ignore-duplicates,return=representation'
      },
      body: JSON.stringify(row),
      signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) throw await databaseError(response, stage);
    stage = 'insert_response';
    const rows = await response.json();
    let saved = rows[0];

    if (!saved) {
      stage = 'retry_lookup';
      const lookupUrl = new URL('/rest/v1/orders', projectUrl);
      lookupUrl.searchParams.set('submission_id', `eq.${submissionId}`);
      lookupUrl.searchParams.set('select', '*');
      const lookup = await fetch(lookupUrl, {
        headers, signal: AbortSignal.timeout(10000)
      });
      if (!lookup.ok) throw await databaseError(lookup, stage);
      stage = 'lookup_response';
      [saved] = await lookup.json();
      if (!saved) throw new Error('Order not found.');
      if (!sameOrder(saved, row)) {
        return reply(409, {
          error: 'This submission ID already belongs to a different order.'
        });
      }
    }
    stage = 'verify_order';
    if (!saved.order_number || typeof saved.status !== 'string') {
      throw new Error('Invalid database response.');
    }
    // Email is attempted only after the database has confirmed the saved order.
    // An email failure must never report the already-saved order as unsaved.
    let notification = { status: 'failed' };
    try {
      notification = await notifyCooper(saved, { projectUrl, headers });
    } catch {
      console.error('Catering notification failed', JSON.stringify({
        reason: 'notification_unexpected_error'
      }));
    }
    return reply(200, {
      orderNumber: saved.order_number, status: saved.status,
      notificationStatus: notification.status
    });
  } catch (error) {
    console.error('Catering submission failed', JSON.stringify(error.diagnostic || {
      stage,
      reason: error.name === 'TimeoutError' ? 'database_request_timeout' :
        stage === 'build_insert_url' ? 'database_url_invalid' :
          error instanceof SyntaxError ? 'database_response_not_json' :
            error instanceof TypeError ? 'database_connection_failed' :
              'database_response_invalid'
    }));
    return reply(503, {
      error: 'We could not confirm your submission. Please retry without changing the order.'
    });
  }
}
