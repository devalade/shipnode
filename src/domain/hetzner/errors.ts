import { Data } from 'effect';

/** `HCLOUD_TOKEN` is not set (or is blank). */
export class HetznerTokenMissing extends Data.TaggedError('HetznerTokenMissing')<{}> {}

/** Hetzner answered with a 4XX/5XX status. */
export class HetznerApiError extends Data.TaggedError('HetznerApiError')<{
  readonly status: number;
  readonly code: string;
  readonly message: string;
  readonly operation: string;
}> {}

/** The network failed, or the answer was not shaped as documented. */
export class HetznerUnexpectedResponse extends Data.TaggedError('HetznerUnexpectedResponse')<{
  readonly operation: string;
  readonly detail: string;
}> {}

/** A wait ran out of time. */
export class HetznerTimeout extends Data.TaggedError('HetznerTimeout')<{
  readonly operation: string;
  readonly seconds: number;
}> {}

/** A named thing (a network, for instance) does not exist at Hetzner. */
export class HetznerNotFound extends Data.TaggedError('HetznerNotFound')<{
  readonly what: string;
}> {}

export type HetznerError =
  | HetznerTokenMissing
  | HetznerApiError
  | HetznerUnexpectedResponse
  | HetznerTimeout
  | HetznerNotFound;

/** One readable line per failure, for the CLI boundary. */
export function describeHetznerError(error: HetznerError): string {
  switch (error._tag) {
    case 'HetznerTokenMissing':
      return 'HCLOUD_TOKEN is not set. Create a Hetzner Cloud API token (read & write) and export it: export HCLOUD_TOKEN=...';
    case 'HetznerApiError': {
      const hint = error.code === 'unauthorized' ? ' (check HCLOUD_TOKEN)' : '';
      return `Hetzner API: ${error.operation} failed (${error.status} ${error.code}): ${error.message}${hint}`;
    }
    case 'HetznerUnexpectedResponse':
      return `Hetzner API: ${error.operation} gave an unexpected answer: ${error.detail}`;
    case 'HetznerTimeout':
      return `Hetzner: ${error.operation} did not finish within ${error.seconds} seconds`;
    case 'HetznerNotFound':
      return `Hetzner: ${error.what} was not found`;
  }
}
