import { readFileSync, existsSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { Result, type Result as ResultType } from 'better-result';
import { Client, ConnectConfig, ClientChannel } from 'ssh2';
import { SshError } from '../../shared/errors.js';
import type { SshConfig, ExecResult } from '../../shared/types.js';
import { RemoteExecutor, type ExecOptions } from '../../domain/remote/executor.js';
import {
  SshAuthenticationUnavailableError,
  SshIdentityFileUnreadableError,
} from '../../shared/result-errors.js';

type SshAuthentication = Pick<ConnectConfig, 'privateKey' | 'agent'>;
type SshAuthenticationError = SshAuthenticationUnavailableError | SshIdentityFileUnreadableError;

interface SshAuthenticationEnvironment {
  sshAuthSock?: string;
  homeDir: string;
}

interface SshAuthenticationFiles {
  exists(path: string): boolean;
  read(path: string): Buffer;
}

const systemAuthenticationFiles: SshAuthenticationFiles = {
  exists: existsSync,
  read: readFileSync,
};

export function defaultIdentityFile(homeDir = homedir(), exists: (path: string) => boolean = existsSync): string | undefined {
  return ['id_ed25519', 'id_ecdsa', 'id_rsa', 'id_dsa']
    .map((name) => join(homeDir, '.ssh', name))
    .find((path) => exists(path));
}

/** Resolve the first usable SSH authentication method without throwing expected failures. */
export function resolveSshAuthentication(
  config: SshConfig,
  environment: SshAuthenticationEnvironment,
  files: SshAuthenticationFiles = systemAuthenticationFiles,
): ResultType<SshAuthentication, SshAuthenticationError> {
  if (config.identityFile && files.exists(config.identityFile)) {
    try {
      return Result.ok({ privateKey: files.read(config.identityFile) });
    } catch (cause: unknown) {
      return Result.err(new SshIdentityFileUnreadableError({ path: config.identityFile, cause }));
    }
  }

  const agent = environment.sshAuthSock;

  const keyPath = defaultIdentityFile(environment.homeDir, (path) => files.exists(path));
  if (keyPath) {
    try {
      return Result.ok({
        ...(agent ? { agent } : {}),
        privateKey: files.read(keyPath),
      });
    } catch (cause: unknown) {
      return Result.err(new SshIdentityFileUnreadableError({ path: keyPath, cause }));
    }
  }

  if (agent) return Result.ok({ agent });

  return Result.err(new SshAuthenticationUnavailableError());
}

const CONNECT_ATTEMPTS = 3;

/**
 * Set by the failover commands: a server is expected to be down, so the
 * commands of this run give up on a silent server quickly. A normal deploy
 * keeps the patient connect, which survives a slow or lossy link.
 */
let expectingDownServers = false;

export function expectDownServers(): void {
  expectingDownServers = true;
}

/** Servers a quick connect got no answer from, in this run. */
const silentHosts = new Set<string>();

// Failures before login that a lossy link causes; nothing has run on the server yet.
const TRANSIENT_CONNECT_ERROR =
  /Timed out while waiting for handshake|Connection lost before handshake|ECONNRESET|closed before ready/;

export interface SshConnectionOptions {
  onReady?: () => void;
  onError?: (err: Error) => void;
}

export class SshConnection extends RemoteExecutor {
  private client: Client;
  private connected = false;

  constructor() {
    super();
    this.client = new Client();
  }

  /**
   * `quick`, in a run that called `expectDownServers()`, gives up on a server
   * that does not answer after 5 seconds instead of 45, and does not wait for
   * it a second time. For a
   * failover, where one server is expected to be down and every second of
   * waiting is a second the app cannot write.
   */
  async connect(config: SshConfig, options: { quick?: boolean } = {}): Promise<void> {
    const quick = options.quick === true && expectingDownServers;
    const attempts = quick ? 1 : CONNECT_ATTEMPTS;
    const address = `${config.host}:${config.port}`;
    if (quick && silentHosts.has(address)) {
      throw new SshError(`${config.host} did not answer a moment ago`);
    }
    const sshConfig: ConnectConfig = {
      host: config.host,
      port: config.port,
      username: config.user,
      readyTimeout: quick ? 5000 : 15000,
      // Long-lived sessions (`deploy --watch`, `monitor`) sit idle between
      // commands; without keepalives a NAT or firewall timeout silently drops
      // the connection and the next exec fails with "Not connected".
      keepaliveInterval: 15000,
      keepaliveCountMax: 6,
    };

    const authentication = resolveSshAuthentication(config, {
      sshAuthSock: process.env['SSH_AUTH_SOCK'],
      homeDir: homedir(),
    });
    if (authentication.isErr()) {
      throw authentication.error;
    }
    Object.assign(sshConfig, authentication.value);

    if (config.proxyMode === 'cloudflare') {
      throw new SshError('Cloudflare Access proxy requires external connector. Use ssh2-http-proxy-agent.');
    }

    for (let attempt = 1; ; attempt++) {
      // A fresh client per attempt and per reconnect (watch sessions do this after
      // an idle drop), so listeners don't accumulate on a client that already ended.
      this.replaceClient();
      try {
        await this.openClient(sshConfig);
        return;
      } catch (error: unknown) {
        const transient = error instanceof Error && TRANSIENT_CONNECT_ERROR.test(error.message);
        if (!transient || attempt >= attempts) {
          if (quick) {
            silentHosts.add(address);
          }
          throw error;
        }
      }
    }
  }

  private replaceClient(): void {
    const discarded = this.client;
    discarded.removeAllListeners();
    // A late socket error without a listener would crash the process.
    discarded.on('error', () => {});
    discarded.end();
    this.client = new Client();
  }

  private openClient(sshConfig: ConnectConfig): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.client.on('ready', () => {
        this.connected = true;
        resolve();
      });

      this.client.on('error', (err) => {
        this.connected = false;
        reject(new SshError(`SSH connection failed: ${err.message}`));
      });

      this.client.on('close', () => {
        this.connected = false;
        reject(new SshError('SSH connection closed before ready'));
      });

      this.client.connect(sshConfig);
    });
  }

  async exec(command: string, options?: ExecOptions): Promise<ExecResult> {
    if (!this.connected) {
      throw new SshError('Not connected to SSH server');
    }

    return new Promise<ExecResult>((resolve, reject) => {
      this.client.exec(command, { pty: options?.pty === true }, (err, stream: ClientChannel) => {
        if (err) {
          return reject(new SshError(`Failed to execute command: ${err.message}`));
        }

        let stdout = '';
        let stderr = '';
        let exitCode = 0;

        stream.on('data', (data: Buffer) => {
          const chunk = data.toString();
          stdout += chunk;
          options?.onData?.(chunk, 'stdout');
        });

        stream.stderr.on('data', (data: Buffer) => {
          const chunk = data.toString();
          stderr += chunk;
          options?.onData?.(chunk, 'stderr');
        });

        const onAbort = (): void => {
          stream.close();
        };
        if (options?.signal?.aborted) onAbort();
        else options?.signal?.addEventListener('abort', onAbort, { once: true });

        // Cleared when the command ends: a pending timer keeps the whole process alive.
        let timer: ReturnType<typeof setTimeout> | undefined;

        stream.on('close', (code: number | undefined) => {
          clearTimeout(timer);
          options?.signal?.removeEventListener('abort', onAbort);
          exitCode = code ?? 1;
          resolve({ stdout: stdout.trim(), stderr: stderr.trim(), exitCode });
        });

        stream.on('error', (err: Error) => {
          clearTimeout(timer);
          reject(new SshError(`Stream error: ${err.message}`));
        });

        if (options?.timeout) {
          timer = setTimeout(() => {
            stream.close();
            reject(new SshError(`Command timed out after ${options.timeout}ms`, undefined, stderr));
          }, options.timeout);
        }
      });
    });
  }

  async testConnection(): Promise<boolean> {
    try {
      const result = await this.exec('echo ok', { timeout: 5000 });
      return result.exitCode === 0 && result.stdout === 'ok';
    } catch {
      return false;
    }
  }

  disconnect(): void {
    this.client.end();
    this.connected = false;
  }

  isConnected(): boolean {
    return this.connected;
  }
}
