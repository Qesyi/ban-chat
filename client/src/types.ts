// The shape of a chat message, exactly as the server sends it.
export type ChatMessage = {
  id: number;
  roomId: string;
  userId: string;
  username: string;
  content: string;
  createdAt: string; // ISO date string
};
