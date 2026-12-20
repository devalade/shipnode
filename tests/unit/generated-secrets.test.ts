import { describe, expect, it } from 'vitest';
import {
  pendingGeneratedSecrets,
  resolveGeneratedSecrets,
  secretFetchCommand,
} from '../../src/services/generated-secrets.js';
import { UNRESOLVED_SECRET } from '../../src/shared/secrets.js';
import type { ShipnodeConfig } from '../../src/shared/types.js';
import { FakeRemoteExecutor } from '../testing/fake-executor.js';

const HEX_ONE = 'a'.repeat(48);
const HEX_TWO = 'b'.repeat(48);
const HEX_THREE = 'c'.repeat(48);

function baseConfig(overrides: Partial<ShipnodeConfig> = {}): ShipnodeConfig {
  return {
    ssh: { host: '203.0.113.10', user: 'deploy', port: 22 },
    servers: { box: { host: '203.0.113.10', user: 'deploy', port: 22 } },
    remotePath: '/var/www/app',
    nodeVersion: 'lts',
    apps: [],
    ...overrides,
  };
}

describe('secretFetchCommand', () => {
  it('rejects names with shell metacharacters', () => {
    expect(() => secretFetchCommand('a;b')).toThrow(/Invalid secret name/);
  });

  it('builds a root command that creates the secret with mode 600 and prints it', () => {
    const command = secretFetchCommand('database');

    expect(command).toContain('sudo sh -c');
    expect(command).toContain('f="$d/database"');
    expect(command).toContain('head -c 24 /dev/urandom');
    expect(command).toContain('cat "$f"');
  });
});

describe('pendingGeneratedSecrets', () => {
  it('finds only marker accessories and resolves the single-server default', () => {
    const config = baseConfig({
      accessories: {
        generated: {
          image: 'postgres:17',
          env: { POSTGRES_PASSWORD: UNRESOLVED_SECRET },
        },
        explicit: {
          image: 'postgres:17',
          on: 'other',
          env: { POSTGRES_PASSWORD: 'secret' },
        },
        placed: {
          image: 'postgres:17',
          on: 'other',
          env: { POSTGRES_PASSWORD: UNRESOLVED_SECRET },
        },
      },
    });

    expect(pendingGeneratedSecrets(config)).toEqual([
      { accessory: 'generated', server: 'box' },
      { accessory: 'placed', server: 'other' },
    ]);
  });
});

describe('resolveGeneratedSecrets', () => {
  it('returns trimmed values, opens one connection per server and closes each', async () => {
    const config = baseConfig({
      servers: {
        box: { host: '203.0.113.10', user: 'deploy', port: 22 },
        data: { host: '203.0.113.11', user: 'deploy', port: 22 },
      },
      accessories: {
        one: { image: 'postgres:17', on: 'box', env: { POSTGRES_PASSWORD: UNRESOLVED_SECRET } },
        two: { image: 'postgres:17', on: 'box', env: { POSTGRES_PASSWORD: UNRESOLVED_SECRET } },
        three: { image: 'postgres:17', on: 'data', env: { POSTGRES_PASSWORD: UNRESOLVED_SECRET } },
      },
    });
    const connections: Array<{ host: string; closed: boolean; executor: FakeRemoteExecutor }> = [];
    const values: Record<string, string> = {
      one: HEX_ONE,
      two: HEX_TWO,
      three: HEX_THREE,
    };

    const passwords = await resolveGeneratedSecrets(config, async (ssh) => {
      const executor = new FakeRemoteExecutor();
      for (const [name, value] of Object.entries(values)) {
        executor.when(
          (command) => command.includes(`f="$d/${name}"`),
          { stdout: `  ${value}\n`, stderr: '', exitCode: 0 },
        );
      }
      const entry = { host: ssh.host, closed: false, executor };
      connections.push(entry);
      return {
        executor,
        close: () => {
          entry.closed = true;
        },
      };
    });

    expect(passwords).toEqual({ one: HEX_ONE, two: HEX_TWO, three: HEX_THREE });
    expect(connections.map((connection) => connection.host)).toEqual([
      '203.0.113.10',
      '203.0.113.11',
    ]);
    expect(connections.every((connection) => connection.closed)).toBe(true);
    expect(connections[0]?.executor.getHistory()).toHaveLength(2);
    expect(connections[1]?.executor.getHistory()).toHaveLength(1);
  });

  it('rejects a non-hex answer and still closes the connection', async () => {
    const config = baseConfig({
      accessories: {
        database: {
          image: 'postgres:17',
          env: { POSTGRES_PASSWORD: UNRESOLVED_SECRET },
        },
      },
    });
    const executor = new FakeRemoteExecutor().when(
      () => true,
      { stdout: 'not-a-secret', stderr: '', exitCode: 0 },
    );
    let closed = false;

    const caught = await resolveGeneratedSecrets(config, async () => ({
      executor,
      close: () => {
        closed = true;
      },
    })).catch((error: unknown) => error);

    expect(caught).toBeInstanceOf(Error);
    if (caught instanceof Error) {
      expect(caught.message).toContain('database');
      expect(caught.message).toContain('box');
    }
    expect(closed).toBe(true);
  });
});
