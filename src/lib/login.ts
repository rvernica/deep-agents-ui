import {
  ErrorResponse,
  User,
  UserManager,
  WebStorageStateStore,
} from "oidc-client-ts";

const authority = process.env.NEXT_PUBLIC_OIDC_AUTHORITY;
const clientId = process.env.NEXT_PUBLIC_OIDC_CLIENT_ID;

export const loginEnabled = Boolean(authority && clientId);

const MINIMUM_TOKEN_LIFETIME_SECONDS = 30;

let userManager: UserManager | undefined;
let renewal: Promise<User> | undefined;
let departure: Promise<never> | undefined;
let signingIn: Promise<User> | undefined;
let refused = false;
const refusalListeners = new Set<() => void>();

/** Return the tab's one UserManager. Call it in the browser only. */
function getUserManager(): UserManager {
  if (userManager) return userManager;

  const appUrl = `${window.location.origin}${process.env.BASE_PATH}/`;
  const store = new WebStorageStateStore({ store: window.sessionStorage });
  userManager = new UserManager({
    authority: authority!,
    client_id: clientId!,
    redirect_uri: appUrl,
    post_logout_redirect_uri: appUrl,
    scope: "openid profile",
    userStore: store,
    stateStore: store,
    // The library renews on its own path, which can spend a refresh token
    // while a request is spending the same one.
    automaticSilentRenew: false,
  });
  userManager.events.addAccessTokenExpiring(() => {
    renewTokens().catch((error: Error) =>
      // The error object can hold the request, refresh token included.
      console.warn("Failed to renew the access token:", error.message)
    );
  });
  // A page restored by the Back button still waits for the redirect it left by.
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) window.location.reload();
  });
  return userManager;
}

/**
 * Send the browser to the identity provider, once. The promise never resolves,
 * so that nothing runs on a page that is being left.
 */
function leave(redirect: () => Promise<void>): Promise<never> {
  departure ??= redirect().then(
    () => new Promise<never>(() => {}),
    (error) => {
      departure = undefined;
      throw error;
    }
  );
  return departure;
}

/** Leave the page to sign in, and come back with the same query string. */
export function startLogin(): Promise<never> {
  return leave(() =>
    getUserManager().signinRedirect({ state: window.location.search })
  );
}

/** End the identity provider's session and return to the app's address. */
export function signOut(): Promise<never> {
  return leave(() => getUserManager().signoutRedirect());
}

/** Get new tokens with the refresh token, or start the login. */
async function requestTokens(): Promise<User> {
  const manager = getUserManager();
  const user = await manager.getUser();
  if (!user?.refresh_token) return startLogin();
  try {
    return (await manager.signinSilent())!;
  } catch (error) {
    // The identity provider refused the refresh token.
    if (error instanceof ErrorResponse) return startLogin();
    throw error;
  }
}

/** Renew the tokens. Concurrent callers share one renewal. */
function renewTokens(): Promise<User> {
  renewal ??= requestTokens().finally(() => {
    renewal = undefined;
  });
  return renewal;
}

/**
 * Return an access token that is valid for at least 30 more seconds. Start the
 * login, and never return, if the token can't be renewed.
 */
export async function getAccessToken(): Promise<string> {
  const user = await getUserManager().getUser();
  if (user && user.expires_in! >= MINIMUM_TOKEN_LIFETIME_SECONDS) {
    return user.access_token;
  }
  return (await renewTokens()).access_token;
}

/** Return the request with the token as its bearer credential. */
function withToken(init: RequestInit, token: string): RequestInit {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${token}`);
  return { ...init, headers };
}

/** Add the signed-in user's access token to an API request. */
export async function authorizeRequest(
  _url: URL,
  init: RequestInit
): Promise<RequestInit> {
  return withToken(init, await getAccessToken());
}

/**
 * Send an authorized API request. Renew the token and send the request once
 * more on a 401, which the API answers before acting on a request. Record a
 * 403 as the API refusing this user.
 */
export async function fetchWithLogin(
  url: URL,
  init: RequestInit
): Promise<Response> {
  let response = await fetch(url, init);
  if (response.status === 401) {
    const user = await renewTokens();
    response = await fetch(url, withToken(init, user.access_token));
  }
  if (response.status === 403) {
    refused = true;
    refusalListeners.forEach((listener) => listener());
  }
  return response;
}

/** Tell whether the API has refused this user. */
export function isRefused(): boolean {
  return refused;
}

/** Call the listener on a refusal. Return a function that unsubscribes. */
export function subscribeToRefusal(listener: () => void): () => void {
  refusalListeners.add(listener);
  return () => refusalListeners.delete(listener);
}

/**
 * Replace the identity provider's response parameters in the address with the
 * query string that the page had before the login.
 */
function restoreAddress(query: unknown): void {
  window.history.replaceState(
    null,
    "",
    `${window.location.pathname}${typeof query === "string" ? query : ""}`
  );
}

/** Redeem the identity provider's response, or find the user's session. */
async function completeSignIn(): Promise<User> {
  const parameters = new URLSearchParams(window.location.search);
  const isResponse =
    parameters.has("state") &&
    (parameters.has("code") || parameters.has("error"));

  if (!isResponse) {
    await getAccessToken();
    return (await getUserManager().getUser())!;
  }

  try {
    const user = await getUserManager().signinRedirectCallback();
    restoreAddress(user.state);
    return user;
  } catch (error) {
    restoreAddress(error instanceof ErrorResponse ? error.state : undefined);
    throw error;
  }
}

/**
 * Return the signed-in user, going through the identity provider if needed.
 * Every call shares one attempt, since an authorization code works only once.
 */
export function signIn(): Promise<User> {
  signingIn ??= completeSignIn();
  return signingIn;
}
