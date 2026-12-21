import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SshConnection } from '../../src/infrastructure/ssh/connection.js';

const ssh = vi.hoisted(() => ({
  outcomes: [] as string[],
  clients: 0,
}));

vi.mock('ssh2', async () => {
  const { EventEmitter } = await import('events');
  class Client extends EventEmitter {
    connect(): void {
      ssh.clients += 1;
      const outcome = ssh.outcomes.shift();
      queueMicrotask(() => {
        if (outcome === 'ready') {
          this.emit('ready');
        } else {
          this.emit('error', new Error(outcome));
          this.emit('close');
        }
      });
    }

    end(): void {}
  }
  return { Client };
});

const TIMEOUT = 'Timed out while waiting for handshake';
const directory = mkdtempSync(join(tmpdir(), 'shipnode-ssh-retry-'));
const identityFile = join(directory, 'key');
writeFileSync(identityFile, 'test key');

const config = { host: 'example.test', port: 22, user: 'deploy', identityFile };

describe('SshConnection.connect retry', () => {
  beforeEach(() => {
    ssh.outcomes = [];
    ssh.clients = 0;
  });

  afterAll(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it('connects after one handshake timeout', async () => {
    ssh.outcomes = [TIMEOUT, 'ready'];
    const connection = new SshConnection();

    await connection.connect(config);

    expect(connection.isConnected()).toBe(true);
    expect(ssh.clients).toBe(2);
  });

  it('does not retry an authentication failure', async () => {
    ssh.outcomes = ['All configured authentication methods failed'];

    await expect(new SshConnection().connect(config)).rejects.toThrow(
      'SSH connection failed: All configured authentication methods failed',
    );
    expect(ssh.clients).toBe(1);
  });

  it('gives up after three handshake timeouts', async () => {
    ssh.outcomes = [TIMEOUT, TIMEOUT, TIMEOUT];

    await expect(new SshConnection().connect(config)).rejects.toThrow(`SSH connection failed: ${TIMEOUT}`);
    expect(ssh.clients).toBe(3);
  });
});
