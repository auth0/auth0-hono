/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Shared harness for integration tests that need the REAL @auth0/auth0-server-js
 * ServerClient and StatelessStateStore. Only the network is stubbed (`customFetch`):
 * OIDC discovery and /oauth/token. Every token-endpoint request is recorded.
 */
import { CookieTransactionStore, ServerClient, StatelessStateStore, StateData } from '@auth0/auth0-server-js';

export const DOMAIN = 'test.auth0.com';
export const IDENTIFIER = 'appSession';
export const SECRET = 'integration_test_secret_that_is_at_least_32_characters_long';
export const DEFAULT_AUDIENCE = 'https://api.default.example.com';
export const OTHER_AUDIENCE = 'https://api.other.example.com';
export const CONFIGURED_SCOPE = 'openid profile email';

export interface TokenRequest {
  grant_type: string | null;
  refresh_token: string | null;
  audience: string | null;
  scope: string | null;
}

function createCookieHandler() {
  const cookies = new Map<string, string>();
  return {
    setCookie: (name: string, value: string) => void cookies.set(name, value),
    getCookie: (name: string) => cookies.get(name) ?? null,
    getCookies: () => Object.fromEntries(cookies),
    deleteCookie: (name: string) => void cookies.delete(name),
  };
}

async function readBody(input: RequestInfo | URL, init?: RequestInit): Promise<URLSearchParams> {
  if (input instanceof Request) return new URLSearchParams(await input.clone().text());
  const body = init?.body;
  return body instanceof URLSearchParams ? body : new URLSearchParams(String(body ?? ''));
}

/** A minimal per-request Hono context: just the get/set the SDK helpers use. */
export function newRequest(): any {
  const vars = new Map<string, unknown>();
  return { get: (k: string) => vars.get(k), set: (k: string, v: unknown) => void vars.set(k, v) };
}

export interface HarnessOptions {
  /** Seconds until the seeded default-audience token expires (negative = already expired). */
  cachedExpiresIn?: number;
  /** When set, the token endpoint answers with this error instead of a token. */
  tokenError?: { status: number; error: string };
  /** Delay the token endpoint, so concurrent calls overlap. */
  tokenDelayMs?: number;
  /** Fields merged over the seeded session (set a key to `undefined` to remove it). */
  seed?: Partial<StateData> & Record<string, unknown>;
  /** Start with no session in the store at all. */
  noSession?: boolean;
}

export async function createRealServerClient(opts: HarnessOptions = {}) {
  const { cachedExpiresIn = 3600, tokenError, tokenDelayMs = 0, seed: seedOverrides, noSession } = opts;
  const requests: TokenRequest[] = [];
  let issued = 0;

  const customFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

    if (url.endsWith('/.well-known/openid-configuration')) {
      return json({
        issuer: `https://${DOMAIN}/`,
        authorization_endpoint: `https://${DOMAIN}/authorize`,
        token_endpoint: `https://${DOMAIN}/oauth/token`,
        jwks_uri: `https://${DOMAIN}/.well-known/jwks.json`,
      });
    }

    if (url.endsWith('/oauth/token')) {
      const body = await readBody(input, init);
      requests.push({
        grant_type: body.get('grant_type'),
        refresh_token: body.get('refresh_token'),
        audience: body.get('audience'),
        scope: body.get('scope'),
      });
      if (tokenDelayMs) await new Promise((r) => setTimeout(r, tokenDelayMs));
      if (tokenError) return json({ error: tokenError.error, error_description: 'rejected' }, tokenError.status);
      issued += 1;
      return json({
        access_token: `access_${issued}`,
        token_type: 'Bearer',
        expires_in: 3600,
        scope: body.get('scope') ?? CONFIGURED_SCOPE,
      });
    }

    throw new Error(`Unexpected fetch in test: ${url}`);
  }) as typeof fetch;

  const cookieHandler = createCookieHandler();
  const stateStore = new StatelessStateStore({ secret: SECRET, rolling: true }, cookieHandler as any);
  const client = new ServerClient<any>({
    domain: DOMAIN,
    clientId: 'test_client_id',
    clientSecret: 'test_client_secret_xxxxxxxxxxxxxxxxxxxxxxxx',
    authorizationParams: {
      audience: DEFAULT_AUDIENCE,
      scope: CONFIGURED_SCOPE,
      redirect_uri: 'https://app.example.com/auth/callback',
    },
    transactionStore: new CookieTransactionStore({ secret: SECRET }, cookieHandler as any),
    stateStore,
    stateIdentifier: IDENTIFIER,
    customFetch,
  });

  const now = Math.floor(Date.now() / 1000);
  const seed: StateData = {
    user: { sub: 'auth0|integration' },
    idToken: 'eyJ.test.token',
    refreshToken: 'refresh_original',
    tokenSets: [
      {
        accessToken: 'cached_default',
        audience: DEFAULT_AUDIENCE,
        scope: CONFIGURED_SCOPE,
        expiresAt: now + cachedExpiresIn,
      } as any,
    ],
    connectionTokenSets: [],
    internal: { sid: 'sid_1', createdAt: now },
  } as any;
  Object.assign(seed, seedOverrides);
  if (!noSession) {
    await stateStore.set(IDENTIFIER, seed, false, newRequest());
  }

  return {
    client,
    stateStore,
    requests,
    readTokenSets: async () => ((await stateStore.get(IDENTIFIER, newRequest())) as StateData).tokenSets,
  };
}

