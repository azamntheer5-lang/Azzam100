-- =====================================================================
-- ترحيل v4: إضافي وآمن — لا يحذف أي بيانات ولا يعيد إنشاء الجداول
-- يُشغَّل مرة واحدة من Supabase → SQL Editor (قابل لإعادة التشغيل دون ضرر)
-- قبل التشغيل: تأكد من تنفيذ الخطوة 0 (النسخة الاحتياطية) الموجودة في أول الملف.
-- =====================================================================

begin;

-- ---------------------------------------------------------------------
-- 0) نسخة احتياطية داخل قاعدة البيانات (مخطط غير مكشوف للواجهة)
-- ---------------------------------------------------------------------
create schema if not exists backup_v3;
revoke all on schema backup_v3 from public;
do $$
begin
  if not exists (select 1 from information_schema.tables where table_schema = 'backup_v3' and table_name = 'receipts') then
    execute 'create table backup_v3.receipts as table public.receipts';
  end if;
  if not exists (select 1 from information_schema.tables where table_schema = 'backup_v3' and table_name = 'counter_resets') then
    execute 'create table backup_v3.counter_resets as table public.counter_resets';
  end if;
  if not exists (select 1 from information_schema.tables where table_schema = 'backup_v3' and table_name = 'whatsapp_auth') then
    execute 'create table backup_v3.whatsapp_auth as table public.whatsapp_auth';
  end if;
end $$;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on all tables in schema backup_v3 from anon, authenticated';
  end if;
end $$;

-- ---------------------------------------------------------------------
-- 1) المشرفون المصرح لهم + دالة التحقق
-- ---------------------------------------------------------------------
create table if not exists public.app_admins (
  email text primary key check (email = lower(email)),
  created_at timestamptz not null default now()
);
alter table public.app_admins enable row level security;

create or replace function public.current_email() returns text
language sql stable as $$
  select lower(coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'email', ''))
$$;

create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.app_admins a where lower(a.email) = public.current_email() and public.current_email() <> '')
$$;
revoke all on function public.is_admin() from public;
grant execute on function public.is_admin() to anon, authenticated, service_role;

drop policy if exists app_admins_self_read on public.app_admins;
create policy app_admins_self_read on public.app_admins for select to authenticated using (public.is_admin());

-- ---------------------------------------------------------------------
-- 2) أعمدة جديدة على receipts (إضافية فقط)
-- ---------------------------------------------------------------------
alter table public.receipts
  add column if not exists status text not null default 'processing',
  add column if not exists legacy boolean not null default false,
  add column if not exists recipient_name text,
  add column if not exists recipient_name_raw text,
  add column if not exists recipient_category text,
  add column if not exists classification_reason text,
  add column if not exists needs_review boolean not null default false,
  add column if not exists review_reasons text[] not null default '{}',
  add column if not exists suggested_categories text[] not null default '{}',
  add column if not exists amount numeric(14, 2),
  add column if not exists currency_code text,
  add column if not exists fees numeric(14, 2),
  add column if not exists balance numeric(14, 2),
  add column if not exists transaction_date date,
  add column if not exists transaction_time text,
  add column if not exists transaction_at timestamptz,
  add column if not exists received_at timestamptz,
  add column if not exists sender_bank text,
  add column if not exists recipient_bank text,
  add column if not exists sender_account text,
  add column if not exists recipient_account text,
  add column if not exists sender_iban text,
  add column if not exists recipient_iban text,
  add column if not exists sender_account_last4 text,
  add column if not exists recipient_account_last4 text,
  add column if not exists reference_number text,
  add column if not exists transaction_type text,
  add column if not exists transaction_status text,
  add column if not exists description text,
  add column if not exists extraction_method text,
  add column if not exists extraction_version text,
  add column if not exists field_confidence jsonb not null default '{}'::jsonb,
  add column if not exists field_sources jsonb not null default '{}'::jsonb,
  add column if not exists quality_score numeric(5, 3),
  add column if not exists raw_extraction jsonb,
  add column if not exists manual_fields text[] not null default '{}',
  add column if not exists excluded_from_totals boolean not null default false,
  add column if not exists deleted_at timestamptz,
  add column if not exists deleted_by text,
  add column if not exists duplicate_of uuid,
  add column if not exists duplicate_reason text,
  add column if not exists file_sha256 text,
  add column if not exists file_dhash text,
  add column if not exists mime_type text,
  add column if not exists page_count integer,
  add column if not exists file_size integer,
  add column if not exists proposed_extraction jsonb,
  add column if not exists proposed_at timestamptz,
  add column if not exists acknowledged_at timestamptz,
  add column if not exists wa_chat_jid text,
  add column if not exists wa_participant_hash text,
  add column if not exists wa_timestamp timestamptz,
  add column if not exists updated_at timestamptz not null default now();

