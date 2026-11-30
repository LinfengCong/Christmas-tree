-- Run once after setting album_cleanup_url and album_cleanup_secret in Vault.
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;
select cron.schedule('christmas-album-draft-cleanup', '*/5 * * * *', $cron$
  select net.http_post(
    url := endpoint.decrypted_secret,
    headers := jsonb_build_object('Content-Type', 'application/json', 'X-Cleanup-Secret', credential.decrypted_secret),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  )
  from vault.decrypted_secrets endpoint cross join vault.decrypted_secrets credential
  where endpoint.name = 'album_cleanup_url' and credential.name = 'album_cleanup_secret';
$cron$);
