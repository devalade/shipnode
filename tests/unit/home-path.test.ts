import { describe, expect, it } from 'vitest';
import { hetzner } from '../../src/domain/hetzner/provider.js';
import { expandHome } from '../../src/shared/home-path.js';

describe('expandHome', () => {
  it('expands a leading ~/ to the home directory', () => {
    expect(expandHome('~/.ssh/id_ed25519', '/home/me')).toBe('/home/me/.ssh/id_ed25519');
    expect(expandHome('~', '/home/me')).toBe('/home/me');
  });

  it('leaves other paths alone', () => {
    expect(expandHome('/keys/id', '/home/me')).toBe('/keys/id');
    expect(expandHome('keys/~/id', '/home/me')).toBe('keys/~/id');
    expect(expandHome('~other/id', '/home/me')).toBe('~other/id');
  });

  it('is applied to the hetzner provider identityFile', () => {
    const provider = hetzner({ type: 'cpx22', location: 'nbg1', sshKeys: ['k'], identityFile: '~/.ssh/id_ed25519' });
    expect(provider.ssh.identityFile).toBe(expandHome('~/.ssh/id_ed25519'));
    expect(provider.ssh.identityFile?.startsWith('~')).toBe(false);
  });
});
