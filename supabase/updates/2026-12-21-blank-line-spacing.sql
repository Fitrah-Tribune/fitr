-- One-off update, run ONCE when the held update (PR 48) is released.
-- From 21 Dec 2026 paragraphs have no gap of their own: writers separate
-- them with a typed blank line (Ammar). Stories, forum posts and bios
-- written before that were spaced by the old gap, so this puts one blank
-- line (<p><br></p>) between every two paragraphs that touch, then folds
-- any run of blank lines back into one, so running it twice changes
-- nothing. updated_at is left alone (the checks list sorts by it).
create or replace function pg_temp.fitr_blank_lines(t text) returns text language sql immutable as $$
  select regexp_replace(
           regexp_replace(t, '</p>(\s*)<p([\s>])', '</p><p><br></p><p\2', 'g'),
           '(<p><br></p>\s*){2,}', '<p><br></p>', 'g')
$$;
update public.fitr_records
   set data = jsonb_set(data, '{body}', to_jsonb(pg_temp.fitr_blank_lines(data->>'body')))
 where coll in ('articles', 'threads') and data->>'body' ~ '</p>\s*<p[\s>]';
-- Drafts and stories in the checks keep their text under fields.body.
update public.fitr_records
   set data = jsonb_set(data, '{fields,body}', to_jsonb(pg_temp.fitr_blank_lines(data->'fields'->>'body')))
 where coll in ('drafts', 'reviews') and data->'fields'->>'body' ~ '</p>\s*<p[\s>]';
update public.fitr_records
   set data = jsonb_set(data, '{bio}', to_jsonb(pg_temp.fitr_blank_lines(data->>'bio')))
 where coll = 'tribunees' and data->>'bio' ~ '</p>\s*<p[\s>]';
