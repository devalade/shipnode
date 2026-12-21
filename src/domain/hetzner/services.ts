import { Context, Effect } from 'effect';
import { HetznerApiError, HetznerTokenMissing, HetznerUnexpectedResponse } from './errors.js';

type ApiFailure = HetznerApiError | HetznerUnexpectedResponse;

export const DEFAULT_ENDPOINT = 'https://api.hetzner.cloud/v1';

export interface HetznerRequest {
  readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  /** Path under the endpoint, starting with `/`, query string included. */
  readonly path: string;
  readonly body?: unknown;
}

export interface HetznerResponse {
  readonly status: number;
  readonly json: unknown;
}

/** The Hetzner Cloud API, as seen by the client functions. */
export class HetznerHttp extends Context.Service<HetznerHttp, {
  readonly request: (
    input: HetznerRequest,
  ) => Effect.Effect<HetznerResponse, HetznerApiError | HetznerUnexpectedResponse>;
}>()('shipnode/hetzner/HetznerHttp') {}

/** Waiting, so tests do not have to. */
export class Sleep extends Context.Service<Sleep, {
  readonly sleep: (ms: number) => Effect.Effect<void>;
}>()('shipnode/hetzner/Sleep') {}

export function sleepFrom(sleep: (ms: number) => Promise<void>): Sleep['Service'] {
  return { sleep: (ms) => Effect.promise(() => sleep(ms)) };
}

export function realSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function parseJson(text: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

function errorBody(json: unknown): { code: string; message: string } | undefined {
  if (typeof json !== 'object' || json === null || !('error' in json)) {
    return undefined;
  }
  const error = json.error;
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  const code = 'code' in error && typeof error.code === 'string' ? error.code : undefined;
  const message = 'message' in error && typeof error.message === 'string' ? error.message : undefined;
  if (code === undefined && message === undefined) {
    return undefined;
  }
  return { code: code ?? 'unknown', message: message ?? '' };
}

/** The live HTTP service. The token goes in one header and in no message. */
export function hetznerHttpFrom(options: {
  readonly token: string;
  readonly endpoint?: string;
  readonly fetch?: typeof fetch;
}): HetznerHttp['Service'] {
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
          new HetznerUnexpectedResponse({
            operation,
            detail: redact(`request failed: ${cause instanceof Error ? cause.message : String(cause)}`),
          }),
      }).pipe(
        Effect.flatMap(({ status, text }): Effect.Effect<HetznerResponse, ApiFailure> => {
          const parsed = parseJson(text);
          if (status < 200 || status >= 300) {
            const body = parsed.ok ? errorBody(parsed.value) : undefined;
            return Effect.fail(new HetznerApiError({
              status,
              code: body?.code ?? `http_${status}`,
              message: redact(body?.message ?? (text.trim().slice(0, 200) || `HTTP ${status}`)),
              operation,
            }));
          }
          if (!parsed.ok) {
            return Effect.fail(new HetznerUnexpectedResponse({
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

/** Reads `HCLOUD_TOKEN`. */
export function tokenFromEnv(
  env: Record<string, string | undefined>,
): Effect.Effect<string, HetznerTokenMissing> {
  const token = trimmed(env, 'HCLOUD_TOKEN');
  return token === undefined ? Effect.fail(new HetznerTokenMissing()) : Effect.succeed(token);
}

/** Reads `HCLOUD_ENDPOINT` (an override for tests). */
export function endpointFromEnv(env: Record<string, string | undefined>): string | undefined {
  return trimmed(env, 'HCLOUD_ENDPOINT');
}