-- القيمة بالوحدة الصغرى (هللة) لتجنب أخطاء الفاصلة العائمة في الإجماليات
do $$
begin
  if not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'receipts' and column_name = 'amount_minor') then
    execute 'alter table public.receipts add column amount_minor bigint generated always as ((round(amount * 100))::bigint) stored';
  end if;
end $$;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'receipts_status_check') then
    alter table public.receipts add constraint receipts_status_check
      check (status in ('processing', 'auto_classified', 'confirmed', 'needs_review', 'other_recipient', 'duplicate', 'invalid', 'failed'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'receipts_duplicate_of_fkey') then
    alter table public.receipts add constraint receipts_duplicate_of_fkey foreign key (duplicate_of) references public.receipts(id) on delete set null;
  end if;
end $$;

-- الإيصالات القديمة: نحفظ قيمها كما هي ونعلّمها «قديمة» حتى تُعاد معالجتها وتُعتمد يدويًا
update public.receipts
set legacy = true,
    status = 'needs_review',
    needs_review = true,
    review_reasons = array['legacy_unverified'],
    recipient_name = coalesce(recipient_name, nullif(receiver_name, '')),
    recipient_name_raw = coalesce(recipient_name_raw, nullif(receiver_name, '')),
    amount = coalesce(amount, nullif(amount_numeric, 0)),
    currency_code = coalesce(currency_code, case when currency in ('ر.ي', 'YER') then 'YER' when currency in ('دولار', 'USD', '$') then 'USD' else 'SAR' end),
    transaction_date = coalesce(transaction_date, case when receipt_date ~ '^\d{4}-\d{2}-\d{2}$' then receipt_date::date end),
    transaction_time = coalesce(transaction_time, nullif(receipt_time, '')),
    sender_bank = coalesce(sender_bank, nullif(bank_name, '')),
    received_at = coalesce(received_at, created_at),
    extraction_method = coalesce(extraction_method, 'legacy_v3')
where extraction_version is null and legacy = false and status = 'processing';

alter table public.receipts alter column received_at set default now();

create index if not exists idx_receipts_status on public.receipts (status);
create index if not exists idx_receipts_category on public.receipts (recipient_category);
create index if not exists idx_receipts_tx_at on public.receipts (transaction_at desc);
create index if not exists idx_receipts_received_at on public.receipts (received_at desc);
create index if not exists idx_receipts_dhash on public.receipts (file_dhash) where file_dhash is not null;

-- منع التكرار على مستوى قاعدة البيانات حتى مع وصول رسالتين بالتزامن
create unique index if not exists uq_receipts_sha256_live on public.receipts (file_sha256)
  where file_sha256 is not null and duplicate_of is null and deleted_at is null and status <> 'duplicate';
create unique index if not exists uq_receipts_reference_live on public.receipts (reference_number, coalesce(sender_bank, ''))
  where reference_number is not null and duplicate_of is null and deleted_at is null and status not in ('duplicate', 'invalid');

-- ---------------------------------------------------------------------
-- 3) المستلمون وحساباتهم (قابلة للتعديل من الإعدادات دون تعديل الكود)
-- ---------------------------------------------------------------------
create table if not exists public.recipients (
  key text primary key check (key ~ '^[a-z][a-z0-9_]{1,30}$' and key <> 'other'),
  display_name text not null,
  full_name text,
  full_name_variants text[] not null default '{}',
  aliases text[] not null default '{}',
  bank text,
  notes text,
  allow_alias_only boolean not null default false,
  is_active boolean not null default true,
  sort_order integer not null default 100,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.recipient_accounts (
  id uuid primary key default gen_random_uuid(),
  recipient_key text not null references public.recipients(key) on update cascade on delete cascade,
  kind text not null check (kind in ('iban', 'account', 'masked')),
  value text not null,
  last4 text,
  bank text,
  confirmed boolean not null default true,
  source text not null default 'manual' check (source in ('seed', 'manual', 'learned', 'suggested')),
  note text,
  created_at timestamptz not null default now(),
  created_by text,
  unique (kind, value)
);

insert into public.recipients (key, display_name, aliases, sort_order) values
  ('ghazwa', 'غزوى', array['غزوى', 'غزوة', 'غزوه', 'غزوا', 'عزوه', 'عزوة'], 1),
  ('farah', 'فرح', array['فرح'], 2),
  ('aisha', 'عائشة', array['عائشة', 'عائشه', 'عايشة', 'عايشه'], 3),
  ('nawaf', 'نواف', array['نواف'], 4)
on conflict (key) do nothing;

-- ---------------------------------------------------------------------
-- 4) سجل التصفير لكل مستلم ولكل فترة (12 عدادًا مستقلًا) — بوقت الخادم
-- ---------------------------------------------------------------------
create table if not exists public.period_resets (
  id bigserial primary key,
  recipient_key text not null,
  period text not null check (period in ('day', 'week', 'month')),
  reset_at timestamptz not null default now(),
  created_by text,
  undone_at timestamptz,
  undone_by text,
  note text
);
create index if not exists idx_period_resets_lookup on public.period_resets (recipient_key, period, reset_at desc);

