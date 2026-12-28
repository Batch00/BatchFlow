-- FLOW-7, file 2 of 2: repair the payments affected by the "Make this recurring" bug.
--
-- THIS CHANGES DATA. Run flow7_1_list_affected.sql first and check the list, and
-- download a backup from Settings. Deploy the FLOW-7 app fix before running this,
-- or the app can create the same problem again.
--
-- For each clear one-to-one match it deletes the pending copy and gives the
-- confirmed payment that copy's scheduled date. Nothing else on the payment changes.
-- All changes are in one transaction: if any step fails, or a count is not what was
-- expected, nothing is changed. After an error, run "rollback;" before trying again.
--
-- A match is clear only when all of these are true. Everything else is skipped and
-- listed with the reason:
--   * the payment is confirmed, and is the only one of its rule and month that has no
--     scheduled date
--   * exactly one pending row can be its copy. For a monthly or yearly rule that is the
--     rule's row in the same month. For a weekly or biweekly rule it must be scheduled
--     for the payment's own date, because the other rows are normal upcoming payments
--   * no other confirmed payment already covers that occurrence
--   * the pending row was not moved to another date and is not a split
--
-- The result has one row per affected payment, with the details of the deleted copy.
-- It is safe to run again: repaired payments are no longer affected.
--
-- The SQL editor sees every account, so this covers all users. To limit it to one
-- account, uncomment the user_id line below and fill in the id.

begin;

-- Stop other writes until this commits, so a match cannot change halfway through.
lock table public.transactions in share row exclusive mode;

drop table if exists pg_temp.flow7_repair;

create temp table flow7_repair as
with payments as (
  select
    t.id, t.user_id, t.recurring_rule_id, t.date, t.merchant, t.amount, t.is_pending,
    r.label, r.frequency,
    date_trunc('month', t.date) as month,
    count(*) over (
      partition by t.recurring_rule_id, date_trunc('month', t.date)
    ) as affected_in_month
  from public.transactions t
  join public.recurring_rules r on r.id = t.recurring_rule_id
  where t.scheduled_date is null
    -- and t.user_id = '00000000-0000-0000-0000-000000000000'
)
select
  case
    when p.is_pending is true
      then 'skipped: this row is itself pending'
    when p.affected_in_month > 1
      then 'skipped: several payments of this rule have no scheduled date this month'
    when m.confirmed_rows > 0
      then 'skipped: another confirmed payment already covers this'
    when m.pending_rows = 0
      then 'skipped: no pending copy found'
    when m.pending_rows > 1
      then 'skipped: more than one possible pending copy'
    when c.date is distinct from c.scheduled_date or c.is_split is true
      then 'skipped: the pending row was edited'
    else 'repaired'
  end as result,
  p.label as rule_label,
  p.frequency,
  p.date as payment_date,
  p.merchant as payment_merchant,
  p.amount as payment_amount,
  c.scheduled_date as copy_scheduled_date,
  c.date as copy_date,
  c.merchant as copy_merchant,
  c.amount as copy_amount,
  c.notes as copy_notes,
  p.id as payment_id,
  c.id as copy_id,
  p.recurring_rule_id as rule_id,
  p.user_id
from payments p
cross join lateral (
  -- The rule's other rows for the occurrence this payment would cover
  select
    count(*) filter (where t.is_pending is true) as pending_rows,
    count(*) filter (where t.is_pending is not true) as confirmed_rows,
    (array_agg(t.id) filter (where t.is_pending is true))[1] as first_pending_id
  from public.transactions t
  where t.recurring_rule_id = p.recurring_rule_id
    and t.user_id = p.user_id
    and t.scheduled_date is not null
    and date_trunc('month', t.scheduled_date) = p.month
    and (p.frequency in ('monthly', 'yearly') or t.scheduled_date = p.date)
) m
left join public.transactions c on c.id = m.first_pending_id and m.pending_rows = 1;

do $$
declare
  expected integer;
  changed integer;
begin
  select count(*) into expected from flow7_repair where result = 'repaired';

  -- The copy goes first, so two rows never hold the same rule and scheduled date.
  delete from public.transactions t
  using flow7_repair f
  where f.result = 'repaired'
    and t.id = f.copy_id
    and t.user_id = f.user_id
    and t.is_pending is true;
  get diagnostics changed = row_count;
  if changed <> expected then
    raise exception 'flow7 repair: expected to delete % pending copies, but matched %', expected, changed;
  end if;

  update public.transactions t
  set scheduled_date = f.copy_scheduled_date
  from flow7_repair f
  where f.result = 'repaired'
    and t.id = f.payment_id
    and t.user_id = f.user_id
    and t.scheduled_date is null
    and t.is_pending is not true;
  get diagnostics changed = row_count;
  if changed <> expected then
    raise exception 'flow7 repair: expected to update % payments, but matched %', expected, changed;
  end if;
end;
$$;

commit;

-- What changed, then what was skipped and why. This reads the temporary list made
-- above, which only this database session can see.
select
  result,
  rule_label,
  frequency,
  payment_date,
  payment_merchant,
  payment_amount,
  case when result = 'repaired' then copy_scheduled_date end as new_scheduled_date,
  case when result = 'repaired' then 'deleted' when copy_id is not null then 'kept' end as pending_copy,
  copy_date,
  copy_merchant,
  copy_amount,
  copy_notes,
  payment_id,
  copy_id,
  rule_id,
  user_id
from flow7_repair
order by (result <> 'repaired'), result, user_id, payment_date;
