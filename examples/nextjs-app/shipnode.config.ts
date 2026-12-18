import { backend, defineConfig, server } from '@devalade/shipnode';

// SHIPNODE_HOST is the example server's IP; sslip.io turns it into hostnames.
const host = process.env.SHIPNODE_HOST ?? '95.217.10.236';
const box = server('examples').ssh(host);

export default defineConfig(
  [backend('next').on(box).domain(`next.${host}.sslip.io`).healthCheck('/')],
  { remotePath: '/var/www/examples', nodeVersion: '22', pkgManager: 'pnpm' },
);
