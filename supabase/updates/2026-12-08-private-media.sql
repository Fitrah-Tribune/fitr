-- FITRAH TRIBUNE — PRIVATE PICTURES AND VIDEOS, 8 Dec 2026
-- Run once in the Supabase SQL editor, right AFTER the new schema.sql
-- (which makes the media and video buckets private). Safe to run again.
-- Old records link to the public bucket address, which stops working once
-- the bucket is private; this points them at the site's /m/ address,
-- which checks who is looking.
update public.fitr_records
set data = regexp_replace(data::text,
             'https://[a-z0-9]+\.supabase\.co/storage/v1/object/public/(media|video)/', '/m/\1/', 'g')::jsonb,
    updated_at = updated_at
where data::text ~ 'https://[a-z0-9]+\.supabase\.co/storage/v1/object/public/(media|video)/';

select coll, count(*) as records_still_on_old_links from public.fitr_records
where data::text ~ 'storage/v1/object/public/(media|video)/' group by coll;
