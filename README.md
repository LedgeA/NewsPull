# NewsPull

A personal technology news and research reader for desktop and phone. NewsPull groups reports about the same development into one story, shows which sources support the brief, and flags new coverage when you return.

## Screenshot

![NewsPull’s weekly feed with three technology stories and an open hardware brief showing its two sources](docs/screenshots/weekly-reader.png)

The screenshot shows the running reader with fictional stories and publishers.

## Features

- Read the current Manila week’s news, filter by genre, or search earlier coverage by story or source.
- Follow a developing story in one place. Each brief links to the original reporting and attributes opinions to their authors.
- Browse a weekly selection of freely readable research papers and follow links between papers and related news.
- Share read and unread state across your signed-in devices. Opening a story clears its new-source badge.
- Collect on a schedule or trigger a refresh. Full article text expires seven days after retrieval or the most recent observed change. Published briefs and source links remain searchable.

## Requirements

- **Node.js 24** and npm to build the React reader and run the tests.
- **PostgreSQL** for development. The hosted setup uses a Supabase project with a private NewsPull schema.
- **A Cloudflare account** for the hosted reader, collection and editorial Workers, queues, and Hyperdrive database connection.
- **Your own Gemini API key** with access to the models listed in the [model assignments](docs/requirements.md#ai-use) for editorial processing.

Each hosted installation has its own database, owner password, and model usage.

## Installation

From the repository root, install the dependencies and check the build.

```bash
npm ci
npm test
npm run typecheck
npm run build
```

For local development, initialize an empty development database using the [database setup guide](docs/operations/database.md). Set `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` in your shell to the development database connection string. In `workers/.dev.vars`, set `OWNER_PASSWORD` to a development password of exactly eight printable, non-space ASCII characters.

## Usage

Start the local reader from the repository root.

```bash
npm run dev
```

1. Open the local address printed by Wrangler and sign in with your owner password. A fresh database starts with an empty feed.
2. Once the collection and editorial Workers are running, choose **Refresh** to collect eligible coverage. Open **Sources** to check which publishers were reached.
3. In **This week**, open a brief to read its account and follow the source links. Choose **Mark as read** when you’re finished.
4. Use **Archive** to revisit earlier coverage or **Research** to explore the weekly paper selection.

### Cloudflare deployment

Deploy all three Workers to run scheduled collection while your devices are offline. Configure the shared Hyperdrive binding, the two queues, and the reader hostname. Store `OWNER_PASSWORD` as a reader Worker secret and `GEMINI_API_KEY` as an editorial Worker secret. The operations guide includes the configuration and deployment commands. [Deployment and health checks](docs/operations/reader.md) · [Encrypted backup and recovery](docs/operations/backup.md)