create or replace function public.period_resets_server_time() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    -- وقت الخادم دائمًا (لا نثق بساعة الجهاز)، إلا في ترحيل البيانات القديمة من حساب الخدمة
    if coalesce(new.note, '') <> 'migrated_from_v3' or nullif(public.current_email(), '') is not null then
      new.reset_at := now();
    end if;
    new.created_by := coalesce(nullif(public.current_email(), ''), new.created_by, 'system');
    new.undone_at := null;
  elsif tg_op = 'UPDATE' then
    if new.recipient_key <> old.recipient_key or new.period <> old.period or new.reset_at <> old.reset_at then
      raise exception 'period_resets: only undo is allowed';
    end if;
    if new.undone_at is not null and old.undone_at is null then
      new.undone_at := now();
      new.undone_by := coalesce(nullif(public.current_email(), ''), 'system');
    end if;
  end if;
  return new;
end $$;
drop trigger if exists trg_period_resets_server_time on public.period_resets;
create trigger trg_period_resets_server_time before insert or update on public.period_resets
  for each row execute function public.period_resets_server_time();

-- ترحيل التصفير القديم: الخاص بكل مستلم (whatsapp_auth.recipient_resets) ثم العام (counter_resets)
do $$
declare
  r record;
  k text;
  per text;
begin
  if not exists (select 1 from public.period_resets where note = 'migrated_from_v3') then
    for r in select key, value from jsonb_each_text(coalesce((select data from public.whatsapp_auth where id = 'recipient_resets'), '{}'::jsonb)) loop
      k := split_part(r.key, '_', 1);
      per := case split_part(r.key, '_', 2) when 'daily' then 'day' when 'weekly' then 'week' when 'monthly' then 'month' end;
      if k in ('ghazwa', 'farah', 'aisha', 'nawaf') and per is not null and r.value ~ '^\d{4}-' then
        insert into public.period_resets (recipient_key, period, reset_at, created_by, note) values (k, per, r.value::timestamptz, 'v3', 'migrated_from_v3');
      end if;
    end loop;
    for r in select period_key, reset_at from public.counter_resets loop
      per := case r.period_key when 'daily' then 'day' when 'weekly' then 'week' when 'monthly' then 'month' end;
      foreach k in array array['ghazwa', 'farah', 'aisha', 'nawaf'] loop
        if not exists (select 1 from public.period_resets where recipient_key = k and period = per and note = 'migrated_from_v3') then
          insert into public.period_resets (recipient_key, period, reset_at, created_by, note) values (k, per, r.reset_at, 'v3', 'migrated_from_v3');
        end if;
      end loop;
    end loop;
  end if;
