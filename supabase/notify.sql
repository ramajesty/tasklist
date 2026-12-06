-- 通知（プッシュ通知）用の設定（schema.sql の後に実行。先に send-push 関数をデプロイしておく）
-- Supabase の「SQL Editor」に全文を貼り付けて「Run」を押す。何度実行しても大丈夫。
--
-- しくみ:
--   アプリで「この端末で通知を受け取る」→ 端末の宛先を push_subscriptions に保存。
--   1分ごとに pg_cron が send-push 関数を呼ぶ → 関数が push_due() で「今送るべき通知」を受け取り、各端末へ送信。
--     - タスクごとの通知: 期限日＋タスクの「通知時刻」（remindTime）になったら1回
--     - 朝のまとめ: notify_settings の時刻に、今日のタスクと期限切れの件数・一覧を1回

create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;

-- ---------------------------------------------------------------------------
-- 通知の宛先（端末ごと）
-- ---------------------------------------------------------------------------
create table if not exists public.push_subscriptions (
  endpoint text primary key,
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  p256dh text not null,
  auth text not null,
  device text,
  created_at timestamptz not null default now()
);
alter table public.push_subscriptions enable row level security;
drop policy if exists "own subscriptions" on public.push_subscriptions;
create policy "own subscriptions" on public.push_subscriptions
  for all to authenticated
  using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- ---------------------------------------------------------------------------
-- 朝のまとめ通知の設定
-- ---------------------------------------------------------------------------
create table if not exists public.notify_settings (
  user_id uuid primary key default auth.uid() references auth.users (id) on delete cascade,
  digest boolean not null default true,
  digest_time time not null default '08:00',
  skip_offdays boolean not null default false,
  last_digest_on date,
  updated_at timestamptz not null default now()
);
alter table public.notify_settings enable row level security;
drop policy if exists "own notify settings" on public.notify_settings;
create policy "own notify settings" on public.notify_settings
  for all to authenticated
  using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- 送信済みのタスク通知（同じ通知を2回送らないため。アプリからは見えない）
create table if not exists public.reminder_log (
  task_id uuid not null,
  fire_at timestamptz not null,
  sent_at timestamptz not null default now(),
  primary key (task_id, fire_at)
);
alter table public.reminder_log enable row level security;

-- ---------------------------------------------------------------------------
-- 会社カレンダーで稼働日かどうか（アプリの isWorkday と同じ判定）
-- ---------------------------------------------------------------------------
create or replace function public.is_workday(cal jsonb, d date)
returns boolean language sql immutable set search_path = '' as $$
  select case
    when coalesce(cal -> 'workdays', '[]'::jsonb) ? to_char(d, 'YYYY-MM-DD') then true
    when coalesce(cal -> 'holidays', '[]'::jsonb) ? to_char(d, 'YYYY-MM-DD') then false
    else not (coalesce(cal -> 'weeklyOff', '[0,6]'::jsonb) @> to_jsonb(extract(dow from d)::int))
  end;
$$;

-- ---------------------------------------------------------------------------
-- 今送るべき通知を返し、送信済みにする（send-push 関数だけが呼ぶ）
-- ---------------------------------------------------------------------------
create or replace function public.push_due()
returns table (out_user uuid, out_kind text, out_title text, out_body text, out_task uuid)
language plpgsql security definer set search_path = '' as $$
declare
  now_jst timestamp := now() at time zone 'Asia/Tokyo';
  today date := (now() at time zone 'Asia/Tokyo')::date;
  r record;
  n_today int;
  n_over int;
  lines text[];
begin
  -- 古い送信記録の掃除
  delete from public.reminder_log where sent_at < now() - interval '30 days';

  -- 1) タスクごとの通知（指定時刻から15分以内なら送る。遅れすぎたものは送らない）
  for r in
    select t.id, t.user_id, coalesce(t.data ->> 'title', '') as title, t.data ->> 'remindTime' as rt,
           ((t.data ->> 'due') || ' ' || (t.data ->> 'remindTime'))::timestamp at time zone 'Asia/Tokyo' as fire_at
      from public.tasks t
     where t.data ->> 'remindTime' ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
       and t.data ->> 'due' ~ '^\d{4}-\d{2}-\d{2}$'
       and t.data ->> 'deletedAt' is null
       and coalesce((t.data ->> 'done')::boolean, false) = false
       and (t.data ->> 'due')::date between today - 1 and today
       and exists (select 1 from public.push_subscriptions s where s.user_id = t.user_id)
  loop
    continue when r.fire_at > now() or r.fire_at < now() - interval '15 minutes';
    insert into public.reminder_log (task_id, fire_at) values (r.id, r.fire_at) on conflict do nothing;
    if found then
      out_user := r.user_id; out_kind := 'reminder'; out_task := r.id;
      out_title := r.title; out_body := '⏰ ' || r.rt || ' のリマインダー';
      return next;
    end if;
  end loop;

  -- 2) 朝のまとめ（指定時刻から2時間以内に1日1回）
  for r in
    select n.user_id, n.skip_offdays, st.calendar
      from public.notify_settings n
      left join public.settings st on st.user_id = n.user_id
     where n.digest
       and (n.last_digest_on is null or n.last_digest_on < today)
       and now_jst >= today + n.digest_time
       and now_jst < today + n.digest_time + interval '2 hours'
       and exists (select 1 from public.push_subscriptions s where s.user_id = n.user_id)
  loop
    update public.notify_settings set last_digest_on = today where notify_settings.user_id = r.user_id;
    continue when r.skip_offdays and not public.is_workday(r.calendar, today);

    select count(*) filter (where x.d = today),
           count(*) filter (where x.d < today),
           (array_agg(case when x.d < today then '（期限切れ）' when x.prio then '★ ' else '・' end || x.title
                      order by (x.d < today), x.prio desc, x.d, x.title))[1:8]
      into n_today, n_over, lines
      from (
        select (t.data ->> 'due')::date as d,
               coalesce((t.data ->> 'priority')::boolean, false) as prio,
               coalesce(t.data ->> 'title', '') as title
          from public.tasks t
         where t.user_id = r.user_id
           and t.data ->> 'deletedAt' is null
           and coalesce((t.data ->> 'done')::boolean, false) = false
           and t.data ->> 'due' ~ '^\d{4}-\d{2}-\d{2}$'
      ) x
     where x.d <= today;

    continue when coalesce(n_today, 0) + coalesce(n_over, 0) = 0; -- 何もない日は送らない

    out_user := r.user_id; out_kind := 'digest'; out_task := null;
    out_title := '今日のタスク ' || n_today || '件' || case when n_over > 0 then '・期限切れ ' || n_over || '件' else '' end;
    out_body := array_to_string(lines, E'\n');
    return next;
  end loop;
end $$;

revoke all on function public.push_due() from public, anon, authenticated;
grant execute on function public.push_due() to service_role;

-- ---------------------------------------------------------------------------
-- 1分ごとに send-push 関数を呼ぶ（同じ名前なら上書き）
-- ---------------------------------------------------------------------------
select cron.schedule(
  'tasklist-push',
  '* * * * *',
  $$ select net.http_post(
       url := 'https://hxiszyfziiphqawlhbfx.supabase.co/functions/v1/send-push',
       headers := '{"Content-Type": "application/json"}'::jsonb,
       body := '{}'::jsonb,
       timeout_milliseconds := 20000
     ) $$
);
