// Benchmark 1: one server runs everything, the usual ShipNode setup.
// A Node.js app on every core, PostgreSQL next to it, HTTPS through Caddy.
//
//   BENCH_HOST=<server address> BENCH_DOMAIN=<domain pointing at it> \
//     npx shipnode setup --config single.config.ts   (run inside bench/app)
import { backend, defineConfig, postgres, server } from '@devalade/shipnode';

const box = server('box').ssh(process.env.BENCH_HOST ?? '203.0.113.1', process.env.BENCH_USER ?? 'deploy');

// BENCH_PG_TUNE=off starts PostgreSQL with its own defaults, for the comparison.
const tune = process.env.BENCH_PG_TUNE === 'off' ? 'off' : 'shared';
const db = postgres().on(box).database('bench').tune(tune);

export default defineConfig([
  backend('api')
    .on(box)
    .instances('max')
    .connect(db)
    .domain(process.env.BENCH_DOMAIN ?? 'bench.example.com')
    .healthCheck('/health'),
]);
