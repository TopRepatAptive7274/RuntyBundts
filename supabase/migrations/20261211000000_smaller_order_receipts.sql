create table public.smaller_order_receipts (
  order_id uuid primary key,
  mode text not null check (mode in ('test', 'live')),
  subject text not null,
  body text not null,
  reply_to text not null,
  queued_at timestamptz not null default now(),
  first_attempted_at timestamptz,
  claimed_at timestamptz,
  claim_token uuid,
  sent_at timestamptz,
  email_id text
);

alter table public.smaller_order_receipts enable row level security;
revoke all on public.smaller_order_receipts from public, anon, authenticated;
grant select, insert, update on public.smaller_order_receipts to service_role;

create index smaller_order_receipts_pending
  on public.smaller_order_receipts (mode, queued_at)
  where sent_at is null;

create function public.claim_smaller_order_receipts(p_mode text, p_order_id uuid default null)
returns setof public.smaller_order_receipts
language sql
set search_path = ''
as $$
  with eligible as (
    select order_id
    from public.smaller_order_receipts
    where mode = p_mode
      and (p_order_id is null or order_id = p_order_id)
      and sent_at is null
      and (claimed_at is null or claimed_at < now() - interval '2 minutes')
      and (first_attempted_at is null or first_attempted_at > now() - interval '23 hours')
    order by queued_at, order_id
    limit 2
    for update skip locked
  )
  update public.smaller_order_receipts as receipt
  set claimed_at = now(),
      claim_token = gen_random_uuid(),
      first_attempted_at = coalesce(receipt.first_attempted_at, now())
  from eligible
  where receipt.order_id = eligible.order_id
  returning receipt.*;
$$;

revoke all on function public.claim_smaller_order_receipts(text, uuid) from public, anon, authenticated;
grant execute on function public.claim_smaller_order_receipts(text, uuid) to service_role;
