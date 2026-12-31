# SeaDex Telegram Bot Serverless

Cloudflare Worker implementation of the SeaDex Telegram bot. It uses D1 for
SeaDex data and Queues for serialized synchronization jobs.

## Production

- Worker: `seadex-telegram-bot-serverless`
- D1: `seadex`
- Queue: `seadex-sync`
- Dead-letter queue: `seadex-sync-dlq`

Pushes to `main` deploy the Worker through
`.github/workflows/deploy.yml`. Metadata builds run through
`.github/workflows/metadata.yml`.

Create a GitHub Environment named `production` with these secrets:

- `CLOUDFLARE_API_TOKEN`
- `CLOUDFLARE_ACCOUNT_ID`
- `CLOUDFLARE_D1_DATABASE_ID`
- `TELEGRAM_BOT_TOKEN`
- `TELEGRAM_WEBHOOK_SECRET`
- `TELEGRAM_PUSH_IDS`
- `WORKER_URL`

Add these environment variables:

- `METADATA_D1_DATABASE`: `seadex`
- `BACKUP_GPG_PUBLIC_KEY` holds the ASCII-armored public encryption key for
  D1 artifacts. Keep the private key offline. See [backup recovery](docs/backup.md).

`WORKER_URL` should contain the public Worker URL without `/telegram` and is
kept as a GitHub Environment secret because it is used to configure the
Telegram webhook.

The Cloudflare API token needs permission to deploy Workers and update D1 and
Queues. The real D1 UUID is supplied through GitHub Secrets and is never stored
in `wrangler.toml`.

## Unattended scheduling

Cloudflare checks SeaDex every minute. The hourly maintenance trigger cleans up
Telegram delivery IDs. To recover daily GitHub jobs automatically, install a
GitHub App on this repository with Actions read/write permission. Set the
Worker secret `MAINTENANCE_APP` using `npx wrangler secret put MAINTENANCE_APP`.
Supply one JSON object with `repository` (owner/name), `appId`, `installationId`
and `privateKey` (PKCS#8 PEM string with JSON-escaped newlines). Keep the key
in Worker secrets. The Worker obtains a short-lived installation token hourly.

With this secret, the hourly trigger enables workflows disabled by inactivity,
checks recent main-branch runs and dispatches overdue jobs after 30 hours.
Failed jobs retry after 1, 2, 4 and then 6 hours. Pending runs and manually
paused workflows are respected. Native daily schedules remain a fallback.
Without the secret, GitHub alone schedules the jobs and can suspend them after
60 days of repository inactivity.

Monitor `/health/ready` externally with HEAD or GET. HTTP 503 indicates an unavailable DB,
a sync heartbeat older than 30 minutes, a workflow check older than 150 minutes
(`maintenance: false`), or a job without a successful run in 48 hours (`jobs: false`).
Both GitHub fields are null when the App is unconfigured. `GET /health`
checks HTTP liveness only. A push interrupted after its durable claim stays
flagged as unconfirmed. Verify delivery before explicitly replaying it.

## Development

Use Node.js 24 and the SQLite CLI with FTS5.

```sh
npm ci
npm run typecheck
npm test
```

## API

- `GET /health`
- `GET /api/search?q=<query>`
- `GET /api/anime/<anilist-id>`
- `POST /telegram` (Telegram webhook)

The public API is limited to 60 requests per minute per client IP. The limit
applies to the two `GET /api/*` routes and `/health/ready`; Telegram webhook traffic is not
counted against it.

## Backups

D1 Time Travel keeps 7 days on Free and 30 days on Paid. The
`Backup D1` workflow adds a daily logical backup that is restored and
row-count-checked on every run.

```sh
CLOUDFLARE_D1_DATABASE_ID=<uuid> npm run backup:d1        # write backups/
npm run restore:d1:verify backups/<archive>.sql.gz        # prove it restores
```

See [docs/backup.md](docs/backup.md) for the recovery layers, the restore
runbook and the `d1 export` FTS5 workaround.

## License

Project-authored source code, schema, scripts, and configuration are licensed
under the [0BSD license](LICENSE).

Generated metadata can include data derived from
[anime-offline-database](https://github.com/manami-project/anime-offline-database)
(ODbL 1.0 and DBCL 1.0) and
[bangumi-data](https://github.com/bangumi-data/bangumi-data) (CC BY 4.0).
Their licenses and attribution requirements still apply.
