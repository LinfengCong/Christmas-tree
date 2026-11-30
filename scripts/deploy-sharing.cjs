const { execFileSync } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Pass the official CLI executable path explicitly; no shell or secret arguments.
const [cli, projectRef] = process.argv.slice(2);
if (!cli || !/^[a-z]{20}$/.test(projectRef || "")) {
  throw new Error("Usage: node scripts/deploy-sharing.cjs <supabase executable> <project ref>");
}
const project = path.resolve(__dirname, "..");
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "christmas-deploy-"));
function command(args) {
  return execFileSync(cli, [...args, "--workdir", project, "--yes", "--output-format", "text"], { cwd: project, stdio: ["ignore", "pipe", "pipe"], timeout: 300000 }).toString();
}
async function deploy() {
try {
  console.log("Applying album database migration...");
  const migrationFile = path.join(temporary, "migration.sql");
  const migration = fs.readFileSync(path.join(project, "supabase/migrations/20261130000100_albums.sql"), "utf8");
  fs.writeFileSync(migrationFile, `begin;
    create schema if not exists supabase_migrations;
    create table if not exists supabase_migrations.schema_migrations(version text primary key, statements text[], name text);
    do $migration$ begin
      if not exists(select 1 from supabase_migrations.schema_migrations where version='20261130000100') then
        ${migration}
        insert into supabase_migrations.schema_migrations(version,name) values('20261130000100','albums');
      end if;
    end; $migration$;
    commit;`, { mode: 0o600 });
  command(["db", "query", "--remote=" + projectRef, "--file", migrationFile]);
  const secret = randomBytes(32).toString("hex");
  const secretFile = path.join(temporary, "function.env");
  fs.writeFileSync(secretFile, `ALLOWED_ORIGINS=https://linfengcong.github.io,http://127.0.0.1:5173\nCLEANUP_SECRET=${secret}\n`, { mode: 0o600 });
  console.log("Installing function configuration...");
  command(["secrets", "set", "--remote=" + projectRef, "--env-file", secretFile]);
  console.log("Deploying album function...");
  command(["functions", "deploy", "albums", "--remote=" + projectRef, "--use-api"]);
  const setupFile = path.join(temporary, "cleanup.sql");
  const endpoint = `https://${projectRef}.supabase.co/functions/v1/albums/cleanup`;
  const vault = `do $$ declare current_id uuid; begin
    select id into current_id from vault.secrets where name='album_cleanup_url';
    if current_id is null then perform vault.create_secret('${endpoint}','album_cleanup_url');
    else perform vault.update_secret(current_id,'${endpoint}'); end if;
    select id into current_id from vault.secrets where name='album_cleanup_secret';
    if current_id is null then perform vault.create_secret('${secret}','album_cleanup_secret');
    else perform vault.update_secret(current_id,'${secret}'); end if;
  end; $$;\n`;
  fs.writeFileSync(setupFile, vault + fs.readFileSync(path.join(project, "supabase/cleanup-cron.sql"), "utf8"), { mode: 0o600 });
  console.log("Scheduling draft cleanup...");
  command(["db", "query", "--remote=" + projectRef, "--file", setupFile]);
  const check = await fetch(endpoint, { method: "POST", headers: { "X-Cleanup-Secret": secret }, signal: AbortSignal.timeout(60000) });
  if (!check.ok || !Number.isInteger((await check.json()).removed)) throw new Error("Cleanup verification failed");
  console.log("Backend deployment complete. Frontend publication remains a separate step.");
} catch (error) {
  // CLI errors can contain queries with Vault secrets; never print raw stderr here.
  console.error("Deployment failed at the last reported step. Check the project status before retrying.");
  process.exitCode = 1;
} finally {
  fs.rmSync(temporary, { recursive: true, force: true });
}
}
deploy();
