// Size of the message actions menu, used to decide where to place it next to a bubble.
export const MENU_WIDTH = 268;
// A reactions row (about 64 px with its padding) plus about 44 px per action row.
export const menuHeight = (actions: number) => 64 + actions * 44;
