import { describe, expect, it } from 'vitest';
import { knownHostsLine, onlyHosts, withHostKey } from '../../src/config/known-hosts.js';
import { rsyncRemoteShell } from '../../src/infrastructure/ssh/rsync.js';

const KEY = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'), Buffer.from([0, 0, 0, 2, 7, 7])]);

describe('known hosts of provider servers', () => {
  it('writes an OpenSSH line from a raw key blob', () => {
    expect(knownHostsLine('203.0.113.10', KEY)).toBe(`203.0.113.10 ssh-ed25519 ${KEY.toString('base64')}`);
  });

  it('refuses a blob that is not an SSH public key', () => {
    expect(() => knownHostsLine('203.0.113.10', Buffer.from([1, 2]))).toThrow('not an SSH public key');
    expect(() => knownHostsLine('203.0.113.10', Buffer.from([0, 0, 0, 99, 1]))).toThrow('not an SSH public key');
  });

  it('keeps one entry per address: a reused address loses its old key', () => {
    const text = '203.0.113.10 ssh-ed25519 OLD\n203.0.113.11 ssh-ed25519 OTHER\n';
    expect(withHostKey(text, '203.0.113.10', '203.0.113.10 ssh-ed25519 NEW')).toBe(
      '203.0.113.11 ssh-ed25519 OTHER\n203.0.113.10 ssh-ed25519 NEW\n',
    );
    expect(withHostKey('', '203.0.113.10', '203.0.113.10 ssh-ed25519 NEW')).toBe('203.0.113.10 ssh-ed25519 NEW\n');
  });

  it('drops the entries of addresses that are no longer servers', () => {
    const text = '203.0.113.10 ssh-ed25519 A\n203.0.113.11 ssh-ed25519 B\n';
    expect(onlyHosts(text, new Set(['203.0.113.11']))).toBe('203.0.113.11 ssh-ed25519 B\n');
    expect(onlyHosts(text, new Set())).toBe('');
  });
});

describe('rsync remote shell', () => {
  it('trusts the project known_hosts next to the user\'s own files', () => {
    expect(rsyncRemoteShell({ port: 22, knownHostsFile: '/work/my app/.shipnode/known_hosts' })).toBe(
      `ssh -p 22 -o 'UserKnownHostsFile="/work/my app/.shipnode/known_hosts" ~/.ssh/known_hosts ~/.ssh/known_hosts2'`,
    );
  });

  it('is unchanged for a server without a project known_hosts', () => {
    expect(rsyncRemoteShell({ port: 2222 })).toBe('ssh -p 2222');
  });
});
