// The shape of a chat message, exactly as the server sends it.
export type ChatMessage = {
  id: number;
  roomId: string;
  userId: string;
  username: string;
  content: string; // "" once the author deleted it for everyone
  createdAt: string; // ISO date string
  editedAt: string | null; // set after an edit: the screen shows "edited"
  deletedAt: string | null; // set after a delete: the screen shows "This message was deleted"
};
