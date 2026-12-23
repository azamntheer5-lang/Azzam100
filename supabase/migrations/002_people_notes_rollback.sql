-- تراجع عن 002_people_notes.sql: يحذف فقط ما أضافه ذلك الملف.
-- تحذير: يفقد الملاحظات وتصنيف المرسل وتصنيف الجهات. الإيصالات وبقية البيانات لا تُمس.
begin;
drop trigger if exists trg_audit_payees on public.payees;
drop table if exists public.receipt_notes;
drop table if exists public.payees;
alter table public.ingest_jobs drop constraint if exists ingest_jobs_job_type_check;
alter table public.ingest_jobs add constraint ingest_jobs_job_type_check check (job_type in ('ingest', 'reprocess'));
-- «علاء» يبقى صفًا عاديًا في recipients (لا نحذف بيانات المستلمين)
alter table public.recipients drop constraint if exists recipients_role_check;
alter table public.recipients drop column if exists role;
drop index if exists public.idx_receipts_sender_category;
alter table public.receipts
  drop column if exists sender_category,
  drop column if exists note,
  drop column if exists note_source,
  drop column if exists note_at,
  drop column if exists note_history,
  drop column if exists purpose;
commit;
notify pgrst, 'reload schema';
