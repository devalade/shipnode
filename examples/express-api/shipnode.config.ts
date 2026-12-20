import { backend, defineConfig, server } from '@devalade/shipnode';

// SHIPNODE_HOST is the example server's IP; sslip.io turns it into hostnames.
const host = process.env.SHIPNODE_HOST ?? '95.217.10.236';

// remotePath is set because every example shares one server folder.
export default defineConfig(
  [server(host), backend('express').domain(`express.${host}.sslip.io`).healthCheck('/health')],
  { remotePath: '/var/www/examples', nodeVersion: '22', pkgManager: 'pnpm' },
);
