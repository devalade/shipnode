import { backend, defineConfig, server } from '@devalade/shipnode';

// SHIPNODE_HOST overrides the shared example server.
const host = process.env.SHIPNODE_HOST ?? 'shipnode.shingamajing.com';
const box = server('examples').ssh(host);

export default defineConfig(
  [
    backend('nest')
      .on(box)
      .port(3002)
      .domain('nest.95.217.10.236.sslip.io')
      .healthCheck('/health'),
  ],
  { remotePath: '/var/www/examples', nodeVersion: '22', pkgManager: 'pnpm' },
);
