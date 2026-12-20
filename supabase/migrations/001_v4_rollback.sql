-- =====================================================================
--  تراجع آمن عن الترحيل 001_v4_upgrade.sql  (لا يحذف أي بيانات)
--  الاستخدام: فقط إذا أردت العودة للنسخة السابقة (v3) من الواجهة والخادم.
--
--  ما يفعله:
--    - يعيد سياسات الوصول المفتوحة القديمة كما كانت في v3 (تحذير: غير آمنة،
--      أي شخص يملك المفتاح العام يقرأ ويعدّل الإيصالات — هذا هو وضع v3 الأصلي).
--    - يعيد مجلد receipts-media عامًا كما كان.
--    - يزيل المشغلات (الحماية والتدقيق) والفهارس الفريدة الجديدة حتى لا تعيق كود v3.
--  ما لا يفعله (عمدًا):
--    - لا يحذف الأعمدة أو الجداول الجديدة ولا مخطط backup_v3 ولا سجل التدقيق.
--      كود v3 يتجاهل الأعمدة الإضافية، وتبقى البيانات متاحة للعودة إلى v4 لاحقًا.
--    - لا يلمس جلسة واتساب (whatsapp_auth).
--  بعد تنفيذه: أعد نشر الواجهة والخادم من الوسم backup/pre-v4-main.
-- =====================================================================
begin;

-- 1) المشغلات التي أضافها v4 على الجداول القديمة
drop trigger if exists trg_receipts_guard on public.receipts;
drop trigger if exists trg_audit_receipts on public.receipts;

-- 2) الفهارس الفريدة الجديدة (قد ترفض إدخالات v3 المكررة)
drop index if exists public.uq_receipts_sha256_live;
drop index if exists public.uq_receipts_reference_live;

-- 3) سياسات v3 المفتوحة على الإيصالات والتصفير
drop policy if exists receipts_admin_select on public.receipts;
drop policy if exists receipts_admin_update on public.receipts;
drop policy if exists counter_resets_admin_select on public.counter_resets;
drop policy if exists "allow_all_receipts" on public.receipts;
drop policy if exists "allow_all_counter_resets" on public.counter_resets;
create policy "allow_all_receipts" on public.receipts for all using (true) with check (true);
create policy "allow_all_counter_resets" on public.counter_resets for all using (true) with check (true);

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'grant select, insert, update, delete on public.receipts to anon, authenticated';
    execute 'grant select, insert, update, delete on public.counter_resets to anon, authenticated';
  end if;
end $$;

-- 4) التخزين: إعادته عامًا كما في v3
update storage.buckets set public = true where id = 'receipts-media';
drop policy if exists receipts_media_admin_read on storage.objects;
drop policy if exists "public_read_receipts_media" on storage.objects;
drop policy if exists "service_insert_receipts_media" on storage.objects;
create policy "public_read_receipts_media" on storage.objects for select using (bucket_id = 'receipts-media');
create policy "service_insert_receipts_media" on storage.objects for insert with check (bucket_id = 'receipts-media');

-- 5) إيقاف أي خادم v4 ما زال يعمل عن أخذ القيادة
delete from public.collector_lease;

insert into public.audit_log (actor, action, entity, details) values ('migration', 'rollback', 'schema', '{"to": "v3"}');

commit;
