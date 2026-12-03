# Database setup

Create a Supabase Free project and leave the Data API disabled. NewsPull uses PostgreSQL directly through Cloudflare Hyperdrive. Its tables, indexes and functions belong to the private `newspull` schema.

Configure a private libpq service named `newspull_admin` for the schema owner, with `sslmode=verify-full` and the project CA. Use the direct connection from the project's Connect panel or its session pooler for IPv4. For the Node backup tools, set `NEWSPULL_DATABASE_URL` in the operator's environment and set `NODE_EXTRA_CA_CERTS` to the project's CA file. [Supabase connections](https://supabase.com/docs/guides/database/connecting-to-postgres)

Initialize an empty database once, in one transaction.

```sh
PGSERVICE=newspull_admin psql -X --set=ON_ERROR_STOP=1 --single-transaction \
  --file=supabase/migrations/20261203000000_newspull.sql
```

Create the login used by the three Workers in this project's SQL session. Set its password with the interactive psql `\password newspull_worker` prompt. Connect one uncached Cloudflare Hyperdrive configuration to the Supabase direct endpoint using this login. Attach it as `HYPERDRIVE` on all three Workers. Follow the [Worker database connection procedure](./reader.md#database-connection). Keep the admin login in the operations environment.

```sql
CREATE ROLE newspull_worker LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
GRANT USAGE ON SCHEMA newspull TO newspull_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA newspull TO newspull_worker;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA newspull TO newspull_worker;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA newspull TO newspull_worker;

SELECT rolname, has_schema_privilege(rolname, 'newspull', 'USAGE') AS can_use_reader
FROM pg_roles WHERE rolname IN ('anon', 'authenticated', 'service_role', 'newspull_worker');
```

Only the dedicated Worker login should return true among these four roles.
