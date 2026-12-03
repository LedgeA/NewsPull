# Reader backup and recovery

## Encrypted PostgreSQL archive

The durable archive retains tracked sources, article identities and timestamps, published stories, editions, source links, published opinions and quotations, evidence positions, reading state, Research metadata and identifiers, and matching metadata for published editorial groups. An explicit column allowlist excludes source bodies, staged inputs, private comparison excerpts, credentials, sessions, unpublished editorial work, refresh runs, jobs, lease tokens and quotas.

Install the locked repository dependencies, Node 24 and GnuPG. Import and verify the backup recipient's full public key fingerprint. Load the operations connection in `NEWSPULL_DATABASE_URL` using the [PostgreSQL setup](./database.md). The export uses a consistent, read-only PostgreSQL transaction, so the reader and collectors can remain online. On Free projects keep your own encrypted copies outside the project and keep the decryption key separately. [Supabase database backups](https://supabase.com/docs/guides/platform/backups)

```sh
node ops/reader/backup.mjs export \
  "$BACKUP_DIR/newspull-$(date -u +%Y%m%dT%H%M%SZ).jsonl.gpg" "$BACKUP_KEY_FINGERPRINT"
```

Use a trusted local machine and a private `TMPDIR` on an encrypted filesystem for the temporary plaintext of the retained archive. The output directory must support hard links. The script publishes the encrypted file only after GPG succeeds and refuses to overwrite existing archives. Store the checkout revision with the archive. Record and test the recovery key independently.

## Restore to an empty PostgreSQL schema

1. Create a separate recovery project. Apply the baseline from the checkout that produced the archive and configure its private Worker role as described in the [database setup guide](./database.md). Keep production routes, cron and consumers disconnected during restore.
2. Set `NEWSPULL_DATABASE_URL` to the recovery project, load the recipient's GPG private key, and run the restore.

   ```sh
   node ops/reader/backup.mjs restore "$BACKUP_FILE"
   ```

3. GPG checks the encrypted payload during decryption. The restore verifies the archive version, content digest, retained rows, counts and foreign keys. It rebuilds published editorial membership, genre names and story search, and verifies that transient tables are empty. Any data failure rolls the transaction back. The target must be a freshly migrated empty schema. After an uncertain commit result, inspect its counts.
4. Configure the recovered Worker secrets separately and use fresh queues for a durable-archive recovery. Check owner sign-in, published story detail, archived search, reading state and Research before routing traffic or re-enabling collection.

Run `npm test` to verify archive export and restore against PostgreSQL locally. Rehearse recovery on an isolated project. Raw provider snapshots, if available under the project plan, can contain expired input and owner session hashes. Use the sanitized archive for long-lived recovery. After a provider snapshot restore, block Worker traffic until expired raw rows and restored sessions have been removed.
