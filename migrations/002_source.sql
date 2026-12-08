alter table bookings add column source text not null default 'public' check (source in ('public', 'seed'));
alter table bookings add column cancelled_by text;
alter table slots add column source text not null default 'admin' check (source in ('admin', 'demo'));
create index bookings_source_id on bookings (source, id desc);
