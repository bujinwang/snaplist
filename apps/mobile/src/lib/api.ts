/**
 * The app's live API client (E6-T3).
 *
 * `API_BASE` is read once from `expo-constants` (`./env`) and normalized. When it is empty the
 * app runs in mock mode and none of this is called — every screen still renders.
 *
 * Auth is supplied by `AuthProvider`, which calls `configureApiAuth` once its anonymous (or
 * signed-in) session exists. The source is a function, not a snapshot, because a Supabase access
 * token expires and is refreshed behind `client.auth.getSession()`.
 *
 * The transport primitives live in `./apiCore` so the node suite can compile them without an
 * Expo double. The upload transport lives in `./upload` because it needs `expo-file-system`.
 */

import { config } from "./env";
import {
  buildAuthHeaders,
  createApiClient,
  normalizeApiBase,
  type ApiAuthCredentials,
  type ApiClient,
} from "./apiCore";

export * from "./apiCore";
export { uploadSource } from "./upload";

/** How `AuthProvider` hands the current identity to the API layer. */
export interface ApiAuthSource {
  /** The Supabase access token, or null when there is no session. */
  getAccessToken: () => Promise<string | null>;
  /** The anonymous / signed-in user id used for the local-dev header. */
  getUserId: () => string | null;
}

let authSource: ApiAuthSource | null = null;

export function configureApiAuth(source: ApiAuthSource | null): void {
  authSource = source;
}

/** Resolve the credentials for the next request. */
export async function currentAuthCredentials(): Promise<ApiAuthCredentials> {
  if (!authSource) return { accessToken: null, userId: null };
  let accessToken: string | null = null;
  try {
    accessToken = await authSource.getAccessToken();
  } catch {
    // A session lookup that fails must not take the request down with it; fall back to the
    // user-id header, which is exactly what a deployment without a JWT source accepts.
    accessToken = null;
  }
  return { accessToken, userId: authSource.getUserId() };
}

/** Auth headers only — used by the analytics emitter (`./analytics`). */
export async function getApiAuthHeaders(): Promise<Record<string, string>> {
  return buildAuthHeaders(await currentAuthCredentials());
}

/** Normalized `API_BASE` (`""` in mock mode). */
export const apiBase = normalizeApiBase(config.apiBase);

export const api: ApiClient = createApiClient({
  baseUrl: apiBase,
  getAuth: currentAuthCredentials,
});
