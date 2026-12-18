import { defineConfig, frontend, server } from '@devalade/shipnode';

// SHIPNODE_HOST overrides the shared example server.
const host = process.env.SHIPNODE_HOST ?? 'shipnode.shingamajing.com';
const box = server('examples').ssh(host);

export default defineConfig(
  [frontend('spa').on(box).domain('spa.95.217.10.236.sslip.io')],
  { remotePath: '/var/www/examples', nodeVersion: '22', pkgManager: 'pnpm' },
);
