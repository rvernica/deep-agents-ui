"use client";

import {
  ReactNode,
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  isRefused,
  loginEnabled,
  signIn,
  signOut,
  startLogin,
  subscribeToRefusal,
} from "@/lib/login";

interface Login {
  name: string;
  signOut: () => void;
}

const LoginContext = createContext<Login | null>(null);

/** Show a message in place of the app. */
function Notice({ children }: { children: ReactNode }) {
  return (
    <div className="flex h-screen flex-col items-center justify-center gap-4 px-6 text-center">
      {children}
    </div>
  );
}

/** Sign the user in, and render the children unless the API refuses them. */
function RequireLogin({ children }: { children: ReactNode }) {
  const [name, setName] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refused = useSyncExternalStore(
    subscribeToRefusal,
    isRefused,
    () => false
  );

  useEffect(() => {
    signIn().then(
      ({ profile }) =>
        setName(profile.name ?? profile.preferred_username ?? profile.sub),
      (error: Error) => setError(error.message)
    );
  }, []);

  const login = useMemo(
    () =>
      name === null
        ? null
        : {
            name,
            signOut: () => {
              signOut().catch((error: Error) =>
                toast.error(`Sign-out failed: ${error.message}`)
              );
            },
          },
    [name]
  );

  if (error !== null) {
    return (
      <Notice>
        <p className="text-muted-foreground">Sign-in failed: {error}</p>
        <Button
          onClick={() => {
            startLogin().catch((error: Error) => setError(error.message));
          }}
        >
          Try again
        </Button>
      </Notice>
    );
  }

  if (!login) {
    return (
      <Notice>
        <p className="text-muted-foreground">Signing in...</p>
      </Notice>
    );
  }

  if (refused) {
    return (
      <Notice>
        <p>
          Your account doesn&apos;t have access to REVEAL. Ask your
          administrator.
        </p>
        <Button
          variant="outline"
          onClick={login.signOut}
        >
          Sign out
        </Button>
      </Notice>
    );
  }

  return (
    <LoginContext.Provider value={login}>{children}</LoginContext.Provider>
  );
}

/** Render the children only for a signed-in user, when the login is on. */
export function LoginProvider({ children }: { children: ReactNode }) {
  if (!loginEnabled) return children;
  return <RequireLogin>{children}</RequireLogin>;
}

/** Return the signed-in user, or null when the login is off. */
export function useLogin(): Login | null {
  return useContext(LoginContext);
}
