import { Data } from 'effect';

/** A local command (build, `orange deploy --dry-run`, rsync) exited non-zero. */
export class LocalCommandFailed extends Data.TaggedError('LocalCommandFailed')<{
  readonly command: string;
  readonly detail: string;
}> {}

/** A command on the server exited non-zero. */
export class RemoteCommandFailed extends Data.TaggedError('RemoteCommandFailed')<{
  readonly step: string;
  readonly detail: string;
}> {}

/** The project has no local `orange` binary (the `open-orange` package). */
export class OrangeNotInstalled extends Data.TaggedError('OrangeNotInstalled')<{
  readonly cwd: string;
}> {}

/** The wrangler config uses a binding OpenOrange cannot run. */
export class UnsupportedBinding extends Data.TaggedError('UnsupportedBinding')<{
  readonly bindings: ReadonlyArray<string>;
}> {}

/** Docker is missing on the server, so the Rivet engine cannot start. */
export class DockerMissing extends Data.TaggedError('DockerMissing')<{
  readonly host: string;
}> {}

/** The Rivet engine did not answer its health check in time. */
export class EngineUnhealthy extends Data.TaggedError('EngineUnhealthy')<{
  readonly detail: string;
}> {}

export type OrangeError =
  | LocalCommandFailed
  | RemoteCommandFailed
  | OrangeNotInstalled
  | UnsupportedBinding
  | DockerMissing
  | EngineUnhealthy;

/** One readable line per failure, for the CLI boundary. */
export function describeOrangeError(error: OrangeError): string {
  switch (error._tag) {
    case 'LocalCommandFailed':
      return `${error.command} failed:\n${error.detail}`;
    case 'RemoteCommandFailed':
      return `${error.step} failed on the server:\n${error.detail}`;
    case 'OrangeNotInstalled':
      return `No local orange binary in ${error.cwd}. Install it: pnpm add -D open-orange`;
    case 'UnsupportedBinding':
      return `OpenOrange cannot run these bindings: ${error.bindings.join(', ')}. Remove them from the wrangler config.`;
    case 'DockerMissing':
      return `Docker is not installed on ${error.host}; the Rivet engine needs it. Run: shipnode setup`;
    case 'EngineUnhealthy':
      return `The Rivet engine did not become healthy: ${error.detail}`;
  }
}
