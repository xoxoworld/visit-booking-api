-- A random token per claim, so a late writer is told apart by identity instead of by its lock time.
alter table notifications add column claim_token uuid;
