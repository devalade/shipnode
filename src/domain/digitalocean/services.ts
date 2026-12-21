import { Context, Effect } from 'effect';
import { DigitalOceanApiError, DigitalOceanTokenMissing, DigitalOceanUnexpectedResponse } from './errors.js';

type ApiFailure = DigitalOceanApiError | DigitalOceanUnexpectedResponse;

export const DEFAULT_ENDPOINT = 'https://api.digitalocean.com/v2';

export interface DigitalOceanRequest {
  readonly method: 'GET' | 'POST' | 'DELETE';
  /** Path under the endpoint, starting with `/`, query string included. */
  readonly path: string;
  readonly body?: unknown;
}

export interface DigitalOceanResponse {
  readonly status: number;
  /** Undefined for a 204 answer. */
  readonly json: unknown;
}

/** The DigitalOcean API, as seen by the client functions. */
export class DigitalOceanHttp extends Context.Service<DigitalOceanHttp, {
  readonly request: (
    input: DigitalOceanRequest,
  ) => Effect.Effect<DigitalOceanResponse, DigitalOceanApiError | DigitalOceanUnexpectedResponse>;
}>()('shipnode/digitalocean/DigitalOceanHttp') {}

function parseJson(text: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

function errorBody(json: unknown): { code: string; message: string } | undefined {
  if (typeof json !== 'object' || json === null) {
    return undefined;
  }
  const code = 'id' in json && typeof json.id === 'string' ? json.id : undefined;
  const message = 'message' in json && typeof json.message === 'string' ? json.message : undefined;
  if (code === undefined && message === undefined) {
    return undefined;
  }
  return { code: code ?? 'unknown', message: message ?? '' };
}

/** The live HTTP service. The token goes in one header and in no message. */
export function digitalOceanHttpFrom(options: {
  readonly token: string;
  readonly endpoint?: string;
  readonly fetch?: typeof fetch;
}): DigitalOceanHttp['Service'] {
  const endpoint = (options.endpoint ?? DEFAULT_ENDPOINT).replace(/\/+$/, '');
  const doFetch = options.fetch ?? fetch;
  const redact = (text: string): string =>
    options.token === '' ? text : text.split(options.token).join('***');

  return {
    request: (input) => {
      const operation = `${input.method} ${input.path.split('?')[0] ?? input.path}`;
      const headers: Record<string, string> = {
        Authorization: `Bearer ${options.token}`,
        Accept: 'application/json',
      };
      if (input.body !== undefined) {
        headers['Content-Type'] = 'application/json';
      }
      return Effect.tryPromise({
        try: async () => {
          const response = await doFetch(`${endpoint}${input.path}`, {
            method: input.method,
            headers,
            ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
          });
          return { status: response.status, text: await response.text() };
        },
        catch: (cause) =>
          new DigitalOceanUnexpectedResponse({
            operation,
            detail: redact(`request failed: ${cause instanceof Error ? cause.message : String(cause)}`),
          }),
      }).pipe(
        Effect.flatMap(({ status, text }): Effect.Effect<DigitalOceanResponse, ApiFailure> => {
          if (status === 204) {
            return Effect.succeed({ status, json: undefined });
          }
          const parsed = parseJson(text);
          if (status < 200 || status >= 300) {
            const body = parsed.ok ? errorBody(parsed.value) : undefined;
            return Effect.fail(new DigitalOceanApiError({
              status,
              code: body?.code ?? `http_${status}`,
              message: redact(body?.message ?? (text.trim().slice(0, 200) || `HTTP ${status}`)),
              operation,
            }));
          }
          if (!parsed.ok) {
            return Effect.fail(new DigitalOceanUnexpectedResponse({
              operation,
              detail: `HTTP ${status} body is not JSON`,
            }));
          }
          return Effect.succeed({ status, json: parsed.value });
        }),
      );
    },
  };
}

function trimmed(env: Record<string, string | undefined>, key: string): string | undefined {
  const value = env[key]?.trim();
  return value === undefined || value === '' ? undefined : value;
}

/** Reads `DIGITALOCEAN_ACCESS_TOKEN`. */
export function tokenFromEnv(
  env: Record<string, string | undefined>,
): Effect.Effect<string, DigitalOceanTokenMissing> {
  const token = trimmed(env, 'DIGITALOCEAN_ACCESS_TOKEN');
  return token === undefined ? Effect.fail(new DigitalOceanTokenMissing()) : Effect.succeed(token);
}

/** Reads `DIGITALOCEAN_ENDPOINT` (an override for tests). */
export function endpointFromEnv(env: Record<string, string | undefined>): string | undefined {
  return trimmed(env, 'DIGITALOCEAN_ENDPOINT');
}
