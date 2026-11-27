import type { ChatMessage } from "./types.ts";

export type User = { id: string; username: string; email: string; about: string; showPresence: boolean };
export type Room = {
  id: string;
  type: "group" | "direct";
  name: string | null;
  // DMs have no name: this is the person on the other side.
  otherUsername: string | null;
  // DMs: the other person's "about" line.
  otherAbout: string | null;
  // DMs: the other person's id, and whether they are online / when they were last seen. Both are
  // null when presence is hidden (by them or by me) or unknown: show nothing then.
  otherUserId: string | null;
  otherOnline: boolean | null;
  otherLastSeen: string | null; // ISO date
  // Groups only: the first few members' usernames (for the avatar collage); empty for DMs and #general.
  memberNames: string[];
  // The optional blurb under a group's name.
  description: string | null;
  // Owner = holds the master key. canManage = owner OR admin (may add/remove people, edit the group).
  // These only decide which buttons we show; the server checks every request anyway.
  isOwner: boolean;
  canManage: boolean;
  // Messages from other people I haven't read yet (the server counts, so it survives a reload).
  unreadCount: number;
  // DMs only (null for groups): how far the OTHER person has received / read. Drives my ticks.
  otherDeliveredUpTo: number | null;
  otherReadUpTo: number | null;
  // The system room (#general): nobody can leave it.
  isSystem: boolean;
  // The newest message I may see here (for the preview line under the chat's name), or null.
  lastMessage: {
    id: number;
    userId: string;
    username: string;
    content: string; // first 100 characters; "" if deleted
    createdAt: string;
    deleted: boolean;
  } | null;
};

// One hit from searching my chats.
export type SearchResult = {
  messageId: number;
  roomId: string;
  roomType: "group" | "direct";
  roomName: string | null;
  otherUsername: string | null; // DMs: the person on the other side
  userId: string;
  username: string; // who wrote it
  snippet: string;
  createdAt: string;
};

export type MemberRole = "owner" | "admin" | "member";
// Someone you can start a chat with (the "phonebook"): never includes the email.
export type Person = { id: string; username: string; about: string };
// One person's profile card: who they are, the groups we share, and my DM with them (null = none).
export type Profile = { user: Person; commonGroups: { id: string; name: string }[]; dmRoomId: string | null };
export type Member = { id: string; username: string; about: string; role: MemberRole; isOwner: boolean };

// What to call a room on screen.
export function roomLabel(room: Room): string {
  if (room.type === "group") return `#${room.name ?? "group"}`;
  return room.otherUsername ? `@${room.otherUsername}` : "Deleted user";
}
export type FieldIssue = { field: string; message: string };

// Thrown for any non-2xx answer, carrying the server's explanation.
export class ApiError extends Error {
  status: number;
  issues: FieldIssue[];

  constructor(status: number, message: string, issues: FieldIssue[] = []) {
    super(message);
    this.status = status;
    this.issues = issues;
  }
}

async function request<T>(path: string, options: { method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"; body?: unknown } = {}): Promise<T> {
  const method = options.method ?? "GET";
  const res = await fetch(path, {
    method,
    credentials: "same-origin", // send our login cookie
    // POSTs and PATCHes ALWAYS carry a JSON body, even "{}": the server rejects a JSON request with no body.
    headers: method === "POST" || method === "PUT" || method === "PATCH" ? { "Content-Type": "application/json" } : undefined,
    body: method === "POST" || method === "PUT" || method === "PATCH" ? JSON.stringify(options.body ?? {}) : undefined,
  });

  if (res.status === 204) return undefined as T;

  const data: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const body = (data ?? {}) as { error?: string; message?: string; issues?: FieldIssue[] };
    throw new ApiError(res.status, body.message ?? body.error ?? res.statusText, body.issues ?? []);
  }
  return data as T;
}

// Prefer the specific reason ("3-32 characters...") over the generic "Invalid input".
export function errorText(err: unknown): string {
  if (err instanceof ApiError) return err.issues[0]?.message ?? err.message;
  return "Something went wrong. Try again.";
}

