import { useState } from "react";
import type { FormEvent } from "react";
import { errorText, type User } from "./api.ts";
import Avatar from "./Avatar.tsx";

const MAX_ABOUT = 139; // same limit as the server

export default function ProfilePanel({
  user,
  onSave,
  onSavePresence,
  onLogout,
}: {
  user: User;
  onSave: (about: string) => Promise<void>;
  onSavePresence: (showPresence: boolean) => Promise<void>;
  onLogout: () => void;
}) {
  const [about, setAbout] = useState(user.about);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [presenceBusy, setPresenceBusy] = useState(false);
  const [presenceError, setPresenceError] = useState<string | null>(null);

  const changed = about.trim() !== user.about;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !changed) return;
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      await onSave(about.trim());
      setSaved(true);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const togglePresence = async () => {
    if (presenceBusy) return;
    setPresenceBusy(true);
    setPresenceError(null);
    try {
      await onSavePresence(!user.showPresence);
    } catch (err) {
      setPresenceError(errorText(err));
    } finally {
      setPresenceBusy(false);
    }
  };

  return (
    <div className="text-sm">
      <div className="flex flex-col items-center gap-1 pb-4 pt-1 text-center">
        <Avatar name={user.username} size="lg" />
        <p className="mt-2 text-xl font-semibold tracking-tight text-ink">@{user.username}</p>
        <p className="text-xs text-ink-2">{user.email}</p>
      </div>

      <form onSubmit={submit} className="space-y-2">
        <label htmlFor="about" className="block px-1 text-xs font-medium uppercase tracking-wide text-ink-2">
          About
        </label>
        <textarea
          id="about"
          value={about}
          onChange={(e) => {
            setAbout(e.target.value);
            setSaved(false);
          }}
          maxLength={MAX_ABOUT}
          rows={2}
          placeholder="Say something about yourself"
          className="w-full resize-none rounded-2xl bg-fill px-3.5 py-2.5 text-[15px] text-ink outline-none placeholder:text-ink-3 focus:ring-2 focus:ring-accent"
        />
        <div className="flex items-center justify-between gap-3 px-1">
          <span className="text-xs text-ink-3">
            {about.length}/{MAX_ABOUT}
          </span>
          <div className="flex items-center gap-3">
            {saved && <span className="text-xs text-ok">Saved</span>}
            <button
              type="submit"
              disabled={busy || !changed}
              className="rounded-full bg-accent px-4 py-1.5 font-semibold text-on-accent hover:bg-accent-hover disabled:opacity-40"
            >
              Save
            </button>
          </div>
        </div>
        {error && (
          <p role="alert" className="px-1 text-xs text-danger">
            {error}
          </p>
        )}
      </form>

      <label className="mt-5 flex cursor-pointer items-center justify-between gap-4 rounded-2xl bg-fill px-4 py-3">
        <span>
          <span className="block font-medium text-ink">Show when I'm online</span>
          <span className="mt-0.5 block text-xs text-ink-2">
            Shows your online status and "last seen" to people you chat with. If you turn it off, you can't see
            theirs either.
          </span>
        </span>
        <input
          type="checkbox"
          role="switch"
          checked={user.showPresence}
          disabled={presenceBusy}
          onChange={() => void togglePresence()}
          className="peer sr-only"
        />
        {/* The switch: a track with a sliding knob, driven by the (hidden) checkbox next to it. */}
        <span
          aria-hidden="true"
          className="relative h-7 w-12 shrink-0 rounded-full bg-fill-2 transition-colors peer-checked:bg-ok peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-accent peer-disabled:opacity-50 after:absolute after:left-0.5 after:top-0.5 after:h-6 after:w-6 after:rounded-full after:bg-white after:shadow after:transition-transform after:content-[''] peer-checked:after:translate-x-5"
        />
      </label>
      {presenceError && (
        <p role="alert" className="mt-1 px-1 text-xs text-danger">
          {presenceError}
        </p>
      )}

      <button
        onClick={onLogout}
        className="mt-5 w-full rounded-2xl bg-fill py-3 text-[15px] font-semibold text-danger hover:bg-fill-2"
      >
        Log out
      </button>
    </div>
  );
}
