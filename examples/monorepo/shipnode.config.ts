import { backend, defineConfig, frontend, postgres, redis, server, worker } from '@devalade/shipnode';

// SHIPNODE_HOST overrides the shared example server.
const host = process.env.SHIPNODE_HOST ?? 'shipnode.shingamajing.com';
const box = server('examples').ssh(host);

const db = postgres('database').on(box).password(process.env.DB_PASSWORD ?? 'example-only-password');
const cache = redis('cache').on(box);

const api = backend('monorepo-api')
  .source('apps/api')
  .on(box)
  .port(3010)
  .domain('monorepo-api.95.217.10.236.sslip.io')
  .healthCheck('/health')
  .connect(db, cache);

const jobs = worker('monorepo-jobs').source('apps/jobs').on(box).connect(cache);

const web = frontend('monorepo-web')
  .source('apps/web')
  .on(box)
  .domain('monorepo.95.217.10.236.sslip.io')
  .connect(api);

export default defineConfig([web, api, jobs], {
  remotePath: '/var/www/examples',
  nodeVersion: '22',
  pkgManager: 'pnpm',
});
