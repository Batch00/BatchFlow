-- FLOW-7, file 1 of 2: list the payments affected by the "Make this recurring" bug.
--
-- READ ONLY. This is a single SELECT and changes nothing.
-- Run it by hand in the Supabase SQL editor, before flow7_2_repair.sql.
--
-- It lists every transaction that is linked to a rule but has no scheduled date,
-- plus every pending transaction of the same rule in the same month. A weekly or
-- biweekly rule can have several pending rows in a month, and most of those are
-- normal upcoming payments, not copies.
--
-- The SQL editor sees every account, so this covers all users. To limit it to one
-- account, uncomment the user_id line below and fill in the id.

with affected as (
  select t.id, t.user_id, t.recurring_rule_id, date_trunc('month', t.date) as month
  from public.transactions t
  where t.recurring_rule_id is not null
    and t.scheduled_date is null
    -- and t.user_id = '00000000-0000-0000-0000-000000000000'
)
select
  r.label as rule_label,
  r.frequency,
  t.date,
  t.scheduled_date,
  t.merchant,
  t.amount,
  case when t.is_pending is true then 'pending' else 'confirmed' end as status,
  case when t.scheduled_date is null then 'missing its scheduled date'
       else 'pending in the same month' end as why_listed,
  t.id as transaction_id,
  t.recurring_rule_id as rule_id,
  t.user_id
from public.transactions t
join public.recurring_rules r on r.id = t.recurring_rule_id
where t.id in (select a.id from affected a)
   or (t.is_pending is true and exists (
        select 1 from affected a
        where a.user_id = t.user_id
          and a.recurring_rule_id = t.recurring_rule_id
          and a.month = date_trunc('month', coalesce(t.scheduled_date, t.date))
      ))
order by t.user_id, date_trunc('month', coalesce(t.scheduled_date, t.date)), r.label, r.id,
         (t.scheduled_date is not null), t.date;
