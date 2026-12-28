-- FLOW-5: copy one month's budget to another in a single transaction.
--
-- Replaces every planned amount in to_month with the amounts in from_month. The
-- delete and the insert run in the one transaction PostgREST opens for the call, so
-- any error leaves to_month exactly as it was. Returns the rows it saved.
--
-- SECURITY INVOKER: it runs as the calling user, so row level security and the
-- demo_read_only triggers apply as they do for any other write. The user always
-- comes from auth.uid(), never from the browser.
--
-- An empty from_month is refused, because copying it would only erase to_month.
--
-- Run by hand in the Supabase SQL editor, BEFORE deploying the app version that
-- calls it. Without this function the app shows an error and changes nothing.
-- It is safe to run more than once.

create or replace function public.copy_budget(from_month text, to_month text)
returns table (month_key text, category_id uuid, subcategory_id uuid, planned_amount numeric)
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
#variable_conflict use_column
declare
  uid uuid := auth.uid();
begin
  if uid is null then
    raise exception 'copy_budget: not signed in' using errcode = '28000';
  end if;

  if from_month is null or to_month is null
     or from_month !~ '^\d{4}-(0[1-9]|1[0-2])$'
     or to_month !~ '^\d{4}-(0[1-9]|1[0-2])$'
     or from_month = to_month then
    raise exception 'copy_budget: needs two different months written as YYYY-MM'
      using errcode = '22023';
  end if;

  if not exists (
    select 1 from public.budget_plans b
    where b.user_id = uid and b.month_key = from_month
  ) then
    raise exception 'copy_budget: % has no budget to copy', from_month
      using errcode = 'P0002';
  end if;

  delete from public.budget_plans b
  where b.user_id = uid and b.month_key = to_month;

  return query
  insert into public.budget_plans as b
    (user_id, month_key, category_id, subcategory_id, planned_amount)
  select uid, to_month, s.category_id, s.subcategory_id, s.planned_amount
  from public.budget_plans s
  where s.user_id = uid and s.month_key = from_month
  returning b.month_key, b.category_id, b.subcategory_id, b.planned_amount;
end;
$$;

-- Supabase grants new functions to every API role, so take back all but one.
revoke execute on function public.copy_budget(text, text) from public, anon, service_role;
grant execute on function public.copy_budget(text, text) to authenticated;

notify pgrst, 'reload schema';
