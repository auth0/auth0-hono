/**
 * Integration test: getAccessToken(c, { audience, scope, refresh }) against the
 * real @auth0/auth0-server-js ServerClient and StatelessStateStore.
 *
 * Only the network is stubbed (see test/fixtures/realServerClient.ts). Every request
 * to the token endpoint is recorded, so these tests assert what Auth0 would actually
 * receive and where the returned tokens end up in the session. The unit tests in
 * test/helpers mock the client and only prove the arguments are passed through; this
 * file proves server-js acts on them.
 */
import { beforeEach, describe, expect, it, vi, Mock } from 'vitest';
import { getAccessToken } from '../../src/helpers/getAccessToken';
import { InvalidGrantError } from '../../src/errors';
import {
  CONFIGURED_SCOPE,
  DEFAULT_AUDIENCE,
  HarnessOptions,
  OTHER_AUDIENCE,
  createRealServerClient,
  newRequest,
} from '../fixtures/realServerClient';

vi.mock('../../src/config/index.js', () => ({
  getClient: vi.fn(),
}));

import { getClient } from '../../src/config/index';

async function createHarness(opts: HarnessOptions = {}) {
  const real = await createRealServerClient(opts);
  (getClient as Mock).mockReturnValue({ client: real.client, configuration: { debug: () => {} } });
  return real;
}

