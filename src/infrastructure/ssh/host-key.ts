import { Client } from 'ssh2';

/**
 * The public host key a server presents, as the raw SSH key blob. The
 * handshake is stopped as soon as the key is seen, before any login, so no
 * credential is needed or sent.
 */
export function fetchHostKey(host: string, port = 22, timeoutMs = 15000): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const client = new Client();
    let seen: Buffer | undefined;
    const finish = (error?: Error): void => {
      client.removeAllListeners();
      // A late socket error after the handshake was stopped must not crash the process.
      client.on('error', () => undefined);
      client.end();
      if (seen !== undefined) {
        resolve(seen);
      } else {
        reject(error ?? new Error(`${host} closed the connection before it sent a host key`));
      }
    };
    client.on('error', (error) => finish(error));
    client.on('close', () => finish());
    client.on('ready', () => finish());
    client.connect({
      host,
      port,
      username: 'shipnode',
      readyTimeout: timeoutMs,
      hostVerifier: (key: Buffer) => {
        seen = Buffer.from(key);
        return false;
      },
    });
  });
}
