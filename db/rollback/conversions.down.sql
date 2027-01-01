-- The way back from show claims and placements (src/lib/conversions/).
--
-- 1. Turn sales off (unset PLACEMENT_SALES) and deploy the previous release.
--    The app creates these tables on first use, so dropping them under the new
--    code only brings them back empty. The old code ignores them: stopping here
--    is a complete rollback and loses nothing.
-- 2. Settle first: this must return no rows, or someone is owed a placement or
--    a refund that only these tables remember.
--      select id, slug, status, paid_cents from placement_orders
--       where status in ('paid','scheduled','active','refund_due');
-- 3. Then, if the tables must go, run this file. Payments stay in
--    studio_payments (plan = 'featured_week') on purpose: that is the ledger.
--    Corrected listings go back to the feed's text at the next directory reload.
begin;
-- A claim proved with a code becomes an ordinary OpenProfile claim.
alter table podcast_profiles
  drop column if exists verified_user_id,
  drop column if exists verified_at,
  drop column if exists verified_method,
  drop column if exists verified_feed,
  drop column if exists verified_site;
drop table if exists conversion_outbox;
drop table if exists placement_days;
drop table if exists placement_orders;
drop table if exists listing_edits;
drop table if exists show_disputes;
drop table if exists show_claims;
commit;
