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
  onClose,
}: {
  user: User;
  onSave: (about: string) => Promise<void>;
  onSavePresence: (showPresence: boolean) => Promise<void>;
  onLogout: () => void;
  onClose: () => void;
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
    <div className="border-b border-zinc-200 bg-zinc-50 px-4 py-4 text-sm dark:border-zinc-800 dark:bg-zinc-950">
      <div className="flex items-center gap-4">
        <Avatar name={user.username} size="lg" />
        <div className="min-w-0 flex-1">
          <p className="truncate text-base font-semibold text-zinc-900 dark:text-zinc-100">@{user.username}</p>
          <p className="truncate text-xs text-zinc-500">{user.email}</p>
        </div>
        <button onClick={onClose} className="self-start text-xs text-zinc-500 hover:underline">
          Close
        </button>
      </div>

      <form onSubmit={submit} className="mt-4 space-y-2">
        <label htmlFor="about" className="block text-xs font-medium text-zinc-500">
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
          className="w-full resize-none rounded-lg border border-zinc-300 bg-white px-3 py-2 text-zinc-900 outline-none focus:border-violet-500 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100"
        />
        <div className="flex items-center justify-between gap-3">
          <span className="text-xs text-zinc-500">
            {about.length}/{MAX_ABOUT}
          </span>
          <div className="flex items-center gap-3">
            {saved && <span className="text-xs text-emerald-600">Saved</span>}
            <button
              type="submit"
              disabled={busy || !changed}
              className="rounded-lg bg-violet-600 px-3 py-1.5 font-medium text-white hover:bg-violet-500 disabled:opacity-50"
            >
              Save
            </button>
          </div>
        </div>
        {error && (
          <p role="alert" className="text-xs text-red-600">
            {error}
          </p>
        )}
      </form>

      <div className="mt-4 border-t border-zinc-200 pt-3 dark:border-zinc-800">
        <label className="flex cursor-pointer items-start gap-3">
          <input
            type="checkbox"
            checked={user.showPresence}
            disabled={presenceBusy}
            onChange={() => void togglePresence()}
            className="mt-1 h-4 w-4 accent-violet-600"
          />
          <span>
            <span className="block font-medium text-zinc-900 dark:text-zinc-100">Show when I'm online</span>
            <span className="block text-xs text-zinc-500">
              Shows your online status and "last seen" to people you chat with. If you turn it off, you can't see
              theirs either.
            </span>
          </span>
        </label>
        {presenceError && (
          <p role="alert" className="mt-1 text-xs text-red-600">
            {presenceError}
          </p>
        )}
      </div>

      <div className="mt-4 border-t border-zinc-200 pt-3 dark:border-zinc-800">
        <button
          onClick={onLogout}
          className="rounded-lg border border-red-300 px-3 py-1.5 font-medium text-red-600 hover:bg-red-50 dark:border-red-900 dark:hover:bg-red-950"
        >
          Log out
        </button>
      </div>
    </div>
  );
}