end $$;

-- ---------------------------------------------------------------------
-- 5) الإعدادات، سجل العمليات، حالة النظام، طابور المهام، قفل الجامع
-- ---------------------------------------------------------------------
create table if not exists public.app_settings (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now(),
  updated_by text
);
insert into public.app_settings (key, value) values
  ('timezone', '"Asia/Riyadh"'),
  ('week_start', '0'),
  ('vision_enabled', 'false'),
  ('late_receipt_policy', '"transaction_date"'),
  ('alerts', '{"sound": false, "browser": false}')
on conflict (key) do nothing;

create table if not exists public.audit_log (
  id bigserial primary key,
  at timestamptz not null default now(),
  actor text,
  action text not null,
  entity text,
  entity_id text,
  details jsonb
);
create index if not exists idx_audit_at on public.audit_log (at desc);

create table if not exists public.system_status (
  id text primary key,
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

create table if not exists public.ingest_jobs (
  id bigserial primary key,
  job_key text not null unique,
  job_type text not null default 'ingest' check (job_type in ('ingest', 'reprocess')),
  status text not null default 'pending' check (status in ('pending', 'processing', 'done', 'failed', 'dead')),
  attempts integer not null default 0,
  max_attempts integer not null default 6,
  next_attempt_at timestamptz not null default now(),
  locked_at timestamptz,
  locked_by text,
  last_error text,
  payload jsonb not null default '{}'::jsonb,
  receipt_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists idx_jobs_due on public.ingest_jobs (status, next_attempt_at);

create table if not exists public.collector_lease (
  id text primary key,
  holder text not null,
  acquired_at timestamptz not null default now(),
  expires_at timestamptz not null
);

-- محاولة ذرية لحجز القفل: تنجح إذا كان القفل منتهيًا أو مملوكًا لنفس الجهة
create or replace function public.acquire_collector_lease(p_id text, p_holder text, p_ttl_seconds integer)
returns boolean language plpgsql security definer set search_path = public as $$
declare ok boolean;
begin
  insert into public.collector_lease (id, holder, acquired_at, expires_at)
  values (p_id, p_holder, now(), now() + make_interval(secs => p_ttl_seconds))
  on conflict (id) do update
    set holder = excluded.holder,
        acquired_at = case when public.collector_lease.holder = excluded.holder then public.collector_lease.acquired_at else now() end,
        expires_at = excluded.expires_at
    where public.collector_lease.holder = excluded.holder or public.collector_lease.expires_at < now();
  select holder = p_holder into ok from public.collector_lease where id = p_id;
  return coalesce(ok, false);
end $$;
revoke all on function public.acquire_collector_lease(text, text, integer) from public, anon, authenticated;

create or replace function public.release_collector_lease(p_id text, p_holder text)
returns void language sql security definer set search_path = public as $$
  update public.collector_lease set expires_at = now() where id = p_id and holder = p_holder;
$$;
revoke all on function public.release_collector_lease(text, text) from public, anon, authenticated;

-- حجز مهمة واحدة مستحقة بشكل ذري (FOR UPDATE SKIP LOCKED)
create or replace function public.claim_ingest_job(p_worker text)
returns setof public.ingest_jobs language plpgsql security definer set search_path = public as $$
begin
  -- المهام العالقة أكثر من 10 دقائق (توقف الخادم أثناء المعالجة) تعود للطابور
  update public.ingest_jobs set status = 'pending', locked_at = null, locked_by = null
  where status = 'processing' and locked_at < now() - interval '10 minutes';
  return query
  update public.ingest_jobs j set status = 'processing', locked_at = now(), locked_by = p_worker, attempts = j.attempts + 1, updated_at = now()
  where j.id = (
    select id from public.ingest_jobs
    where status in ('pending', 'failed') and next_attempt_at <= now() and attempts < max_attempts
    order by next_attempt_at asc, id asc
    limit 1
    for update skip locked
  )
  returning j.*;
end $$;
revoke all on function public.claim_ingest_job(text) from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- 6) سجل التعديلات اليدوية تلقائيًا (أي تعديل من مستخدم مسجل يُسجَّل)
-- ---------------------------------------------------------------------
create or replace function public.audit_changes() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  actor text := nullif(public.current_email(), '');
  diff jsonb := '{}'::jsonb;
  k text;
  oldj jsonb;
  newj jsonb;
begin
  if actor is null then
    return coalesce(new, old); -- تغييرات الخادم (service role) لا تُسجل هنا
  end if;
  if tg_op = 'UPDATE' then
    oldj := to_jsonb(old);
    newj := to_jsonb(new);
    for k in select jsonb_object_keys(newj) loop
      if k not in ('updated_at', 'raw_extraction', 'proposed_extraction', 'amount_minor') and (oldj -> k) is distinct from (newj -> k) then
        diff := diff || jsonb_build_object(k, jsonb_build_object('from', oldj -> k, 'to', newj -> k));
      end if;
    end loop;
    if diff = '{}'::jsonb then return new; end if;
    insert into public.audit_log (actor, action, entity, entity_id, details) values (actor, 'update', tg_table_name, coalesce(newj ->> 'id', newj ->> 'key'), diff);
    return new;
  elsif tg_op = 'INSERT' then
    insert into public.audit_log (actor, action, entity, entity_id, details) values (actor, 'insert', tg_table_name, coalesce(to_jsonb(new) ->> 'id', to_jsonb(new) ->> 'key'), to_jsonb(new) - 'raw_extraction');
    return new;
  else
    insert into public.audit_log (actor, action, entity, entity_id, details) values (actor, 'delete', tg_table_name, coalesce(to_jsonb(old) ->> 'id', to_jsonb(old) ->> 'key'), to_jsonb(old) - 'raw_extraction');
    return old;
  end if;
end $$;

drop trigger if exists trg_audit_receipts on public.receipts;
create trigger trg_audit_receipts after update on public.receipts for each row execute function public.audit_changes();
drop trigger if exists trg_audit_recipients on public.recipients;
create trigger trg_audit_recipients after insert or update or delete on public.recipients for each row execute function public.audit_changes();
drop trigger if exists trg_audit_recipient_accounts on public.recipient_accounts;
create trigger trg_audit_recipient_accounts after insert or update or delete on public.recipient_accounts for each row execute function public.audit_changes();
drop trigger if exists trg_audit_period_resets on public.period_resets;
create trigger trg_audit_period_resets after insert or update on public.period_resets for each row execute function public.audit_changes();
drop trigger if exists trg_audit_settings on public.app_settings;
create trigger trg_audit_settings after insert or update on public.app_settings for each row execute function public.audit_changes();

-- حماية الحقول التي لا يحق للواجهة تعديلها مباشرة + تحديث updated_at
create or replace function public.receipts_guard() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  new.updated_at := now();
  if nullif(public.current_email(), '') is not null then
    new.id := old.id;
    new.message_id := old.message_id;
    new.file_path := old.file_path;
    new.file_sha256 := old.file_sha256;
    new.raw_extraction := old.raw_extraction;
    new.received_at := old.received_at;
    new.created_at := old.created_at;
    if new.deleted_at is not null and old.deleted_at is null then
      new.deleted_at := now();
      new.deleted_by := public.current_email();
    end if;
  end if;
  return new;
end $$;
drop trigger if exists trg_receipts_guard on public.receipts;
create trigger trg_receipts_guard before update on public.receipts for each row execute function public.receipts_guard();

-- ---------------------------------------------------------------------
-- 7) سياسات RLS: إزالة السياسات العامة غير الآمنة، والسماح للمشرفين فقط
-- ---------------------------------------------------------------------
alter table public.receipts enable row level security;
alter table public.counter_resets enable row level security;
alter table public.whatsapp_auth enable row level security;
alter table public.recipients enable row level security;
alter table public.recipient_accounts enable row level security;
alter table public.period_resets enable row level security;
alter table public.app_settings enable row level security;
alter table public.audit_log enable row level security;
alter table public.system_status enable row level security;
alter table public.ingest_jobs enable row level security;
alter table public.collector_lease enable row level security;

