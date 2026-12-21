-- One-off update, run ONCE when the held update (PR 48) is released.
-- From 21 Dec 2026 paragraphs have no gap of their own: writers separate
-- them with a typed blank line (Ammar). Stories, forum posts and bios
-- written before that were spaced by the old gap, so this puts one blank
-- line (<p><br></p>) between every two paragraphs that touch. Several
-- blank lines in a row are shown as one, so running it twice does no harm.
update public.fitr_records
   set data = jsonb_set(data, '{body}', to_jsonb(regexp_replace(data->>'body', '</p>(\s*)<p([\s>])', '</p><p><br></p><p\2', 'g'))),
       updated_at = now()
 where coll in ('articles', 'threads', 'drafts', 'reviews') and data ? 'body' and data->>'body' ~ '</p>\s*<p[\s>]';
-- Drafts and stories in the checks keep their text under fields.body.
update public.fitr_records
   set data = jsonb_set(data, '{fields,body}', to_jsonb(regexp_replace(data->'fields'->>'body', '</p>(\s*)<p([\s>])', '</p><p><br></p><p\2', 'g'))),
       updated_at = now()
 where coll in ('drafts', 'reviews') and data->'fields'->>'body' ~ '</p>\s*<p[\s>]';
update public.fitr_records
   set data = jsonb_set(data, '{bio}', to_jsonb(regexp_replace(data->>'bio', '</p>(\s*)<p([\s>])', '</p><p><br></p><p\2', 'g'))),
       updated_at = now()
 where coll = 'tribunees' and data->>'bio' ~ '</p>\s*<p[\s>]';
