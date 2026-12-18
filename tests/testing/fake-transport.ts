import type { FileTransport, SyncRequest, SyncResult } from '../../src/domain/remote/transport.js';

/** A test adapter satisfying FileTransport. */
export class FakeFileTransport implements FileTransport {
  readonly requests: SyncRequest[] = [];
  result: SyncResult = { stdout: '' };

  async sync(request: SyncRequest): Promise<SyncResult> {
    this.requests.push(request);
    return this.result;
  }

  lastRequest(): SyncRequest | undefined {
    return this.requests[this.requests.length - 1];
  }
}