drop policy if exists "allow_all_receipts" on public.receipts;
drop policy if exists "allow_all_counter_resets" on public.counter_resets;

drop policy if exists receipts_admin_select on public.receipts;
create policy receipts_admin_select on public.receipts for select to authenticated using (public.is_admin());
drop policy if exists receipts_admin_update on public.receipts;
create policy receipts_admin_update on public.receipts for update to authenticated using (public.is_admin()) with check (public.is_admin());

drop policy if exists counter_resets_admin_select on public.counter_resets;
create policy counter_resets_admin_select on public.counter_resets for select to authenticated using (public.is_admin());

drop policy if exists recipients_admin_all on public.recipients;
create policy recipients_admin_all on public.recipients for all to authenticated using (public.is_admin()) with check (public.is_admin());
drop policy if exists recipient_accounts_admin_all on public.recipient_accounts;
create policy recipient_accounts_admin_all on public.recipient_accounts for all to authenticated using (public.is_admin()) with check (public.is_admin());

drop policy if exists period_resets_admin_select on public.period_resets;
create policy period_resets_admin_select on public.period_resets for select to authenticated using (public.is_admin());
drop policy if exists period_resets_admin_insert on public.period_resets;
create policy period_resets_admin_insert on public.period_resets for insert to authenticated with check (public.is_admin());
drop policy if exists period_resets_admin_update on public.period_resets;
create policy period_resets_admin_update on public.period_resets for update to authenticated using (public.is_admin()) with check (public.is_admin());

