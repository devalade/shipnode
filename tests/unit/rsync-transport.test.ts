import { describe, it, expect, vi, beforeEach } from 'vitest';
import { RsyncTransport } from '../../src/infrastructure/ssh/rsync.js';

vi.mock('execa', () => ({
  execa: vi.fn().mockResolvedValue({ stdout: 'ok', stderr: '', exitCode: 0 }),
}));

const { execa } = await import('execa');
const mockedExeca = vi.mocked(execa);

const SSH = { host: '1.2.3.4', user: 'deploy', port: 22 };
const SSH_CUSTOM_PORT = { host: '1.2.3.4', user: 'deploy', port: 2222 };

const DEFAULT_EXCLUDES = [
  '--exclude', 'node_modules',
  '--exclude', '.env',
  '--exclude', '.git',
  '--exclude', '.gitignore',
  '--exclude', 'shipnode.config.ts',
  '--exclude', '*.log',
  '--exclude', '.shipnode',
  '--exclude', 'dist',
  '--exclude', '.DS_Store',
];

beforeEach(() => {
  vi.clearAllMocks();
  mockedExeca.mockResolvedValue({ stdout: 'ok', stderr: '', exitCode: 0 } as never);
});

describe('RsyncTransport arg equivalence', () => {
  it('builds the identical arg list to the old backend stage rsync', async () => {
    const transport = new RsyncTransport(SSH);

    await transport.sync({
      sources: ['/local/project/'],
      destination: '/var/www/app/releases/abc/',
      stream: true,
      checksum: true,
      copyDests: ['../../current', '../../../admin/current'],
      excludes: [
        'node_modules',
        '.env',
        '.git',
        '.gitignore',
        'shipnode.config.ts',
        '*.log',
        '.shipnode',
        'dist',
        '.DS_Store',
      ],
      excludeFrom: '/local/project/.shipnodeignore',
    });

    expect(mockedExeca).toHaveBeenCalledWith(
      'rsync',
      [
        '-avz',
        '--progress',
        '--checksum',
        '--copy-dest=../../current',
        '--copy-dest=../../../admin/current',
        '-e', 'ssh -p 22',
        ...DEFAULT_EXCLUDES,
        '--exclude-from', '/local/project/.shipnodeignore',
        '/local/project/',
        'deploy@1.2.3.4:/var/www/app/releases/abc/',
      ],
      { stdio: 'inherit' },
    );
  });

  it('builds the identical arg list to the old frontend stage rsync', async () => {
    const transport = new RsyncTransport(SSH_CUSTOM_PORT);

    await transport.sync({
      sources: ['/local/project/dist/'],
      destination: '/var/www/app/releases/abc/',
      stream: true,
      checksum: true,
      copyDests: ['../../current'],
      delete: true,
      excludes: ['shared/', '.shipnode/', 'releases/', 'current'],
    });

    expect(mockedExeca).toHaveBeenCalledWith(
      'rsync',
      [
        '-avz',
        '--progress',
        '--checksum',
        '--copy-dest=../../current',
        '--delete',
        '-e', 'ssh -p 2222',
        '--exclude', 'shared/',
        '--exclude', '.shipnode/',
        '--exclude', 'releases/',
        '--exclude', 'current',
        '/local/project/dist/',
        'deploy@1.2.3.4:/var/www/app/releases/abc/',
      ],
      { stdio: 'inherit' },
    );
  });

  it('builds the identical arg list to the old prebuilt stage rsync', async () => {
    const transport = new RsyncTransport(SSH);

    await transport.sync({
      sources: ['./.output', './package.json'],
      destination: '/var/www/app/releases/r1/apps/hub/',
      cwd: '/local/repo/apps/hub',
      stream: true,
      relative: true,
    });

    expect(mockedExeca).toHaveBeenCalledWith(
      'rsync',
      [
        '-avz',
        '--progress',
        '-R',
        '-e', 'ssh -p 22',
        './.output',
        './package.json',
        'deploy@1.2.3.4:/var/www/app/releases/r1/apps/hub/',
      ],
      { cwd: '/local/repo/apps/hub', stdio: 'inherit' },
    );
  });

  it('builds the identical arg list to the old hot-sync backend full rsync', async () => {
    const transport = new RsyncTransport(SSH_CUSTOM_PORT);

    await transport.sync({
      sources: ['/local/project/'],
      destination: '/var/www/api/current/',
      verbose: false,
      compress: false,
      outFormat: '%n',
      excludes: [
        'node_modules',
        '.env',
        '.git',
        '.gitignore',
        'shipnode.config.ts',
        '*.log',
        '.shipnode',
        'dist',
        '.DS_Store',
      ],
    });

    expect(mockedExeca.mock.calls[0]?.[0]).toBe('rsync');
    expect(mockedExeca.mock.calls[0]?.[1]).toEqual([
      '-a',
      '--out-format=%n',
      '-e', 'ssh -p 2222',
      ...DEFAULT_EXCLUDES,
      '/local/project/',
      'deploy@1.2.3.4:/var/www/api/current/',
    ]);
  });

  it('builds the identical arg list to the old hot-sync backend incremental rsync', async () => {
    const transport = new RsyncTransport(SSH_CUSTOM_PORT);

    await transport.sync({
      sources: ['/local/project/'],
      destination: '/var/www/api/current/',
      verbose: false,
      compress: false,
      outFormat: '%n',
      excludes: [
        'node_modules',
        '.env',
        '.git',
        '.gitignore',
        'shipnode.config.ts',
        '*.log',
        '.shipnode',
        'dist',
        '.DS_Store',
      ],
      recursive: true,
      filesFrom: '/tmp/shipnode-watch/files.txt',
    });

    expect(mockedExeca.mock.calls[0]?.[0]).toBe('rsync');
    expect(mockedExeca.mock.calls[0]?.[1]).toEqual([
      '-a',
      '--out-format=%n',
      '-e', 'ssh -p 2222',
      ...DEFAULT_EXCLUDES,
      '-r',
      '--files-from', '/tmp/shipnode-watch/files.txt',
      '/local/project/',
      'deploy@1.2.3.4:/var/www/api/current/',
    ]);
  });

  it('builds the identical arg list to the old hot-sync frontend rsync', async () => {
    const transport = new RsyncTransport(SSH_CUSTOM_PORT);

    await transport.sync({
      sources: ['/local/project/dist/'],
      destination: '/var/www/api/current/',
      verbose: false,
      compress: false,
      delete: true,
      outFormat: '%n',
      excludes: ['shared/', '.shipnode/', 'releases/', 'current'],
    });

    expect(mockedExeca.mock.calls[0]?.[0]).toBe('rsync');
    expect(mockedExeca.mock.calls[0]?.[1]).toEqual([
      '-a',
      '--delete',
      '--out-format=%n',
      '-e', 'ssh -p 2222',
      '--exclude', 'shared/',
      '--exclude', '.shipnode/',
      '--exclude', 'releases/',
      '--exclude', 'current',
      '/local/project/dist/',
      'deploy@1.2.3.4:/var/www/api/current/',
    ]);
  });

  it('maps dryRun and itemize to rsync flags', async () => {
    const transport = new RsyncTransport(SSH);

    await transport.sync({
      sources: ['/local/project/'],
      destination: '/var/www/app/releases/abc/',
      dryRun: true,
      itemize: true,
    });

    const args = mockedExeca.mock.calls[0]?.[1] ?? [];
    expect(args).toContain('--dry-run');
    expect(args).toContain('--itemize-changes');
    expect(args).not.toContain('--progress');
  });

  it('brackets an IPv6 host in the rsync target and keeps IPv4 unchanged', async () => {
    const ipv6 = new RsyncTransport({ host: '2001:db8::1', user: 'deploy', port: 22 });
    await ipv6.sync({ sources: ['/local/project/'], destination: '/var/www/app/' });

    const ipv6Args = mockedExeca.mock.calls[0]?.[1] ?? [];
    expect(ipv6Args[ipv6Args.length - 1]).toBe('deploy@[2001:db8::1]:/var/www/app/');

    vi.clearAllMocks();
    const ipv4 = new RsyncTransport(SSH);
    await ipv4.sync({ sources: ['/local/project/'], destination: '/var/www/app/' });

    const ipv4Args = mockedExeca.mock.calls[0]?.[1] ?? [];
    expect(ipv4Args[ipv4Args.length - 1]).toBe('deploy@1.2.3.4:/var/www/app/');
  });
});
