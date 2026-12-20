import { backend, defineConfig, frontend, postgres, redis, server, worker } from '@devalade/shipnode';

// SHIPNODE_HOST is the example server's IP; sslip.io turns it into hostnames.
const host = process.env.SHIPNODE_HOST ?? '95.217.10.236';

// No password to set: the server generates one and deploy reads it over SSH.
// No .port(): each backend gets a free port, and .connect() hands out the URLs.
const api = backend('monorepo-api')
  .source('apps/api')
  .domain(`monorepo-api.${host}.sslip.io`)
  .healthCheck('/health')
  .connect(postgres(), redis());

const jobs = worker('monorepo-jobs').source('apps/jobs').connect(redis());

// The build receives API_URL (and VITE_API_URL, NEXT_PUBLIC_API_URL) from .connect(api).
const web = frontend('monorepo-web')
  .source('apps/web')
  .domain(`monorepo.${host}.sslip.io`)
  .connect(api);

// remotePath is set because every example shares one server folder.
export default defineConfig([server(host), web, api, jobs], {
  remotePath: '/var/www/examples',
  nodeVersion: '22',
  pkgManager: 'pnpm',
});
