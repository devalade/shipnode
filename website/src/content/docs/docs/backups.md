---
title: Backups
description: Scheduled database and file backups to S3.
---

ShipNode provisions a backup script and a `systemd` timer on the server. Backups go to any S3-compatible bucket (AWS, Cloudflare R2, Backblaze B2, MinIO).

## Configure

Add `.backup(...)` to the `postgres()` resource in your `shipnode.config.ts`:

```ts
import { backend, defineConfig, postgres, server } from '@devalade/shipnode';

const production = server('production').ssh('203.0.113.10');

const db = postgres('database')
  .on(production)
  .password(process.env.DB_PASSWORD)
  .backup({
    s3Bucket: 'my-backups',
    s3Endpoint: 'https://<account>.r2.cloudflarestorage.com',
    schedule: 'daily',
    retentionDays: 30,
  });

const api = backend('api').on(production).port(3000).connect(db).sharedDirs(['uploads']);

export default defineConfig([api], { remotePath: '/var/www/api' });
```

## Install + run

```bash
npx shipnode backup setup     # installs script + systemd timer
npx shipnode backup run       # run once now
npx shipnode backup status    # timer + last run
npx shipnode backup list      # list objects in the bucket
```

## What's backed up

- **Postgres**: `pg_dump` of the database that has `.backup()`
- **Files**: the app's `shared/` folder, which holds `.sharedDirs()` and `.sharedFiles()`

Set `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` in your local environment before `backup setup`. Add `strategy: 'restic'` for encrypted incremental backups.

Each run produces one timestamped object per source. Retention is enforced server-side via S3 lifecycle rules where supported, otherwise via the backup script.
