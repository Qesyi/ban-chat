export type User = { id: string; username: string; email: string };
export type Room = {
  id: string;
  type: "group" | "direct";
  name: string | null;
  // DMs have no name: this is the person on the other side.
  otherUsername: string | null;
  isCreator: boolean;
};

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

async function request<T>(path: string, options: { method?: "GET" | "POST"; body?: unknown } = {}): Promise<T> {
  const method = options.method ?? "GET";
  const res = await fetch(path, {
    method,
    credentials: "same-origin", // send our login cookie
    // POSTs ALWAYS carry a JSON body, even "{}": the server rejects a JSON POST with no body.
    headers: method === "POST" ? { "Content-Type": "application/json" } : undefined,
    body: method === "POST" ? JSON.stringify(options.body ?? {}) : undefined,
  });

  if (res.status === 204) return undefined as T;

  const data: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const body = (data ?? {}) as { error?: string; message?: string; issues?: FieldIssue[] };
    throw new ApiError(res.status, body.message ?? body.error ?? res.statusText, body.issues ?? []);
  }
  return data as T;
}

export const api = {
  me: () => request<{ user: User }>("/auth/me").then((r) => r.user),
  login: (email: string, password: string) =>
    request<{ user: User }>("/auth/login", { method: "POST", body: { email, password } }).then((r) => r.user),
  register: (username: string, email: string, password: string) =>
    request<{ user: User }>("/auth/register", { method: "POST", body: { username, email, password } }).then(
      (r) => r.user,
    ),
  logout: () => request<void>("/auth/logout", { method: "POST" }),
  rooms: () => request<{ rooms: Room[] }>("/rooms").then((r) => r.rooms),
  createRoom: (name: string) =>
    request<{ room: { id: string } }>("/rooms", { method: "POST", body: { name } }).then((r) => r.room),
  openDm: (username: string) =>
    request<{ room: { id: string } }>("/dms", { method: "POST", body: { username } }).then((r) => r.room),
  addMember: (roomId: string, username: string) =>
    request<{ added: boolean }>(`/rooms/${roomId}/members`, { method: "POST", body: { username } }),
};
