-- ============================================================
-- 1. جدول الإيصالات (receipts)
-- ============================================================
create table if not exists public.receipts (
  id uuid primary key default gen_random_uuid(),
  message_id text unique,
  receipt_type text not null check (receipt_type in ('image', 'pdf', 'text')),
  sender_name text default '',
  receiver_name text default '',
  amount_numeric numeric(14, 2) default 0,
  currency text default 'ر.س',
  amount_display text default '',
  receipt_date text default '',
  receipt_time text default '',
  bank_name text default '',
  raw_text text default '',
  file_url text default '',
  file_path text default '',
  created_at timestamptz not null default now()
);

create index if not exists idx_receipts_created_at on public.receipts (created_at desc);
create index if not exists idx_receipts_bank_name on public.receipts (bank_name);

-- ============================================================
-- 2. جدول تصفير العدادات (يومي / أسبوعي / شهري)
-- ============================================================
create table if not exists public.counter_resets (
  period_key text primary key check (period_key in ('daily', 'weekly', 'monthly')),
  reset_at timestamptz not null default now()
);

-- ============================================================
-- 3. تفعيل التحديث الفوري (Realtime) للجدولين
-- ============================================================
alter publication supabase_realtime add table public.receipts;
alter publication supabase_realtime add table public.counter_resets;

-- ============================================================
-- 4. سياسات الوصول (RLS) للوحة التحكم
-- ============================================================
alter table public.receipts enable row level security;
alter table public.counter_resets enable row level security;

create policy "allow_all_receipts" on public.receipts
  for all using (true) with check (true);

create policy "allow_all_counter_resets" on public.counter_resets
  for all using (true) with check (true);

-- ============================================================
-- 5. مجلد التخزين لصور وملفات PDF الإيصالات (receipts-media)
-- ============================================================
insert into storage.buckets (id, name, public)
values ('receipts-media', 'receipts-media', true)
on conflict (id) do nothing;

create policy "public_read_receipts_media" on storage.objects
  for select using (bucket_id = 'receipts-media');

create policy "service_insert_receipts_media" on storage.objects
  for insert with check (bucket_id = 'receipts-media');

-- 6. جدول حفظ جلسة واتساب لبقاء الاتصال بعد إعادة تشغيل Render
create table if not exists public.whatsapp_auth (
  id text primary key,
  data jsonb not null,
  updated_at timestamptz not null default now()
);
alter table public.whatsapp_auth enable row level security;
