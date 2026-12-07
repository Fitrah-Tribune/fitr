-- One-off update, 3 Dec 2026: the supervisor called "Principal" is the
-- Mudir (Ammar). Renames the title on the What's new entry about
-- supervisor accounts. The real supervisor rows in the allowlist come from
-- people.sql: set their "title" to "Mudir" there. Safe to run twice.

update public.fitr_records
   set data = jsonb_set(data, '{body}', to_jsonb(replace(data->>'body', 'The Principal', 'The Mudir'))), updated_at = now()
 where coll = 'changes' and id = 'chg-2026-11-19-supervisors'
   and data->>'body' like '%The Principal%';

update public.fitr_records
   set data = jsonb_set(data, '{title}', '"Mudir"'), updated_at = now()
 where coll = 'allowlist' and data->>'supervisor' = 'true' and data->>'title' = 'Principal';
