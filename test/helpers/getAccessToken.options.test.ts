/* eslint-disable @typescript-eslint/no-explicit-any */
import { beforeEach, describe, expect, it, vi, Mock } from 'vitest';
import type { TokenSet } from '@auth0/auth0-server-js';
import { getAccessToken } from '../../src/helpers/getAccessToken';
import { Auth0Error } from '../../src/errors/Auth0Error';
import { InvalidGrantError, TokenRefreshError } from '../../src/errors';
import { createMockContext, createMockClient } from '../fixtures';

vi.mock('../../src/config/index.js', () => ({
  getClient: vi.fn(),
}));

vi.mock('../../src/errors/errorMap.js', () => ({
  mapServerError: vi.fn((err: unknown): Auth0Error => {
    if (err instanceof Auth0Error) return err;
    const code = (err as { code?: string })?.code;
    if (code === 'invalid_grant') return new InvalidGrantError('invalid grant', err);
    if (code === 'token_by_refresh_token_error') return new TokenRefreshError('refresh failed', err);
    return new Auth0Error((err as Error)?.message ?? 'unknown', 500, 'unknown_error', { cause: err });
  }),
}));

vi.mock('../../src/helpers/sessionCache.js', () => ({
  invalidateSessionCache: vi.fn(),
}));

import { getClient } from '../../src/config/index';

function token(accessToken: string): TokenSet {
  return { accessToken, expiresAt: Date.now() + 3_600_000 } as any;
}