export const api = {
  me: () => request<{ user: User }>("/auth/me").then((r) => r.user),
  login: (email: string, password: string) =>
    request<{ user: User }>("/auth/login", { method: "POST", body: { email, password } }).then((r) => r.user),
  register: (username: string, email: string, password: string) =>
    request<{ user: User }>("/auth/register", { method: "POST", body: { username, email, password } }).then(
      (r) => r.user,
    ),
  updateAbout: (about: string) =>
    request<{ user: User }>("/auth/me", { method: "PATCH", body: { about } }).then((r) => r.user),
  // Privacy switch: false = nobody sees my online / last seen, and I don't see theirs.
  setShowPresence: (showPresence: boolean) =>
    request<{ user: User }>("/auth/me", { method: "PATCH", body: { showPresence } }).then((r) => r.user),
  logout: () => request<void>("/auth/logout", { method: "POST" }),
  rooms: () => request<{ rooms: Room[] }>("/rooms").then((r) => r.rooms),
  // Create a group together with its first members (their user ids).
  createRoom: (name: string, memberIds: string[] = []) =>
    request<{ room: { id: string } }>("/rooms", { method: "POST", body: { name, memberIds } }).then((r) => r.room),
  profile: (userId: string) => request<Profile>(`/users/${userId}`),
  // q = "" -> people I already chat with; otherwise a search over everyone.
  people: (q: string) => request<{ users: Person[] }>(`/users?q=${encodeURIComponent(q)}`).then((r) => r.users),
  openDm: (username: string) =>
    request<{ room: { id: string } }>("/dms", { method: "POST", body: { username } }).then((r) => r.room),
  // Messages older than `before` (a message id). `limit` defaults to 50 on the server.
  olderMessages: (roomId: string, before: number, limit?: number) =>
    request<{ messages: ChatMessage[]; hasMore: boolean }>(
      `/rooms/${roomId}/messages?before=${before}${limit ? `&limit=${limit}` : ""}`,
    ),
  search: (q: string) =>
    request<{ results: SearchResult[] }>(`/search?q=${encodeURIComponent(q)}`).then((r) => r.results),
  members: (roomId: string) =>
    request<{ members: Member[] }>(`/rooms/${roomId}/members`).then((r) => r.members),
  // Leaving = removing yourself.
  removeMember: (roomId: string, userId: string) =>
    request<void>(`/rooms/${roomId}/members/${userId}`, { method: "DELETE" }),
  updateRoom: (roomId: string, changes: { name?: string; description?: string }) =>
    request<{ room: { id: string } }>(`/rooms/${roomId}`, { method: "PATCH", body: changes }),
  // Delete a DM from MY list (the other person keeps theirs).
  hideRoom: (roomId: string) => request<void>(`/rooms/${roomId}/hide`, { method: "POST" }),
  // "I have received / read up to message N in this room." (Reading also counts as received.)
  sendReceipt: (roomId: string, report: { read?: number; delivered?: number }) =>
    request<void>(`/rooms/${roomId}/receipts`, { method: "POST", body: report }),
  editMessage: (roomId: string, messageId: number, content: string) =>
    request<{ message: ChatMessage }>(`/rooms/${roomId}/messages/${messageId}`, {
      method: "PATCH",
      body: { content },
    }).then((r) => r.message),
  // One reaction per person per message: reacting again replaces it.
  react: (roomId: string, messageId: number, emoji: string) =>
    request<{ message: ChatMessage }>(`/rooms/${roomId}/messages/${messageId}/reaction`, {
      method: "PUT",
      body: { emoji },
    }).then((r) => r.message),
  unreact: (roomId: string, messageId: number) =>
    request<{ message: ChatMessage }>(`/rooms/${roomId}/messages/${messageId}/reaction`, {
      method: "DELETE",
    }).then((r) => r.message),
  deleteMessage: (roomId: string, messageId: number) =>
    request<void>(`/rooms/${roomId}/messages/${messageId}`, { method: "DELETE" }),
  deleteRoom: (roomId: string) => request<void>(`/rooms/${roomId}`, { method: "DELETE" }),
  setRole: (roomId: string, userId: string, role: "admin" | "member") =>
    request<void>(`/rooms/${roomId}/members/${userId}`, { method: "PATCH", body: { role } }),
  transferRoom: (roomId: string, userId: string) =>
    request<void>(`/rooms/${roomId}/transfer`, { method: "POST", body: { userId } }),
  addMember: (roomId: string, username: string) =>
    request<{ added: boolean }>(`/rooms/${roomId}/members`, { method: "POST", body: { username } }),
};
