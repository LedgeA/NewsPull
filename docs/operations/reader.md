# Operating NewsPull

Open your reader’s configured hostname on a phone or laptop and sign in with the owner password. The browser can install NewsPull as a PWA. The private feed requires an internet connection; the service worker does not cache story responses. Reading state is shared across signed-in devices. The Workers collect even when every device is offline.

## Access and hosting

The reader, collector, and editorial Workers share a private Supabase PostgreSQL schema through Cloudflare Hyperdrive. Cloudflare Workers Free hosts the Workers and two queues. Only the reader has a public hostname. Authentication runs before it serves assets or data.

Owner sessions last seven days. Sign-out revokes the current session. Rotating the owner password invalidates all prior sessions. Choose exactly eight characters using letters, digits, or punctuation from the standard ASCII keyboard. Save the password in a password manager and enter it at the Wrangler secret prompt.

```sh
npx wrangler secret put OWNER_PASSWORD -c workers/wrangler.reader.local.jsonc
npx wrangler secret put GEMINI_API_KEY -c workers/wrangler.editorial.local.jsonc
```

Keep the Gemini project on its free tier. Check its active limits, including access to all four assigned models, in AI Studio when creating or replacing the project. The app reserves against the approved planning ceilings and persists each model's provider backoff. Lower provider limits can delay processing. Collection continues during that delay; the existing brief remains visible. See [Google's rate limits](https://ai.google.dev/gemini-api/docs/rate-limits).

## Database connection

Create one Hyperdrive configuration for all three Workers. Use the **Direct connection** hostname from the Supabase project's Connect panel, port 5432, database `postgres`, and the restricted `newspull_worker` role from the [database setup guide](./database.md). The direct endpoint is normally IPv6 on Supabase Free. Hyperdrive pools database connections. A local operator on an IPv4-only network can still use Supabase's session pooler for database administration and backups. [Cloudflare's Supabase guide](https://developers.cloudflare.com/hyperdrive/examples/connect-to-postgres/postgres-database-providers/supabase/) · [Supabase connection options](https://supabase.com/docs/guides/database/connecting-to-postgres)

Download the project’s server root certificate from its Database settings. Set `SUPABASE_CA_PEM` to the local PEM file. Set `NEWSPULL_WORKER_DIRECT_URL` privately to the dedicated role's direct connection string with its URL-encoded password. Upload the CA and set `NEWSPULL_CA_ID` to the certificate ID Wrangler returns. [Hyperdrive origin TLS](https://developers.cloudflare.com/hyperdrive/configuration/tls-ssl-certificates-for-hyperdrive/)

```sh
npx wrangler cert upload certificate-authority --ca-cert "$SUPABASE_CA_PEM" --name newspull-supabase-ca
npx wrangler hyperdrive create newspull-supabase \
  --connection-string "$NEWSPULL_WORKER_DIRECT_URL" \
  --ca-certificate-id "$NEWSPULL_CA_ID" --sslmode verify-full \
  --caching-disabled --origin-connection-limit 5
```

Copy the returned Hyperdrive ID into the `HYPERDRIVE` binding of all three deployment configurations. The origin verifies the dedicated login, and Hyperdrive checks the origin's certificate chain and hostname before creating the configuration. Query caching stays disabled so session revocation, reading state, leases, and expiry checks see current data. The connection limit of five is a starting point for this Free project. Workers Free includes 100,000 Hyperdrive statements per UTC day. [Hyperdrive pricing](https://developers.cloudflare.com/hyperdrive/platform/pricing/) · [Connection pooling](https://developers.cloudflare.com/hyperdrive/concepts/connection-pooling/)

For local development with `wrangler dev`, set `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` to a disposable development database. Wrangler connects to that database directly. The deployed Worker uses the connection string Cloudflare supplies on its binding. [Hyperdrive local development](https://developers.cloudflare.com/hyperdrive/configuration/local-development/)

## Deploy

Initialize PostgreSQL using the [database setup guide](./database.md). Copy each checked-in `workers/wrangler.*.jsonc` template to its matching `.local.jsonc` file and configure the Hyperdrive ID. Create the `newspull-collect` and `newspull-editorial` queues with Wrangler. Set the public hostname or enable `workers_dev` on the reader. Use separate Workers, queues and credentials for each environment.

```sh
npm ci
npm test
npm run typecheck
npm run build
node --check dist/sw.js
npx wrangler deploy --dry-run -c workers/wrangler.editorial.local.jsonc
npx wrangler deploy --dry-run -c workers/wrangler.collector.local.jsonc
npx wrangler deploy --dry-run -c workers/wrangler.reader.local.jsonc
```

Deploy the three Workers in the order shown by omitting `--dry-run`.

## Collection, status and retention

The collector uses `0 16 * * *`, `59 15 * * SAT`, and `*/10 * * * *` UTC. The first two are Manila midnight every day and 11:59 p.m. Saturday. The last is reconciliation, expiry and re-notification for overdue jobs. A delayed scheduled run keeps its original cutoff; a manual run takes the cutoff when its collector starts. Reconciliation looks back up to eight UTC calendar dates after the first recorded run and attempts at most two missing slots per tick. The crawler cannot recover an article a publisher has already removed from its public discovery feed.

A refresh splits discovery, extraction and Research into separate leased jobs. The Sources view records checked, partial and held coverage and the last complete check where available. Recoverable HTTP errors are retried; an unsupported route or ambiguous publication date does not produce a story. Approve new publisher routes in code. Public GitHub repositories and Bluesky authors may be added through their dedicated adapters. Only full written text is eligible. A publisher's day without a timezone is accepted only when every possible instant is inside the collection window. NewsPull does not use a recording date as the release date of its transcript.

The editorial Worker evaluates technology relevance, finds candidates across weeks, and checks citations before publishing. It holds unsupported draft responses and resumes retryable work from the database; it does not fall back to paid capacity or an unapproved model. Story associations and searchable content commit together. A new source updates the story's edition membership and new-source badge; opening clears that badge without marking the story read. Research uses rule-based scoring and direct paper identifiers from monitored articles where available.

News source text expires seven days after its first retrieval or the most recent observed change. Identical recrawls keep the existing deadline. Access guards reject expired text, and scheduled cleanup deletes it from PostgreSQL. Story briefs, links, and reading state persist. Run expiry cleanup before serving traffic from a restore. Routine backups omit source bodies, staged inputs, and secrets. [Encrypted backup and recovery](./backup.md)

## Check health

After deployment, check that the hostname redirects anonymous browser requests to sign-in and rejects anonymous API access. Sign in, run a manual refresh, and check Sources for per-provider results. On a week with eligible coverage, verify that a published story's explanation is supported by its linked source. Check week rollover, search, read state and the Research links independently. A successful collection with zero eligible items is a valid result; a source held by its provider is not a successful collection.

Use Cloudflare Workers invocation logs for exceptions, throttling, and CPU. Check Hyperdrive for query volume and connection errors, Supabase for disk and database connections, and Queues for operations and backlog. Investigate unfinished refreshes, old pending editorial jobs, recurring evidence rejections, and held sources. A problematic source can be disabled from Sources while reviewing it. [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) · [Hyperdrive pricing](https://developers.cloudflare.com/hyperdrive/platform/pricing/) · [Queues pricing](https://developers.cloudflare.com/queues/platform/pricing/)
