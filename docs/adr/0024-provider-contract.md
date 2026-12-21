# A provider contract: `scale` is not tied to Hetzner

## Context

ADR 0022 and 0023 built `shipnode scale` and `shipnode autoscale` directly on the Hetzner API: the config said `fleet(...).hetzner({...})` and the scale code named Hetzner types. The owner's objection: an app can already run across servers from different providers, so creating servers should not be welded to one of them. Kubernetes answers this with a common interface and one implementation per cloud. The owner asked for the same: a provider contract, with Hetzner as its first implementation.

## Decision

### The contract

A provider is a plain object. It needs no Effect and nothing from ShipNode's internals, so anyone can write one.

```ts
interface ProvidedServer {
  id: string;                          // the provider's own id
  name: string;
  host: string | undefined;            // public address
  privateAddress: string | undefined;
  created: string | undefined;         // ISO 8601
  pending: boolean;                    // created, not yet serving
}

interface ServerProvider {
  name: string;                                        // 'hetzner'
  ssh: { user: string; identityFile?: string };        // how ShipNode logs in to servers it creates
  problems(): string[];                                // wrong settings, found without a network call
  connect(context: { project: string; fleet: string; env: Record<string, string | undefined> }): Promise<ProviderSession>;
}

interface ProviderSession {
  list(): Promise<ProvidedServer[]>;                   // ONLY servers this project and fleet own
  create(name: string): Promise<ProvidedServer>;       // marked pending; resolves when it runs and has an address
  markReady(server: ProvidedServer): Promise<void>;    // take the pending mark off
  destroy(server: ProvidedServer): Promise<void>;
}
```

### In the config

```ts
import { backend, defineConfig, fleet, hetzner } from '@devalade/shipnode';

const web = fleet('web')
  .provider(hetzner({ type: 'cpx22', location: 'nbg1', sshKeys: ['laptop'] }))
  .balancer();
```

`.provider(...)` replaces `.hetzner(...)`, which is removed (it was never in a release). One fleet has one provider; servers from anywhere else still join with `.add()`.

### Who is responsible for what

- **The provider** owns ownership: how a server is marked as belonging to a project and fleet (labels at Hetzner, tags or name prefixes elsewhere), how "pending" is stored, and its credentials, which it reads from `context.env` in `connect`. A provider never writes a credential anywhere.
- **ShipNode** owns everything else and none of it changes: the plan, the order of steps, the state file, setup, deploy, the balancer, confirmation before deleting, and autoscaling.
- **ShipNode's own guard, on top of the provider's:** in one run it only ever passes to `destroy` or `markReady` a server that the same session returned from `list` or `create` in that run.

### State file

`.shipnode/servers.json` keeps its shape; `id` becomes a string. A file with numeric ids is read and converted.

## Consequences

- Another provider is one object implementing the contract. `scale`, `autoscale` and the docs for them stop being Hetzner documents.
- A badly written provider can list servers it does not own. The contract says it must not; ShipNode cannot verify it. The Hetzner provider keeps its double check of both labels.

## Not in this decision

A second built-in provider, several providers in one fleet, and a provider-neutral firewall.

## Verified

1477 tests pass. No safety test was dropped: the Hetzner label tests moved to the Hetzner provider's own test file, and new tests cover ShipNode's id guard (removing the guard on purpose made five tests fail). The built CLI was run against the stand-in Hetzner API with the same scenarios as ADR 0022 and behaved the same: missing and wrong token, dry run, 0 to 2, 2 to 1 refused without `--yes`, deleted with it, `--sync`, a pending server listed for finishing, servers of another project untouched. A provider written inline in a config file (not Hetzner) was accepted by `scale --dry-run` and its own missing-credential message was shown.

Not verified: any real provider API.
