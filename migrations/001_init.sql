create table admins (
  id integer generated always as identity primary key,
  email text not null unique,
  password_hash text not null,
  created_at timestamptz not null default now()
);

create table slots (
  id integer generated always as identity primary key,
  starts_at timestamptz not null unique,
  ends_at timestamptz not null,
  check (ends_at > starts_at)
);

create table bookings (
  id integer generated always as identity primary key,
  slot_id integer not null references slots (id),
  customer_name text not null,
  phone text not null,
  address text not null,
  memo text,
  status text not null default 'confirmed' check (status in ('confirmed', 'cancelled')),
  idempotency_key text unique,
  request_hash text,
  created_at timestamptz not null default now(),
  cancelled_at timestamptz
);

-- The double-booking guard lives in the database, not in application code:
-- at most one *confirmed* booking per slot, even under concurrent requests.
create unique index bookings_one_confirmed_per_slot on bookings (slot_id) where status = 'confirmed';

-- Admin list filtered by status, newest first, paged by id (keyset pagination).
create index bookings_status_id on bookings (status, id desc);
