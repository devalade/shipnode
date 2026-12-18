import { backend, defineConfig, frontend, postgres, redis, server, worker } from '@devalade/shipnode';

// SHIPNODE_HOST is the example server's IP; sslip.io turns it into hostnames.
const host = process.env.SHIPNODE_HOST ?? '95.217.10.236';
const box = server('examples').ssh(host);

// No fallback: validate and deploy stop until DB_PASSWORD is set.
const db = postgres('database').on(box).password(process.env.DB_PASSWORD);
const cache = redis('cache').on(box);

// No .port(): each backend gets a free port, and .connect() hands out the URLs.
const api = backend('monorepo-api')
  .source('apps/api')
  .on(box)
  .domain(`monorepo-api.${host}.sslip.io`)
  .healthCheck('/health')
  .connect(db, cache);

const jobs = worker('monorepo-jobs').source('apps/jobs').on(box).connect(cache);

// The build receives API_URL (and MONOREPO_API_URL) from .connect(api).
const web = frontend('monorepo-web')
  .source('apps/web')
  .on(box)
  .domain(`monorepo.${host}.sslip.io`)
  .connect(api);

export default defineConfig([web, api, jobs], {
  remotePath: '/var/www/examples',
  nodeVersion: '22',
  pkgManager: 'pnpm',
});
