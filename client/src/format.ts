// "last seen today at 14:32" / "last seen yesterday at ..." / "last seen 3 Nov at ..."
export function lastSeenText(iso: string): string {
  const seen = new Date(iso);
  const time = seen.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  const dayMs = 24 * 60 * 60 * 1000;
  if (seen >= startOfToday) return `last seen today at ${time}`;
  if (seen.getTime() >= startOfToday.getTime() - dayMs) return `last seen yesterday at ${time}`;
  return `last seen ${seen.toLocaleDateString([], { day: "numeric", month: "short" })} at ${time}`;
}

// A message made of only 1 to 3 emoji (nothing else): shown big, without a bubble, like iMessage.
const EMOJI_ONLY = /^(?:\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic}|\p{Emoji_Modifier})*\s*){1,3}$/u;
export const isEmojiOnly = (text: string) => EMOJI_ONLY.test(text.trim());
