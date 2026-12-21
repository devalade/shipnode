import type { ProvidedServer, ProviderContext, ServerProvider } from '../../src/domain/provider/contract.js';

export interface FakeProviderCalls {
  connect: ProviderContext[];
  list: number;
  create: string[];
  markReady: string[];
  destroy: string[];
}

export interface FakeProviderOptions {
  name?: string;
  ssh?: { user: string; identityFile?: string };
  problems?: string[];
  /** Servers the provider already has for the project and fleet. */
  servers?: ProvidedServer[];
  /** Make `connect` reject with this message (a missing credential, for instance). */
  connectFails?: string;
}

export interface FakeProvider {
  provider: ServerProvider;
  calls: FakeProviderCalls;
  /** The provider's servers right now. */
  servers: ProvidedServer[];
}

/** A tiny in-memory provider that is not Hetzner: it keeps its servers in an array. */
export function fakeProvider(options: FakeProviderOptions = {}): FakeProvider {
  const servers: ProvidedServer[] = [...(options.servers ?? [])];
  const calls: FakeProviderCalls = { connect: [], list: 0, create: [], markReady: [], destroy: [] };
  let counter = 100;
  const provider: ServerProvider = {
    name: options.name ?? 'fake',
    ssh: options.ssh ?? { user: 'deploy' },
    problems: () => options.problems ?? [],
    connect: (context) => {
      calls.connect.push(context);
      if (options.connectFails !== undefined) {
        return Promise.reject(new Error(options.connectFails));
      }
      return Promise.resolve({
        list: () => {
          calls.list += 1;
          return Promise.resolve(servers.map((server) => ({ ...server })));
        },
        create: (name) => {
          calls.create.push(name);
          counter += 1;
          const created: ProvidedServer = {
            id: `fake-${counter}`,
            name,
            host: `198.51.100.${counter}`,
            privateAddress: undefined,
            created: '2026-01-01T00:00:00Z',
            pending: true,
          };
          servers.push(created);
          return Promise.resolve({ ...created });
        },
        markReady: (server) => {
          calls.markReady.push(server.id);
          const found = servers.find((candidate) => candidate.id === server.id);
          if (found !== undefined) {
            found.pending = false;
          }
          return Promise.resolve();
        },
        destroy: (server) => {
          calls.destroy.push(server.id);
          const index = servers.findIndex((candidate) => candidate.id === server.id);
          if (index >= 0) {
            servers.splice(index, 1);
          }
          return Promise.resolve();
        },
      });
    },
  };
  return { provider, calls, servers };
}

export function providedServer(name: string, id: string, overrides: Partial<ProvidedServer> = {}): ProvidedServer {
  return { id, name, host: `10.0.0.${id.replace(/\D/g, '') || '1'}`, privateAddress: undefined, created: undefined, pending: false, ...overrides };
}