describe('Integration: getAccessToken options with real server-js', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('baseline (no options)', () => {
    it('serves a valid cached token without calling the token endpoint', async () => {
      const h = await createHarness();
      const token = await getAccessToken(newRequest());
      expect(token.accessToken).toBe('cached_default');
      expect(h.requests).toHaveLength(0);
    });

    it('refreshes an expired token and sends neither audience nor scope', async () => {
      const h = await createHarness({ cachedExpiresIn: -60 });
      const token = await getAccessToken(newRequest());
      expect(token.accessToken).toBe('access_1');
      expect(h.requests).toHaveLength(1);
      expect(h.requests[0]).toMatchObject({ grant_type: 'refresh_token', refresh_token: 'refresh_original' });
      expect(h.requests[0].audience).toBeNull();
      expect(h.requests[0].scope).toBeNull();
    });
  });

  describe('refresh', () => {
    it('refresh:true exchanges the refresh token even though the cached token is valid', async () => {
      const h = await createHarness();
      const token = await getAccessToken(newRequest(), { refresh: true });
      expect(token.accessToken).toBe('access_1');
      expect(h.requests).toHaveLength(1);
      expect(h.requests[0].grant_type).toBe('refresh_token');
    });

    it('without refresh the same valid token is served from the session (contrast)', async () => {
      const h = await createHarness();
      expect((await getAccessToken(newRequest())).accessToken).toBe('cached_default');
      expect(h.requests).toHaveLength(0);
    });

    it('concurrent refresh:true calls in one request share a single refresh-token exchange', async () => {
      const h = await createHarness({ tokenDelayMs: 25 });
      const c = newRequest();
      const [a, b] = await Promise.all([getAccessToken(c, { refresh: true }), getAccessToken(c, { refresh: true })]);
      expect(a.accessToken).toBe(b.accessToken);
      // Two exchanges with the same refresh token would trip rotation / reuse detection.
      expect(h.requests).toHaveLength(1);
    });

    it('a later call in the same request reuses the token the forced refresh produced', async () => {
      const h = await createHarness();
      const c = newRequest();
      const forced = await getAccessToken(c, { refresh: true });
      const after = await getAccessToken(c);
      expect(after.accessToken).toBe(forced.accessToken);
      expect(h.requests).toHaveLength(1);
    });
  });

  describe('audience', () => {
    it('sends the per-call audience to the token endpoint', async () => {
      const h = await createHarness();
      const token = await getAccessToken(newRequest(), { audience: OTHER_AUDIENCE });
      expect(token.accessToken).toBe('access_1');
      expect(h.requests).toHaveLength(1);
      expect(h.requests[0].audience).toBe(OTHER_AUDIENCE);
    });

    it('stores the new token under its own audience without dropping the default one', async () => {
      const h = await createHarness();
      await getAccessToken(newRequest(), { audience: OTHER_AUDIENCE });
      const tokenSets = await h.readTokenSets();
      expect(tokenSets.map((t) => t.audience).sort()).toEqual([DEFAULT_AUDIENCE, OTHER_AUDIENCE].sort());
      expect(tokenSets.find((t) => t.audience === DEFAULT_AUDIENCE)?.accessToken).toBe('cached_default');
      expect(tokenSets.find((t) => t.audience === OTHER_AUDIENCE)?.accessToken).toBe('access_1');
    });

    it('serves the per-audience token from the session on the next request', async () => {
      const h = await createHarness();
      await getAccessToken(newRequest(), { audience: OTHER_AUDIENCE });
      const again = await getAccessToken(newRequest(), { audience: OTHER_AUDIENCE });
      expect(again.accessToken).toBe('access_1');
      expect(h.requests).toHaveLength(1);
    });

    it('does not hand the default-audience token to a call for another audience', async () => {
      const h = await createHarness();
      const other = await getAccessToken(newRequest(), { audience: OTHER_AUDIENCE });
      const dflt = await getAccessToken(newRequest());
      expect(other.accessToken).not.toBe('cached_default');
      expect(dflt.accessToken).toBe('cached_default');
      expect(h.requests).toHaveLength(1);
    });
  });

  describe('scope', () => {
    it('sends the per-call scope merged with the configured scope', async () => {
      const h = await createHarness();
      await getAccessToken(newRequest(), { scope: 'read:data' });
      expect(h.requests).toHaveLength(1);
      expect(h.requests[0].scope).toBe(`${CONFIGURED_SCOPE} read:data`);
    });

    it('does not duplicate a scope that is already configured', async () => {
      const h = await createHarness();
      await getAccessToken(newRequest(), { scope: 'profile read:data' });
      const sent = h.requests[0].scope!.split(' ');
      expect(sent.sort()).toEqual([...CONFIGURED_SCOPE.split(' '), 'read:data'].sort());
    });

    it('serves a previously fetched scope from the session and refreshes for a new one', async () => {
      const h = await createHarness();
      await getAccessToken(newRequest(), { scope: 'read:data' });
      expect(h.requests).toHaveLength(1);

      await getAccessToken(newRequest(), { scope: 'read:data' });
      expect(h.requests).toHaveLength(1); // cached

      await getAccessToken(newRequest(), { scope: 'write:data' });
      expect(h.requests).toHaveLength(2); // different scope -> new exchange
      expect(h.requests[1].scope).toBe(`${CONFIGURED_SCOPE} write:data`);
    });
  });

  describe('narrower scopes (mergeScopes: false)', () => {
    it('without mergeScopes the call scope is merged with the configured scope', async () => {
      const h = await createHarness();
      await getAccessToken(newRequest(), { scope: 'read:data', refresh: true });
      expect(h.requests[0].scope).toBe(`${CONFIGURED_SCOPE} read:data`);
    });

    it('mergeScopes: false sends the scope alone, so the request is narrower than the login scope', async () => {
      const h = await createHarness();
      const token = await getAccessToken(newRequest(), { scope: 'openid', mergeScopes: false, refresh: true });
      expect(h.requests).toHaveLength(1);
      expect(h.requests[0].scope).toBe('openid');
      expect(token.scope).toBe('openid');
    });

    it('mergeScopes: true is the same request as leaving it out', async () => {
      const h = await createHarness();
      await getAccessToken(newRequest(), { scope: 'read:data', mergeScopes: true, refresh: true });
      expect(h.requests[0].scope).toBe(`${CONFIGURED_SCOPE} read:data`);
    });

    it('mergeScopes without a scope has no effect: no scope is sent', async () => {
      const h = await createHarness();
      await getAccessToken(newRequest(), { mergeScopes: false, refresh: true });
      expect(h.requests).toHaveLength(1);
      expect(h.requests[0].scope).toBeNull();
    });

    it('a scope already covered by a wider cached token is served from the session without narrowing', async () => {
      const h = await createHarness();
      const token = await getAccessToken(newRequest(), { scope: 'openid', mergeScopes: false });
      expect(token.accessToken).toBe('cached_default');
      expect(token.scope).toBe(CONFIGURED_SCOPE);
      expect(h.requests).toHaveLength(0);
    });

    it('a narrower forced refresh replaces the wider token that covered it; the next default call refreshes to restore the full scope', async () => {
      const h = await createHarness();
      await getAccessToken(newRequest(), { scope: 'openid', mergeScopes: false, refresh: true });

      // server-js stores the narrower token in the slot of the wider token it covers.
      const tokenSets = await h.readTokenSets();
      expect(tokenSets.map((t) => t.scope)).toEqual(['openid']);

      // The default request needs the configured scope, which 'openid' does not cover, so it refreshes
      // (sending no scope) and Auth0 answers with the full grant.
      const dflt = await getAccessToken(newRequest());
      expect(dflt.accessToken).toBe('access_2');
      expect(dflt.scope).toBe(CONFIGURED_SCOPE);
      expect(h.requests).toHaveLength(2);
      expect(h.requests[1].scope).toBeNull();
    });

    it('serves a previously fetched narrower token from the session on the next request', async () => {
      const h = await createHarness();
      await getAccessToken(newRequest(), { scope: 'openid', mergeScopes: false, refresh: true });
      expect(h.requests).toHaveLength(1);
      // Same request shape, without refresh: the stored narrower token is found again.
      const again = await getAccessToken(newRequest(), { scope: 'openid', mergeScopes: false });
      expect(again.scope).toBe('openid');
      expect(h.requests).toHaveLength(1);
    });

    it('narrows for another audience: audience and the scope alone are sent', async () => {
      const h = await createHarness();
      const token = await getAccessToken(newRequest(), { audience: OTHER_AUDIENCE, scope: 'read:data', mergeScopes: false });
      expect(h.requests).toHaveLength(1);
      expect(h.requests[0]).toMatchObject({ audience: OTHER_AUDIENCE, scope: 'read:data' });
      expect(token.scope).toBe('read:data');
    });

    it('a scope the grant does not cover is still sent alone; what is granted is up to Auth0', async () => {
      const h = await createHarness();
      await getAccessToken(newRequest(), { scope: 'phone', mergeScopes: false });
      expect(h.requests).toHaveLength(1);
      expect(h.requests[0].scope).toBe('phone');
    });
  });

  describe('combined options', () => {
    it('sends audience and scope together, and refresh forces the exchange', async () => {
      const h = await createHarness();
      await getAccessToken(newRequest(), { audience: OTHER_AUDIENCE, scope: 'read:data', refresh: true });
      expect(h.requests).toHaveLength(1);
      expect(h.requests[0]).toMatchObject({
        grant_type: 'refresh_token',
        audience: OTHER_AUDIENCE,
        scope: `${CONFIGURED_SCOPE} read:data`,
      });
    });
  });

  describe('per-request cache keys', () => {
    it('different audiences in one request get different tokens and two exchanges', async () => {
      const h = await createHarness({ tokenDelayMs: 10 });
      const c = newRequest();
      const [a, b] = await Promise.all([
        getAccessToken(c, { audience: 'https://api.a.example.com' }),
        getAccessToken(c, { audience: 'https://api.b.example.com' }),
      ]);
      expect(a.accessToken).not.toBe(b.accessToken);
      expect(h.requests.map((r) => r.audience).sort()).toEqual(['https://api.a.example.com', 'https://api.b.example.com']);
    });

    it('the same audience and scope in one request share one exchange', async () => {
      const h = await createHarness({ tokenDelayMs: 10 });
      const c = newRequest();
      const [a, b] = await Promise.all([
        getAccessToken(c, { audience: OTHER_AUDIENCE, scope: 'read:data' }),
        getAccessToken(c, { audience: OTHER_AUDIENCE, scope: 'read:data' }),
      ]);
      expect(a.accessToken).toBe(b.accessToken);
      expect(h.requests).toHaveLength(1);
    });

    it('does not mix up audience/scope pairs whose joined strings are identical', async () => {
      // "https://api" + "read:data" and "https://api:read" + "data" both join to
      // "https://api:read:data". They are different requests and must not share a cache entry.
      const h = await createHarness({ tokenDelayMs: 10 });
      const c = newRequest();
      const [a, b] = await Promise.all([
        getAccessToken(c, { audience: 'https://api', scope: 'read:data' }),
        getAccessToken(c, { audience: 'https://api:read', scope: 'data' }),
      ]);
      expect(a.accessToken).not.toBe(b.accessToken);
      expect(h.requests).toHaveLength(2);
    });
  });

  describe('errors', () => {
    it('maps an invalid_grant from the token endpoint to InvalidGrantError', async () => {
      await createHarness({ cachedExpiresIn: -60, tokenError: { status: 400, error: 'invalid_grant' } });
      await expect(getAccessToken(newRequest(), { audience: OTHER_AUDIENCE })).rejects.toBeInstanceOf(InvalidGrantError);
    });

    it('clears the failed entry so a retry in the same request calls the endpoint again', async () => {
      const h = await createHarness({ tokenError: { status: 400, error: 'invalid_grant' } });
      const c = newRequest();
      await expect(getAccessToken(c, { audience: OTHER_AUDIENCE })).rejects.toThrow();
      await expect(getAccessToken(c, { audience: OTHER_AUDIENCE })).rejects.toThrow();
      expect(h.requests).toHaveLength(2);
    });

    it('a failed forced refresh does not poison later non-forced calls in the same request', async () => {
      const h = await createHarness({ tokenError: { status: 400, error: 'invalid_grant' } });
      const c = newRequest();
      await expect(getAccessToken(c, { refresh: true })).rejects.toThrow();
      // The cached default token is still valid and needs no exchange.
      const token = await getAccessToken(c);
      expect(token.accessToken).toBe('cached_default');
      expect(h.requests).toHaveLength(1);
    });
  });
});
