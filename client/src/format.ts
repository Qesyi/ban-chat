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
