import { getClient } from '@/config/index.js';
import { mapServerError } from '@/errors/errorMap.js';
import { REFRESH_CACHE_KEY } from '@/lib/constants.js';
import { TokenSet } from '@auth0/auth0-server-js';
import { Context } from 'hono';
import { invalidateSessionCache } from './sessionCache.js';

/**
 * Re-export server-js TokenSet as public return type.
 */
export type Auth0TokenSet = TokenSet;

/**
 * Options for {@link getAccessToken}.
 *
 * All fields are optional; omitting the options object preserves the original
 * single-audience behavior exactly.
 */
export interface GetAccessTokenOptions {
  /**
   * Target audience for the access token. Defaults to the audience of the latest login.
   * Requires Multi-Resource Refresh Token (MRRT) to be enabled in Auth0.
   */
  audience?: string;
  /**
   * Scope for the access token. By default merged with the configured
   * `authorizationParams.scope` (sent as is if none is configured), unless `mergeScopes`
   * is `false`. Auth0 may grant fewer scopes than requested; check the returned `scope`.
   */
  scope?: string;
  /**
   * Set to `false` to send only the `scope` passed in this call, without merging in the
   * configured scope (a narrower token). Default: `true`. Ignored without `scope`.
   */
  mergeScopes?: boolean;
  /**
   * When `true`, skip the cached token and exchange the refresh token. Default: `false`.
   */
  refresh?: boolean;
}

/**
 * Compute the per-request refresh-cache key for the given options.
 *
 * No options (or neither audience nor scope) → `'__default__'`, preserving the
 * original cache key so existing callers hit the same entry. Otherwise the key is the
 * JSON encoding of `[audience, scope, scopeAlone]`; a plain `audience:scope` join is
 * ambiguous because both values contain `:`. `scopeAlone` is `true` for `mergeScopes: false`.
 */
function computeCacheKey(options?: GetAccessTokenOptions): string {
  if (!options || (!options.audience && !options.scope)) {
    return '__default__';
  }
  const scopeAlone = Boolean(options.scope) && options.mergeScopes === false;
  return JSON.stringify([options.audience ?? '', options.scope ?? '', scopeAlone]);
}

/**
 * Get an access token, auto-refreshing if expired.
 *
 * Public API helper with intelligent caching:
 * - Promise-based deduplication within a request (prevents concurrent refreshes)
 * - Auto-refresh if token is expired
 * - Session cache invalidation after refresh
 * - Proper error mapping
 *
 * NOTE: Without options, the token audience is determined by
 * `authorizationParams.audience` in the auth0() middleware config.
 * For connection-scoped tokens, use `getAccessTokenForConnection()`.
 *
 * @param c - Hono context
 * @returns Auth0TokenSet with accessToken string and metadata
 * @throws Auth0Error (mapped from server-js errors)
 *
 * @example
 * ```typescript
 * try {
 *   const token = await getAccessToken(c)
 *   console.log(token.accessToken)  // JWT string
 *   console.log(token.expiresAt)    // Unix timestamp
 * } catch (err) {
 *   if (err instanceof InvalidGrantError) {
 *     // Refresh token is invalid or revoked
 *   }
 * }
 * ```
 *
 * @see getAccessTokenForConnection - Get token for a specific connection/provider
 * @see updateSession - Merge custom data into session
 */
export async function getAccessToken(c: Context, options?: GetAccessTokenOptions): Promise<Auth0TokenSet> {
  const { client, configuration } = getClient(c);

  // Cache key: '__default__' preserves original behavior for option-less calls;
  // otherwise partition by audience/scope so tokens never bleed across keys.
  const cacheKey = computeCacheKey(options);

  // NOTE: This cache uses non-atomic read-modify-write on Map.
  // Under extreme concurrency, two requests for same key could both miss cache
  // and create duplicate refresh promises. This is acceptable because:
  // 1. Both promises resolve to same token (idempotent)
  // 2. Extra refresh work is wasteful but not incorrect
  // 3. Serverless handlers execute sequentially per request (low risk)
  // 4. Token refresh is already server-side cached (additional level)

  // Get or initialize refresh promise cache for this request
  const cached = c.get(REFRESH_CACHE_KEY);
  let refreshCache: Map<string, Promise<TokenSet>>;

  // Runtime check: ensure cache is actually a Map (not overwritten by other middleware)
  if (!cached || !(cached instanceof Map)) {
    // Either no cache or invalid type: create new Map
    if (cached && !(cached instanceof Map)) {
      // Log that cache was invalid type (helps debug conflicts)
      configuration.debug(`Cache key collision detected: ${REFRESH_CACHE_KEY} was not a Map, creating new cache`);
    }

    refreshCache = new Map<string, Promise<TokenSet>>();
    c.set(REFRESH_CACHE_KEY, refreshCache);
  } else {
    refreshCache = cached;
  }

  // Forced refreshes use a separate key so concurrent ones share ONE exchange (two exchanges
  // with the same refresh token trip rotation reuse detection) without discarding the shared entry.
  const forcedKey = `refresh:${cacheKey}`;
  const lookupKey = options?.refresh ? forcedKey : cacheKey;

  // Check if another handler is already refreshing this key
  let promise = refreshCache.get(lookupKey);
  if (!promise) {
    // No in-flight refresh — create new promise
    // server-js client.getAccessToken() handles:
    // - Checking token expiry
    // - Refreshing if needed
    // - Persisting new token to state store
    // - Returning full TokenSet (not just string)
    //
    // Per-call options are forwarded to server-js; with none set the original call is kept.
    const tokenOptions = {
      ...(options?.audience ? { audience: options.audience } : {}),
      ...(options?.scope ? { scope: options.scope } : {}),
      ...(options?.mergeScopes !== undefined ? { mergeScopes: options.mergeScopes } : {}),
      ...(options?.refresh ? { refresh: true } : {}),
    };
    promise = Object.keys(tokenOptions).length > 0 ? client.getAccessToken(tokenOptions, c) : client.getAccessToken(c);

    // Cache the promise so concurrent calls await the same refresh; a forced refresh also
    // becomes the entry plain calls reuse.
    refreshCache.set(cacheKey, promise);
    if (options?.refresh) {
      refreshCache.set(forcedKey, promise);
    }
  }

  // Wait for refresh (whether cached or in-flight)
  try {
    const tokenSet = await promise;

    // After refresh, session may have changed (new tokens)
    // Invalidate session cache so next getSession() reloads
    invalidateSessionCache(c);

    return tokenSet;
  } catch (err) {
    // On error, remove stale promise from cache so next call attempts fresh refresh
    refreshCache.delete(cacheKey);
    refreshCache.delete(forcedKey);

    // Also invalidate session cache (same as success path)
    invalidateSessionCache(c);

    // Map error to SDK error type and throw
    throw mapServerError(err);
  }
}
