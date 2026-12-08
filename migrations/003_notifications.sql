create table notifications (
  id bigint generated always as identity primary key,
  booking_id integer not null unique references bookings (id) on delete cascade,
  status text not null default 'pending' check (status in ('pending', 'sending', 'sent', 'failed', 'skipped')),
  attempts int not null default 0,
  next_attempt_at timestamptz not null,
  locked_until timestamptz,
  last_error text,
  provider_id text,
  sent_at timestamptz,
  created_at timestamptz not null
);
create index notifications_claim on notifications (status, next_attempt_at);
