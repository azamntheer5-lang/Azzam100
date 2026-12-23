-- =====================================================================
-- v5: المرسل والمستلم لكل شخص، المدير المالي، المختصون، وملاحظات الردود في واتساب
-- ترحيل إضافي فقط: لا حذف لأي جدول أو عمود أو صف. آمن للتشغيل أكثر من مرة.
-- التراجع: 002_people_notes_rollback.sql (يحذف ما أضافه هذا الملف فقط)
-- =====================================================================

-- 1) الإيصال: من أرسله من الفريق، والملاحظة والغرض
alter table public.receipts
  add column if not exists sender_category text,          -- مفتاح الشخص المسجل الذي أرسل الحوالة (أدلة قوية فقط)
  add column if not exists note text,                     -- آخر ملاحظة (رد في المجموعة، تعليق الصورة، أو يدوي)
  add column if not exists note_source text,              -- reply | caption | manual
  add column if not exists note_at timestamptz,
  add column if not exists note_history jsonb not null default '[]'::jsonb,
  add column if not exists purpose text;                  -- rent | grocery | electricity | water | telecom | transport | salary | specialist | other

create index if not exists idx_receipts_sender_category on public.receipts (sender_category);

-- 2) دور الشخص: عضو في الفريق أو مدير مالي (له تفصيل المرسَل إلى المختصين وغيرهم)
alter table public.recipients
  add column if not exists role text not null default 'member';
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'recipients_role_check') then
    alter table public.recipients add constraint recipients_role_check check (role in ('member', 'manager'));
  end if;
end $$;

-- المدير المالي (الاسم الكامل ورقم الحساب يُضافان من الإعدادات أو من seed خاص — لا بيانات شخصية هنا)
insert into public.recipients (key, display_name, aliases, sort_order, role)
values ('alaa', 'علاء', array['علاء', 'علا'], 5, 'manager')
on conflict (key) do update set role = 'manager';

-- 3) الجهات المستلمة من خارج الفريق (المختصون، المصروفات...) — تصنيف يدوي يتقدم على الاستنتاج
create table if not exists public.payees (
  key text primary key,                     -- هوية الجهة: iban:… أو acct:… أو name:…
  display_name text,
  kind text not null default 'specialist' check (kind in ('specialist', 'expense', 'team', 'other')),
  purpose text,
  notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  updated_by text
);

-- 4) ملاحظات الردود في مجموعة الإيصالات (تُحفظ حتى لو وصل الرد قبل انتهاء تفريغ الإيصال)
create table if not exists public.receipt_notes (
  id bigserial primary key,
  message_id text unique,                   -- معرف رسالة الرد نفسها (يمنع التكرار)
  quoted_message_id text not null,          -- معرف رسالة الإيصال المردود عليها
  text text not null,
  source text not null default 'reply' check (source in ('reply', 'caption', 'manual')),
  purpose text,
  wa_timestamp timestamptz,
  participant_hash text,
  receipt_id uuid references public.receipts(id) on delete set null,
  applied_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists idx_receipt_notes_quoted on public.receipt_notes (quoted_message_id) where applied_at is null;

-- 5) الصلاحيات: نفس وضع اللوحة الحالي (دخول مباشر بلا حساب مشرف بطلب المالك).
--    عند تفعيل REQUIRE_AUTH لاحقًا تُستبدل بسياسات is_admin() مثل بقية الجداول.
alter table public.payees enable row level security;
alter table public.receipt_notes enable row level security;
drop policy if exists payees_dashboard_all on public.payees;
create policy payees_dashboard_all on public.payees for all to anon, authenticated using (true) with check (true);
drop policy if exists receipt_notes_dashboard_read on public.receipt_notes;
create policy receipt_notes_dashboard_read on public.receipt_notes for select to anon, authenticated using (true);
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'grant select, insert, update on public.payees to anon, authenticated';
    execute 'grant select on public.receipt_notes to anon, authenticated';
  end if;
end $$;

-- سجل التعديلات اليدوية للجهات
drop trigger if exists trg_audit_payees on public.payees;
create trigger trg_audit_payees after insert or update or delete on public.payees
  for each row execute function public.audit_changes();

-- 6) التحديث الفوري للوحة
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'payees') then
      execute 'alter publication supabase_realtime add table public.payees';
    end if;
  end if;
end $$;

-- 7) طابور المهام: نوع جديد لإعادة تصنيف المرسل دون إعادة التفريغ
do $$
begin
  if exists (select 1 from pg_constraint where conname = 'ingest_jobs_job_type_check') then
    alter table public.ingest_jobs drop constraint ingest_jobs_job_type_check;
  end if;
  alter table public.ingest_jobs add constraint ingest_jobs_job_type_check check (job_type in ('ingest', 'reprocess', 'note'));
end $$;

notify pgrst, 'reload schema';
