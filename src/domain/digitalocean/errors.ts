import { Data } from 'effect';

/** `DIGITALOCEAN_ACCESS_TOKEN` is not set (or is blank). */
export class DigitalOceanTokenMissing extends Data.TaggedError('DigitalOceanTokenMissing')<{}> {}

/** DigitalOcean answered with a 4XX/5XX status. */
export class DigitalOceanApiError extends Data.TaggedError('DigitalOceanApiError')<{
  readonly status: number;
  readonly code: string;
  readonly message: string;
  readonly operation: string;
}> {}

/** The network failed, or the answer was not shaped as documented. */
export class DigitalOceanUnexpectedResponse extends Data.TaggedError('DigitalOceanUnexpectedResponse')<{
  readonly operation: string;
  readonly detail: string;
}> {}

/** A wait ran out of time. */
export class DigitalOceanTimeout extends Data.TaggedError('DigitalOceanTimeout')<{
  readonly operation: string;
  readonly seconds: number;
}> {}

/** A named thing (an SSH key, for instance) does not exist at DigitalOcean. */
export class DigitalOceanNotFound extends Data.TaggedError('DigitalOceanNotFound')<{
  readonly what: string;
}> {}

export type DigitalOceanError =
  | DigitalOceanTokenMissing
  | DigitalOceanApiError
  | DigitalOceanUnexpectedResponse
  | DigitalOceanTimeout
  | DigitalOceanNotFound;

/** One readable line per failure, for the CLI boundary. */
export function describeDigitalOceanError(error: DigitalOceanError): string {
  switch (error._tag) {
    case 'DigitalOceanTokenMissing':
      return 'DIGITALOCEAN_ACCESS_TOKEN is not set. Create a DigitalOcean API token (read and write scopes) and export it: export DIGITALOCEAN_ACCESS_TOKEN=...';
    case 'DigitalOceanApiError': {
      const hint = error.status === 401 ? ' (check DIGITALOCEAN_ACCESS_TOKEN)' : '';
      return `DigitalOcean API: ${error.operation} failed (${error.status} ${error.code}): ${error.message}${hint}`;
    }
    case 'DigitalOceanUnexpectedResponse':
      return `DigitalOcean API: ${error.operation} gave an unexpected answer: ${error.detail}`;
    case 'DigitalOceanTimeout':
      return `DigitalOcean: ${error.operation} did not finish within ${error.seconds} seconds`;
    case 'DigitalOceanNotFound':
      return `DigitalOcean: ${error.what} was not found`;
  }
}
