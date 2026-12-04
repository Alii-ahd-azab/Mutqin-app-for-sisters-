-- Mutqin for Sisters: schedule of the automatic initial elimination (pg_cron + pg_net → Edge Function).
--
-- Every 15 minutes (UTC) pg_cron asks the auto-eliminations Edge Function to run. The function itself
-- decides the program date (05:00 Africa/Cairo, daylight saving included), evaluates each member once per
-- program date (the first run after 05:00 — 02:00 or 03:00 UTC) and is idempotent, so frequent runs only
-- add reliability: a failed run is retried 15 minutes later, and nobody needs the website open.
--
-- Nothing secret is stored in this file or in the job: the URL and the shared secret are read from Vault
-- at run time. BEFORE applying this migration, in the production project:
--   1. supabase secrets set AUTO_ELIMINATION_CRON_SECRET=<random 48+ chars>        (Edge Function)
--   2. select vault.create_secret('https://<project-ref>.supabase.co/functions/v1/auto-eliminations',
--                                 'mutqin_auto_elimination_url');
--      select vault.create_secret('<the same random value>', 'mutqin_auto_elimination_secret');
--   3. deploy the auto-eliminations Edge Function (verify_jwt = false; it checks the secret itself).
-- The rule stays OFF until a master admin enables it (public.auto_elimination_config.enabled); the
-- kill switch is that same flag, or `select cron.unschedule('mutqin-auto-elimination')`.
--
-- Where pg_cron / pg_net are not available (local test databases) this migration does nothing.

do $$
begin
  if not exists (select 1 from pg_available_extensions where name = 'pg_cron')
     or not exists (select 1 from pg_available_extensions where name = 'pg_net') then
    raise notice 'pg_cron / pg_net not available: automatic-elimination schedule not created';
    return;
  end if;

  create extension if not exists pg_cron;
  create extension if not exists pg_net;

  -- Re-running the migration replaces the job instead of duplicating it.
  if exists (select 1 from cron.job where jobname = 'mutqin-auto-elimination') then
    perform cron.unschedule('mutqin-auto-elimination');
  end if;

  perform cron.schedule(
    'mutqin-auto-elimination',
    '*/15 * * * *',
    $job$
      select net.http_post(
        url := (select decrypted_secret from vault.decrypted_secrets where name = 'mutqin_auto_elimination_url'),
        headers := jsonb_build_object(
          'Content-Type', 'application/json',
          'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'mutqin_auto_elimination_secret')
        ),
        body := '{}'::jsonb,
        timeout_milliseconds := 55000
      )
      where exists (select 1 from vault.decrypted_secrets where name = 'mutqin_auto_elimination_url')
    $job$
  );
end;
$$;
