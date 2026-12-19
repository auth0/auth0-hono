/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Parity test: for the same input, the SDK's getAccessToken(c, options) must behave
 * exactly like the raw @auth0/auth0-server-js ServerClient.getAccessToken(options, c).
 *
 * Each case is run twice on identical, freshly seeded sessions: once through the raw
 * server-js client, once through the SDK helper. We compare what reaches the token
 * endpoint, the token that comes back, and what is left in the session afterwards.
 * The server-js client is real; only the network is stubbed (test/fixtures/realServerClient.ts).
 */
import { beforeEach, describe, expect, it, vi, Mock } from 'vitest';
import { getAccessToken } from '../../src/helpers/getAccessToken';
import type { GetAccessTokenOptions } from '../../src/helpers/getAccessToken';
import {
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

type Outcome =
  | { ok: true; token: { accessToken: string; audience?: string; scope?: string } }
  | { ok: false; name: string; code?: string; status?: number };

async function run(harness: HarnessOptions, call: 'raw' | 'sdk', options?: GetAccessTokenOptions) {
  const real = await createRealServerClient(harness);
  (getClient as Mock).mockReturnValue({ client: real.client, configuration: { debug: () => {} } });

  let outcome: Outcome;
  try {
    const token =
      call === 'raw'
        ? await real.client.getAccessToken((options ?? {}) as any, newRequest())
        : await getAccessToken(newRequest(), options);
    outcome = { ok: true, token: { accessToken: token.accessToken, audience: token.audience, scope: token.scope } };
  } catch (err: any) {
    outcome = { ok: false, name: err?.constructor?.name, code: err?.code, status: err?.status };
  }

  // What is left in the session afterwards (tolerates a missing session).
  const tokenSets = await real
    .readTokenSets()
    .then((sets) =>
      sets.map((t: any) => ({ accessToken: t.accessToken, audience: t.audience, scope: t.scope, requestedScope: t.requestedScope }))
    )
    .catch(() => null);

  return { outcome, requests: real.requests, tokenSets };
}

describe('Parity: SDK getAccessToken vs raw server-js getAccessToken', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const cases: Array<[string, GetAccessTokenOptions | undefined]> = [
    ['no options', undefined],
    ['empty options', {}],
    ['undefined fields', { audience: undefined, scope: undefined, refresh: undefined }],
    ['audience', { audience: OTHER_AUDIENCE }],
    ['empty-string audience', { audience: '' }],
    ['the configured audience, explicitly', { audience: DEFAULT_AUDIENCE }],
    ['scope', { scope: 'read:data' }],
    ['empty-string scope', { scope: '' }],
    ['scope with extra whitespace and a configured scope', { scope: '  profile   read:data ' }],
    ['scope already covered by the configured one', { scope: 'openid profile' }],
    ['scope in a different order than before', { scope: 'data:read read:data' }],
    ['audience and scope', { audience: OTHER_AUDIENCE, scope: 'read:data' }],
    ['narrower scope: mergeScopes false', { scope: 'openid', mergeScopes: false }],
    ['narrower scope, forced', { scope: 'openid', mergeScopes: false, refresh: true }],
    ['a different scope alone', { scope: 'read:data', mergeScopes: false }],
    ['mergeScopes true', { scope: 'read:data', mergeScopes: true }],
    ['mergeScopes false without a scope', { mergeScopes: false }],
    ['audience and narrower scope', { audience: OTHER_AUDIENCE, scope: 'read:data', mergeScopes: false }],
    ['refresh: true', { refresh: true }],
    ['refresh: false', { refresh: false }],
    ['audience, scope and refresh', { audience: OTHER_AUDIENCE, scope: 'read:data', refresh: true }],
  ];

  for (const [state, harness] of [
    ['a valid cached token', { cachedExpiresIn: 3600 }],
    ['an expired cached token', { cachedExpiresIn: -60 }],
  ] as Array<[string, HarnessOptions]>) {
    describe(`with ${state}`, () => {
      it.each(cases)('behaves identically for: %s', async (_name, options) => {
        const raw = await run(harness, 'raw', options);
        const sdk = await run(harness, 'sdk', options);

        expect(sdk.requests).toEqual(raw.requests);
        expect(sdk.outcome).toEqual(raw.outcome);
        expect(sdk.tokenSets).toEqual(raw.tokenSets);
      });
    });
  }

  describe('scope and audience across two requests (session is the cache)', () => {
    it('serves and refreshes the same tokens as server-js over a sequence of calls', async () => {
      const sequence: Array<GetAccessTokenOptions | undefined> = [
        { audience: OTHER_AUDIENCE, scope: 'read:data' },
        { audience: OTHER_AUDIENCE, scope: 'read:data' }, // cached
        { audience: OTHER_AUDIENCE, scope: 'write:data' }, // new scope
        undefined, // default audience, cached
        { scope: 'read:data' },
        { refresh: true },
      ];

      async function runSequence(call: 'raw' | 'sdk') {
        const real = await createRealServerClient({ cachedExpiresIn: 3600 });
        (getClient as Mock).mockReturnValue({ client: real.client, configuration: { debug: () => {} } });
        const tokens: string[] = [];
        for (const options of sequence) {
          const token =
            call === 'raw'
              ? await real.client.getAccessToken((options ?? {}) as any, newRequest())
              : await getAccessToken(newRequest(), options);
          tokens.push(token.accessToken);
        }
        return { tokens, requests: real.requests };
      }

      const raw = await runSequence('raw');
      const sdk = await runSequence('sdk');
      expect(sdk.requests).toEqual(raw.requests);
      expect(sdk.tokens).toEqual(raw.tokens);
    });
  });

  describe('errors (raw from server-js, mapped by the SDK)', () => {
    const scenarios: Array<[string, HarnessOptions, { rawCode: string; sdkName: string; sdkCode: string }]> = [
      [
        'invalid_grant from the token endpoint',
        { cachedExpiresIn: -60, tokenError: { status: 400, error: 'invalid_grant' } },
        { rawCode: 'token_by_refresh_token_error', sdkName: 'InvalidGrantError', sdkCode: 'invalid_grant' },
      ],
      [
        'expired token and no refresh token',
        { cachedExpiresIn: -60, seed: { refreshToken: undefined } },
        { rawCode: 'token_by_refresh_token_error', sdkName: 'TokenRefreshError', sdkCode: 'token_refresh_error' },
      ],
      [
        'no session',
        { noSession: true },
        { rawCode: 'token_by_refresh_token_error', sdkName: 'TokenRefreshError', sdkCode: 'token_refresh_error' },
      ],
    ];

    it.each(scenarios)('%s', async (_name, harness, expected) => {
      const raw = await run(harness, 'raw');
      const sdk = await run(harness, 'sdk');

      // Same requests reach the token endpoint, and both calls fail.
      expect(sdk.requests).toEqual(raw.requests);
      expect(raw.outcome).toMatchObject({ ok: false, code: expected.rawCode });
      // The SDK maps the raw error to its typed Auth0Error.
      expect(sdk.outcome).toMatchObject({ ok: false, name: expected.sdkName, code: expected.sdkCode, status: 401 });
    });
  });
});
