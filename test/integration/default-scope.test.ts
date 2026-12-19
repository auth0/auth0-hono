/**
 * Integration test: the scope sent to /authorize.
 *
 * The SDK does not set a default scope of its own. With no `authorizationParams.scope`,
 * the real @auth0/auth0-server-js client applies its default
 * (`openid profile email offline_access`), so sessions receive a refresh token.
 * An explicit scope is sent exactly as configured; the SDK adds nothing to it.
 *
 * Real Hono app, real auth0() middleware and real server-js. Only the network is stubbed
 * (OIDC discovery).
 */
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { auth0 } from '../../src/index';

const DOMAIN = 'test.auth0.com';

const discoveryFetch = (async (input: RequestInfo | URL) => {
  const url = input instanceof Request ? input.url : String(input);
  if (url.endsWith('/.well-known/openid-configuration')) {
    return new Response(
      JSON.stringify({
        issuer: `https://${DOMAIN}/`,
        authorization_endpoint: `https://${DOMAIN}/authorize`,
        token_endpoint: `https://${DOMAIN}/oauth/token`,
        jwks_uri: `https://${DOMAIN}/.well-known/jwks.json`,
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }
  throw new Error(`Unexpected fetch in test: ${url}`);
}) as typeof fetch;

async function authorizeParams(authorizationParams?: Record<string, unknown>): Promise<URLSearchParams> {
  const app = new Hono();
  app.use(
    auth0({
      domain: DOMAIN,
      clientID: 'test_client_id',
      clientSecret: 'test_client_secret_xxxxxxxxxxxxxxxxxxxxxxxx',
      baseURL: 'https://app.example.com',
      session: { secret: 'integration_test_secret_that_is_at_least_32_characters_long' },
      fetch: discoveryFetch,
      ...(authorizationParams ? { authorizationParams } : {}),
    })
  );

  const res = await app.request('https://app.example.com/auth/login');
  expect(res.status).toBe(302);
  const location = res.headers.get('location');
  expect(location).toBeTruthy();
  return new URL(location as string).searchParams;
}

describe('Integration: scope sent to /authorize', () => {
  it('uses the server-js default (including offline_access) when no scope is configured', async () => {
    const params = await authorizeParams();
    expect(params.get('scope')?.split(' ').sort()).toEqual(['email', 'offline_access', 'openid', 'profile']);
  });

  it('also uses the server-js default when authorizationParams is given without a scope', async () => {
    const params = await authorizeParams({ audience: 'https://api.example.com' });
    expect(params.get('scope')?.split(' ').sort()).toEqual(['email', 'offline_access', 'openid', 'profile']);
    expect(params.get('audience')).toBe('https://api.example.com');
  });

  it('sends an explicit scope exactly as configured, without adding offline_access', async () => {
    const params = await authorizeParams({ scope: 'openid profile' });
    expect(params.get('scope')).toBe('openid profile');
  });

  it('sends offline_access when the developer configures it', async () => {
    const params = await authorizeParams({ scope: 'openid email offline_access read:data' });
    expect(params.get('scope')).toBe('openid email offline_access read:data');
  });
});
