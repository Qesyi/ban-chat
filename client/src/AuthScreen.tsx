import { useState } from "react";
import type { FormEvent } from "react";
import { api, ApiError, type FieldIssue, type User } from "./api.ts";

const inputClass =
  "w-full rounded-xl bg-fill px-3.5 py-2.5 text-[15px] text-ink outline-none placeholder:text-ink-3 focus:ring-2 focus:ring-accent";
const labelClass = "block space-y-1.5 text-xs font-medium text-ink-2";

export default function AuthScreen({
  onAuthenticated,
  initialMode = "login",
  onBack,
}: {
  onAuthenticated: (user: User) => void;
  initialMode?: "login" | "register";
  onBack?: () => void; // back to the landing page
}) {
  const [mode, setMode] = useState<"login" | "register">(initialMode);
  const [username, setUsername] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<FieldIssue[]>([]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setIssues([]);
    try {
      const user =
        mode === "login" ? await api.login(email, password) : await api.register(username, email, password);
      onAuthenticated(user);
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.message);
        setIssues(err.issues);
      } else {
        setError("Could not reach the server. Is it running?");
      }
    } finally {
      setBusy(false);
    }
  };

  const switchMode = () => {
    setMode(mode === "login" ? "register" : "login");
    setError(null);
    setIssues([]);
  };

  return (
    <div className="relative flex h-full items-center justify-center bg-canvas p-4">
      {onBack && (
        <button
          type="button"
          onClick={onBack}
          className="absolute left-4 top-4 rounded-full px-3 py-1.5 text-sm font-medium text-ink-2 hover:bg-fill hover:text-ink"
        >
          ← Back
        </button>
      )}
      <form onSubmit={submit} className="w-full max-w-sm space-y-4 rounded-3xl bg-surface p-7 shadow-xl ring-1 ring-line">
        <div className="flex flex-col items-center gap-3 pb-1 text-center">
          <img src="/brand/logo-mark.png" alt="BorakApaNi?!" width={56} height={56} className="size-14 rounded-2xl shadow-md" />
          <h1 className="text-2xl font-semibold tracking-tight text-ink">
            {mode === "login" ? "Welcome back" : "Create your account"}
          </h1>
          <p className="text-sm text-ink-2">
            {mode === "login" ? "Log in to keep chatting." : "It only takes a moment."}
          </p>
        </div>

        {mode === "register" && (
          <label className={labelClass}>
            Username
            <input
              className={inputClass}
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              autoComplete="username"
              required
            />
          </label>
        )}

        <label className={labelClass}>
          Email
          <input
            className={inputClass}
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            autoComplete="email"
            required
          />
        </label>

        <label className={labelClass}>
          Password
          <input
            className={inputClass}
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete={mode === "login" ? "current-password" : "new-password"}
            required
          />
        </label>

        {error && (
          <div role="alert" className="rounded-xl bg-fill p-3 text-sm text-danger">
            <p>{error}</p>
            {issues.length > 0 && (
              <ul className="mt-1 list-disc pl-5">
                {issues.map((i, n) => (
                  <li key={n}>
                    {i.field}: {i.message}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        <button
          type="submit"
          disabled={busy}
          className="w-full rounded-full bg-accent px-4 py-2.5 text-[15px] font-semibold text-on-accent hover:bg-accent-hover disabled:opacity-60"
        >
          {busy ? "Please wait…" : mode === "login" ? "Log in" : "Sign up"}
        </button>

        <button type="button" onClick={switchMode} className="w-full text-sm font-medium text-accent hover:underline">
          {mode === "login" ? "New here? Create an account" : "Already have an account? Log in"}
        </button>
      </form>
    </div>
  );
}
