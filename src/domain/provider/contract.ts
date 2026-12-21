/**
 * The provider contract (ADR 0024): what `shipnode scale` and `shipnode autoscale`
 * need from whoever creates servers. Plain objects and Promises, no Effect and
 * nothing from ShipNode's internals, so anyone can write a provider.
 */

/** A server as a provider describes it. */
export interface ProvidedServer {
  /** The provider's own id for the server. Opaque to ShipNode; stored as text. */
  id: string;
  /** The server's name. ShipNode names the servers it creates `<project>-<fleet>-<n>`. */
  name: string;
  /** The public address ShipNode logs in to; undefined while the provider has none. */
  host: string | undefined;
  /** The address on the fleet's private network, when the provider has one. */
  privateAddress: string | undefined;
  /** When the provider created the server (ISO 8601); undefined when it does not say. */
  created: string | undefined;
  /** True from creation until `markReady`: created, but not yet set up, deployed and serving. */
  pending: boolean;
  /** Autoscale passes in a row the server was dead, as stored by `setSilentPasses`; absent means 0. */
  silentPasses?: number;
}

/** Who is asking: one project, one fleet, and the environment to read credentials from. */
export interface ProviderContext {
  /** The project name. A provider marks every server it creates as this project's. */
  project: string;
  /** The fleet name. A provider marks every server it creates as this fleet's. */
  fleet: string;
  /** The process environment. A provider reads its credentials from here and nowhere else. */
  env: Record<string, string | undefined>;
}

/**
 * A provider, as a fleet declares it with `.provider(...)`. Creating servers is
 * the provider's job; the plan, the order of steps, the state file, setup,
 * deploy, the balancer and the confirmation before deleting stay ShipNode's.
 */
export interface ServerProvider {
  /** Short name shown to the user in plans and messages. */
  name: string;
  /** How ShipNode logs in to servers this provider creates. */
  ssh: { user: string; identityFile?: string };
  /**
   * Wrong settings, found without a network call and without credentials. One
   * sentence per problem; an empty list means the settings are usable.
   */
  problems(): string[];
  /**
   * Open a session for one project and fleet. Credentials are read from
   * `context.env` here, kept only in the session, and never written to a file,
   * a log or an error message. A missing credential makes this reject with a
   * message that says which variable to set.
   */
  connect(context: ProviderContext): Promise<ProviderSession>;
}

/** One connection to a provider, for one project and one fleet. */
export interface ProviderSession {
  /**
   * ONLY the servers this project and this fleet own, however the provider marks
   * ownership. Never a server of another project, another fleet, or nobody.
   */
  list(): Promise<ProvidedServer[]>;
  /**
   * Create a server with this name, owned by this project and fleet and marked
   * pending. Resolves only when the server runs and has an address; rejects with
   * a message that says what the provider did before failing.
   */
  create(name: string): Promise<ProvidedServer>;
  /**
   * Take the pending mark off a server. Changes that mark only. Rejects, and
   * changes nothing, for a server this provider does not own for this project
   * and fleet.
   */
  markReady(server: ProvidedServer): Promise<void>;
  /**
   * Store how many passes in a row the server was dead; 0 removes the mark.
   * Changes that mark only. Rejects, and changes nothing, for a server this
   * provider does not own for this project and fleet. Optional: without it a
   * fleet cannot use `replaceAfter`.
   */
  setSilentPasses?(server: ProvidedServer, passes: number): Promise<void>;
  /**
   * Delete a server. A server that is already gone counts as deleted. Rejects,
   * and deletes nothing, for a server this provider does not own for this
   * project and fleet.
   */
  destroy(server: ProvidedServer): Promise<void>;
}