describe('getAccessToken(c, options)', () => {
  let ctx: any;
  let client: any;

  function setup(configuration: Record<string, any> = {}) {
    client = createMockClient({ getAccessToken: vi.fn() });
    (getClient as Mock).mockReturnValue({ client, configuration });
    ctx = createMockContext();
  }

  beforeEach(() => {
    vi.clearAllMocks();
    setup();
  });

  describe('backward compatibility', () => {
    it('no-options call still calls client.getAccessToken with context', async () => {
      client.getAccessToken.mockResolvedValueOnce(token('t1'));
      const result = await getAccessToken(ctx);
      expect(result.accessToken).toBe('t1');
      expect(client.getAccessToken).toHaveBeenCalledWith(ctx);
    });

    it('reuses the __default__ cache entry across no-options calls in one request', async () => {
      client.getAccessToken.mockResolvedValue(token('shared'));
      const [a, b] = await Promise.all([getAccessToken(ctx), getAccessToken(ctx)]);
      expect(a.accessToken).toBe('shared');
      expect(b.accessToken).toBe('shared');
      // Deduped: only one upstream call for the same key.
      expect(client.getAccessToken).toHaveBeenCalledTimes(1);
    });
  });

  describe('forwarding to server-js', () => {
    it('forwards a per-call audience (even one that differs from the configured audience)', async () => {
      setup({ authorizationParams: { audience: 'https://api.example.com' } });
      client.getAccessToken.mockResolvedValueOnce(token('other'));
      const result = await getAccessToken(ctx, { audience: 'https://other.example.com' });
      expect(result.accessToken).toBe('other');
      expect(client.getAccessToken).toHaveBeenCalledWith({ audience: 'https://other.example.com' }, ctx);
    });

    it('forwards a per-call scope', async () => {
      client.getAccessToken.mockResolvedValueOnce(token('scoped'));
      await getAccessToken(ctx, { scope: 'read:data write:data' });
      expect(client.getAccessToken).toHaveBeenCalledWith({ scope: 'read:data write:data' }, ctx);
    });

    it('forwards audience, scope and refresh together', async () => {
      client.getAccessToken.mockResolvedValueOnce(token('all'));
      await getAccessToken(ctx, { audience: 'https://api.example.com', scope: 'read:data', refresh: true });
      expect(client.getAccessToken).toHaveBeenCalledWith(
        { audience: 'https://api.example.com', scope: 'read:data', refresh: true },
        ctx
      );
    });

    it('does not forward refresh when it is false or absent', async () => {
      client.getAccessToken.mockResolvedValueOnce(token('a')).mockResolvedValueOnce(token('b'));
      await getAccessToken(ctx, { scope: 'read:a', refresh: false });
      await getAccessToken(ctx, { scope: 'read:b' });
      expect(client.getAccessToken).toHaveBeenNthCalledWith(1, { scope: 'read:a' }, ctx);
      expect(client.getAccessToken).toHaveBeenNthCalledWith(2, { scope: 'read:b' }, ctx);
    });

    it('forwards mergeScopes: false together with the scope', async () => {
      client.getAccessToken.mockResolvedValueOnce(token('narrow'));
      await getAccessToken(ctx, { scope: 'openid', mergeScopes: false });
      expect(client.getAccessToken).toHaveBeenCalledWith({ scope: 'openid', mergeScopes: false }, ctx);
    });

    it('forwards an explicit mergeScopes: true', async () => {
      client.getAccessToken.mockResolvedValueOnce(token('merged'));
      await getAccessToken(ctx, { scope: 'read:data', mergeScopes: true });
      expect(client.getAccessToken).toHaveBeenCalledWith({ scope: 'read:data', mergeScopes: true }, ctx);
    });

    it('forwards mergeScopes together with audience and refresh', async () => {
      client.getAccessToken.mockResolvedValueOnce(token('all'));
      await getAccessToken(ctx, { audience: 'https://api.example.com', scope: 'read:data', mergeScopes: false, refresh: true });
      expect(client.getAccessToken).toHaveBeenCalledWith(
        { audience: 'https://api.example.com', scope: 'read:data', mergeScopes: false, refresh: true },
        ctx
      );
    });

    it('keeps merged and scope-alone requests for the same scope apart in the per-request cache', async () => {
      client.getAccessToken.mockResolvedValueOnce(token('merged')).mockResolvedValueOnce(token('alone'));
      const merged = await getAccessToken(ctx, { scope: 'read:data' });
      const alone = await getAccessToken(ctx, { scope: 'read:data', mergeScopes: false });
      expect(merged.accessToken).toBe('merged');
      expect(alone.accessToken).toBe('alone');
      expect(client.getAccessToken).toHaveBeenCalledTimes(2);
    });

    it('shares one exchange between identical scope-alone requests', async () => {
      client.getAccessToken.mockResolvedValue(token('alone'));
      await Promise.all([
        getAccessToken(ctx, { scope: 'read:data', mergeScopes: false }),
        getAccessToken(ctx, { scope: 'read:data', mergeScopes: false }),
      ]);
      expect(client.getAccessToken).toHaveBeenCalledTimes(1);
    });

    it('treats mergeScopes without a scope as the default request (it has no effect)', async () => {
      client.getAccessToken.mockResolvedValue(token('default'));
      await getAccessToken(ctx, { mergeScopes: false });
      await getAccessToken(ctx); // same cache entry as the default key
      expect(client.getAccessToken).toHaveBeenCalledTimes(1);
      expect(client.getAccessToken).toHaveBeenCalledWith({ mergeScopes: false }, ctx);
    });

    it('keeps the single-argument call when options carry no audience, scope or refresh', async () => {
      client.getAccessToken.mockResolvedValueOnce(token('plain'));
      await getAccessToken(ctx, {});
      expect(client.getAccessToken).toHaveBeenCalledWith(ctx);
    });

    it('caches distinct audiences under distinct keys', async () => {
      client.getAccessToken.mockResolvedValueOnce(token('apiA')).mockResolvedValueOnce(token('apiB'));
      const a = await getAccessToken(ctx, { audience: 'https://a.example.com' });
      const b = await getAccessToken(ctx, { audience: 'https://b.example.com' });
      expect(a.accessToken).toBe('apiA');
      expect(b.accessToken).toBe('apiB');
      expect(client.getAccessToken).toHaveBeenCalledTimes(2);
    });
  });

  describe('scope-partitioned caching', () => {
    it('caches distinct scopes under distinct keys (no bleed)', async () => {
      client.getAccessToken.mockResolvedValueOnce(token('scopeA')).mockResolvedValueOnce(token('scopeB'));
      const a = await getAccessToken(ctx, { scope: 'read:a' });
      const b = await getAccessToken(ctx, { scope: 'read:b' });
      expect(a.accessToken).toBe('scopeA');
      expect(b.accessToken).toBe('scopeB');
      expect(client.getAccessToken).toHaveBeenCalledTimes(2);
    });

    it('does not share a cache entry between pairs whose "audience:scope" join is identical', async () => {
      client.getAccessToken.mockResolvedValueOnce(token('first')).mockResolvedValueOnce(token('second'));
      const a = await getAccessToken(ctx, { audience: 'https://api', scope: 'read:data' });
      const b = await getAccessToken(ctx, { audience: 'https://api:read', scope: 'data' });
      expect(a.accessToken).toBe('first');
      expect(b.accessToken).toBe('second');
      expect(client.getAccessToken).toHaveBeenCalledTimes(2);
    });

    it('reuses the same key for the same scope within a request', async () => {
      client.getAccessToken.mockResolvedValue(token('same'));
      await getAccessToken(ctx, { scope: 'read:a' });
      await getAccessToken(ctx, { scope: 'read:a' });
      expect(client.getAccessToken).toHaveBeenCalledTimes(1);
    });
  });

  describe('refresh override', () => {
    it('refresh:true bypasses the cached entry and forces a new call', async () => {
      client.getAccessToken.mockResolvedValueOnce(token('first')).mockResolvedValueOnce(token('second'));
      const first = await getAccessToken(ctx); // populates __default__
      const second = await getAccessToken(ctx, { refresh: true }); // bypasses
      expect(first.accessToken).toBe('first');
      expect(second.accessToken).toBe('second');
      expect(client.getAccessToken).toHaveBeenCalledTimes(2);
      // refresh is forwarded so server-js skips its own cached token too.
      expect(client.getAccessToken).toHaveBeenNthCalledWith(2, { refresh: true }, ctx);
    });

    it('concurrent refresh:true calls share one upstream exchange', async () => {
      client.getAccessToken.mockResolvedValue(token('forced'));
      const [a, b] = await Promise.all([getAccessToken(ctx, { refresh: true }), getAccessToken(ctx, { refresh: true })]);
      expect(a.accessToken).toBe('forced');
      expect(b.accessToken).toBe('forced');
      expect(client.getAccessToken).toHaveBeenCalledTimes(1);
    });

    it('a plain call after a forced refresh reuses the refreshed token', async () => {
      client.getAccessToken.mockResolvedValueOnce(token('stale')).mockResolvedValueOnce(token('fresh'));
      await getAccessToken(ctx); // populates __default__ with the stale token
      await getAccessToken(ctx, { refresh: true }); // replaces it
      const after = await getAccessToken(ctx);
      expect(after.accessToken).toBe('fresh');
      expect(client.getAccessToken).toHaveBeenCalledTimes(2);
    });
  });

  describe('error handling', () => {
    it('maps upstream errors and clears the stale cache entry', async () => {
      const err = new Error('refresh failed');
      (err as any).code = 'token_by_refresh_token_error';
      client.getAccessToken.mockRejectedValueOnce(err).mockResolvedValueOnce(token('recovered'));
      await expect(getAccessToken(ctx)).rejects.toThrow();
      // After failure the key was cleared, so a subsequent call retries.
      const ok = await getAccessToken(ctx);
      expect(ok.accessToken).toBe('recovered');
    });
  });
});
