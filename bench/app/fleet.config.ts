// Benchmark 2: a fleet behind ShipNode's load balancer, created by `shipnode scale`.
//
//   export HCLOUD_TOKEN=...
//   BENCH_DOMAIN=<domain> BENCH_SSH_KEY=<key name at Hetzner> \
//     npx shipnode scale --config fleet.config.ts      (run inside bench/app)
//
// BENCH_REPLICAS=3 pins the size. Without it the size follows the load.
import { backend, defineConfig, fleet, hetzner } from '@devalade/shipnode';

const web = fleet('web')
  .provider(
    hetzner({
      type: 'cpx22', // 2 vCPU, 4 GB
      location: 'nbg1',
      sshKeys: [process.env.BENCH_SSH_KEY ?? 'laptop'],
      identityFile: '~/.ssh/id_ed25519',
    }),
  )
  .balancer();

const replicas = Number(process.env.BENCH_REPLICAS ?? 0);
const api = backend('api')
  .on(web)
  .instances(2)
  .domain(process.env.BENCH_DOMAIN ?? 'bench.example.com')
  .healthCheck('/health');

export default defineConfig([
  replicas > 0 ? api.replicas(replicas) : api.autoscale({ min: 2, max: Number(process.env.BENCH_MAX ?? 4), load: 60 }),
]);
