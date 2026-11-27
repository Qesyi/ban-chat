import { useState } from "react";
import type { FormEvent } from "react";
import { errorText } from "./api.ts";

// One text box + button that runs an async action and shows what went wrong, if anything.
export default function InlineForm({
  placeholder,
  button,
  onSubmit,
}: {
  placeholder: string;
  button: string;
  onSubmit: (value: string) => Promise<void>;
}) {
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const text = value.trim();
    if (!text || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onSubmit(text);
      setValue("");
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="space-y-1">
      <div className="flex gap-2">
        <input
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder={placeholder}
          maxLength={64}
          className="min-w-0 flex-1 rounded-xl bg-fill px-3 py-2 text-sm text-ink outline-none placeholder:text-ink-3 focus:ring-2 focus:ring-accent"
        />
        <button
          type="submit"
          disabled={busy || !value.trim()}
          className="rounded-xl bg-accent px-3.5 py-2 text-sm font-semibold text-on-accent hover:bg-accent-hover disabled:opacity-40"
        >
          {button}
        </button>
      </div>
      {error && (
        <p role="alert" className="text-xs text-danger">
          {error}
        </p>
      )}
    </form>
  );
}
