import { useCallback, useEffect, useState } from "react";
import { api, type User } from "./api.ts";
import AuthScreen from "./AuthScreen.tsx";
import ChatScreen from "./ChatScreen.tsx";

type Session = { status: "loading" } | { status: "anonymous" } | { status: "authenticated"; user: User };

export default function App() {
  const [session, setSession] = useState<Session>({ status: "loading" });

  // On page load: are we already logged in? (The cookie answers that.)
  useEffect(() => {
    let cancelled = false;
    api
      .me()
      .then((user) => !cancelled && setSession({ status: "authenticated", user }))
      .catch(() => !cancelled && setSession({ status: "anonymous" }));
    return () => {
      cancelled = true;
    };
  }, []);

  // Stable identities, so child effects don't restart on every render.
  const goAnonymous = useCallback(() => setSession({ status: "anonymous" }), []);

  if (session.status === "loading") {
    return <div className="flex h-full items-center justify-center bg-canvas">
        <span
          role="status"
          aria-label="Loading"
          className="size-6 animate-spin rounded-full border-2 border-line border-t-accent"
        />
      </div>;
  }
  if (session.status === "anonymous") {
    return <AuthScreen onAuthenticated={(user) => setSession({ status: "authenticated", user })} />;
  }
  return (
    <ChatScreen
      user={session.user}
      onUserUpdated={(user) => setSession({ status: "authenticated", user })}
      onLogout={goAnonymous}
      onSessionExpired={goAnonymous}
    />
  );
}
