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
  // If this is a reply: a short preview of the original (the screen prefers the live original if loaded).
  replyTo: { id: number; userId: string; username: string; content: string; deleted: boolean } | null;
  mentions: string[]; // usernames @-mentioned in the text who are members of the room
  reactions: { emoji: string; users: string[] }[]; // user ids per emoji
  // Secret message: who it was hidden from ("Hidden from Sam"). Empty for a normal message.
  hiddenFrom: { id: string; username: string }[];
};
