import {
  ErrorResponse,
  User,
  UserManager,
  WebStorageStateStore,
} from "oidc-client-ts";
import { toast } from "sonner";

const authority = process.env.NEXT_PUBLIC_OIDC_AUTHORITY;
const clientId = process.env.NEXT_PUBLIC_OIDC_CLIENT_ID;

export const loginEnabled = Boolean(authority && clientId);

const MINIMUM_TOKEN_LIFETIME_SECONDS = 30;
const LOGIN_LOOP_WINDOW_MILLISECONDS = 60_000;
const QUERY_KEY = "login.query";
const LOGIN_TIME_KEY = "login.time";

const FORBIDDEN_MESSAGE =
  "Your account doesn't have access to REVEAL. Ask your administrator.";
const REJECTED_MESSAGE =
  "Your sign-in isn't being accepted. Ask your administrator.";

let userManager: UserManager | undefined;
let renewal: Promise<User> | undefined;
let departure: Promise<never> | undefined;
let signingOut: Promise<never> | undefined;
let signingIn: Promise<User> | undefined;
let refusal: string | null = null;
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

/** Return whether the browser is being sent to the identity provider. */
export function isLeavingPage(): boolean {
  return departure !== undefined;
}

/** Leave the page to sign in, and come back with the same query string. */
export function startLogin(): Promise<never> {
  return leave(() => {
    window.sessionStorage.setItem(QUERY_KEY, window.location.search);
    return getUserManager().signinRedirect();
  });
}

/** End the identity provider's session and return to the app's address. */
export function signOut(): Promise<never> {
  signingOut ??= leave(async () => {
    // A renewal that finishes after the sign-out would store its tokens.
    await renewal?.catch(() => {});
    await getUserManager().signoutRedirect();
  }).catch((error) => {
    signingOut = undefined;
    throw error;
  });
  return signingOut;
}

/** Show the message in place of the app. */
function refuse(message: string): void {
  refusal = message;
  refusalListeners.forEach((listener) => listener());
}

/**
 * Replace a signed-in user's tokens through a new login. Refuse the user
 * instead if they have only just logged in, so that tokens which are never
 * accepted can't send the browser back and forth.
 */
function startLoginAgain(): Promise<never> {
  const loginTime = Number(window.sessionStorage.getItem(LOGIN_TIME_KEY));
  const elapsed = Date.now() - loginTime;
  // A negative time means that the clock was set back since the login.
  if (elapsed >= 0 && elapsed < LOGIN_LOOP_WINDOW_MILLISECONDS) {
    refuse(REJECTED_MESSAGE);
    throw new Error(REJECTED_MESSAGE);
  }
  return startLogin();
}

/**
 * Get new tokens with the refresh token, or start the login. Concurrent callers
 * share one renewal.
 */
async function renewTokens(): Promise<User> {
  const manager = getUserManager();
  const user = await manager.getUser();
  if (signingOut) return signingOut;
  if (!user?.refresh_token) return startLogin();

  // The shared promise is the token request alone: sign-out waits for it, so it
  // can't itself wait for a redirect.
  renewal ??= manager
    .signinSilent()
    .then((renewed) => renewed!)
    .finally(() => {
      renewal = undefined;
    });
  try {
    return await renewal;
  } catch (error) {
    if (signingOut) return signingOut;
    // The identity provider refused the refresh token.
    if (error instanceof ErrorResponse && error.error === "invalid_grant") {
      return startLoginAgain();
    }
    // The error can hold the request, refresh token included, and callers log it.
    if (error instanceof ErrorResponse) {
      Object.assign(error, { form: undefined });
    }
    toast.error(
      `Failed to renew the access token: ${(error as Error).message}`,
      {
        id: "token-renewal",
      }
    );
    throw error;
  }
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
 * more on a 401, which the API answers before acting on a request. Refuse the
 * user if the API answers 401 to the renewed token, or 403.
 */
export async function fetchWithLogin(
  url: URL,
  init: RequestInit
): Promise<Response> {
  let response = await fetch(url, init);
  if (response.status === 401) {
    const user = await renewTokens();
    response = await fetch(url, withToken(init, user.access_token));
    if (response.status === 401) refuse(REJECTED_MESSAGE);
  }
  if (response.status === 403) refuse(FORBIDDEN_MESSAGE);
  return response;
}

/** Return why the API or the login refuses this user, or null. */
export function getRefusal(): string | null {
  return refusal;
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
function restoreAddress(): void {
  const query = window.sessionStorage.getItem(QUERY_KEY) ?? "";
  window.sessionStorage.removeItem(QUERY_KEY);
  window.history.replaceState(null, "", `${window.location.pathname}${query}`);
}

/**
 * Remove a user who has no refresh token, and throw. Their access token could
 * only be replaced through another login each time that it expires.
 */
async function requireRefreshToken(user: User): Promise<void> {
  if (user.refresh_token) return;
  await getUserManager().removeUser();
  throw new Error("The identity provider issued no refresh token.");
}

/** Redeem the identity provider's response, or find the user's session. */
async function completeSignIn(): Promise<User> {
  const parameters = new URLSearchParams(window.location.search);
  const isResponse =
    parameters.has("state") &&
    (parameters.has("code") || parameters.has("error"));

  if (!isResponse) {
    const storedUser = await getUserManager().getUser();
    if (storedUser) await requireRefreshToken(storedUser);
    await getAccessToken();
    return (await getUserManager().getUser())!;
  }

  try {
    const user = await getUserManager().signinRedirectCallback();
    window.sessionStorage.setItem(LOGIN_TIME_KEY, String(Date.now()));
    await requireRefreshToken(user);
    return user;
  } finally {
    restoreAddress();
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