drop policy if exists app_settings_admin_all on public.app_settings;
create policy app_settings_admin_all on public.app_settings for all to authenticated using (public.is_admin()) with check (public.is_admin());

drop policy if exists audit_log_admin_select on public.audit_log;
create policy audit_log_admin_select on public.audit_log for select to authenticated using (public.is_admin());
drop policy if exists system_status_admin_select on public.system_status;
create policy system_status_admin_select on public.system_status for select to authenticated using (public.is_admin());
drop policy if exists ingest_jobs_admin_select on public.ingest_jobs;
create policy ingest_jobs_admin_select on public.ingest_jobs for select to authenticated using (public.is_admin());
-- whatsapp_auth و collector_lease: لا سياسات = لا وصول إطلاقًا من الواجهة (فقط service role)

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on public.whatsapp_auth from anon, authenticated';
    execute 'revoke all on public.collector_lease from anon, authenticated';
    execute 'revoke insert, delete on public.receipts from anon, authenticated';
    execute 'revoke all on public.receipts from anon';
    execute 'revoke all on public.counter_resets from anon';
  end if;
end $$;

-- ---------------------------------------------------------------------
-- 8) التخزين: تحويل receipts-media إلى خاص (الملفات الحالية تبقى كما هي)
-- ---------------------------------------------------------------------
update storage.buckets set public = false where id = 'receipts-media';
drop policy if exists "public_read_receipts_media" on storage.objects;
drop policy if exists "service_insert_receipts_media" on storage.objects;
drop policy if exists receipts_media_admin_read on storage.objects;
create policy receipts_media_admin_read on storage.objects for select to authenticated
  using (bucket_id = 'receipts-media' and public.is_admin());

-- ---------------------------------------------------------------------
-- 9) التحديث الفوري (Realtime) — يحترم RLS
-- ---------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['receipts', 'period_resets', 'recipients', 'recipient_accounts', 'app_settings', 'system_status', 'ingest_jobs'] loop
    if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;

insert into public.audit_log (actor, action, entity, details) values ('migration', 'migrate', 'schema', '{"version": "v4.0.0"}');

commit;
