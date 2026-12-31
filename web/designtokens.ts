/** Every value of styles/tokens.css and what it is for, as the design page (design.tsx) shows them. design.test.ts keeps the two the same. */
export type TokenShow = "colour" | "text" | "space" | "corner" | "size" | "shadow" | "font";
export const TOKENS: { title: string; show: TokenShow; tokens: [name: string, use: string][] }[] = [
  { title: "Surfaces and lines", show: "colour", tokens: [["bg", "The page"], ["surface", "Cards, sheets"], ["surface-2", "Buttons, wells, hover"], ["surface-3", "Pressed, code"], ["border", "Hairlines"], ["border-strong", "Edges of controls"], ["overlay", "Behind a dialog"]] },
  { title: "Text", show: "colour", tokens: [["text", "Main text"], ["text-2", "Labels, second line"], ["text-3", "Hints, times"]] },
  { title: "Accent and states", show: "colour", tokens: [["accent", "The one main action, selected"], ["accent-fg", "Text on accent"], ["accent-soft", "Behind selected"], ["ok", "Worked, online"], ["ok-soft", "Behind ok"], ["warn", "Needs a look"], ["warn-soft", "Behind warn"], ["danger", "Failed, deletes"], ["danger-soft", "Behind danger"]] },
  { title: "Charts, in this order", show: "colour", tokens: [["viz-0", "Everything else"], ["viz-1", "1st series"], ["viz-2", "2nd"], ["viz-3", "3rd"], ["viz-4", "4th"], ["viz-5", "5th"], ["viz-6", "6th"], ["viz-7", "7th"]] },
  { title: "Agents and code", show: "colour", tokens: [["mark-1", "Agent mark"], ["mark-2", "Agent mark"], ["mark-3", "Agent mark"], ["mark-4", "Agent mark"], ["diff-add-bg", "Added line"], ["diff-del-bg", "Removed line"], ["tk-comment", "Comment"], ["tk-string", "String"], ["tk-number", "Number"], ["tk-keyword", "Keyword"]] },
  { title: "Text sizes", show: "text", tokens: [["fs-xs", "Hints, times, badges"], ["fs-sm", "Buttons, labels, lists"], ["fs-md", "Body"], ["fs-lg", "Page title"], ["fs-xl", "One big number"]] },
  { title: "Fonts", show: "font", tokens: [["font-sans", "Everything people read"], ["font-mono", "Paths, code, commands"]] },
  { title: "Spacing", show: "space", tokens: [["sp-1", "Icon and its text"], ["sp-2", "Controls in a row"], ["sp-3", "Rows in a card"], ["sp-4", "Inside a card, page edge"], ["sp-5", "Between sections"], ["sp-6", "Around empty states"]] },
  { title: "Corners", show: "corner", tokens: [["r-1", "Badges, code"], ["r-2", "Buttons, inputs"], ["r-3", "Cards"], ["r-4", "Sheets"]] },
  { title: "Shadows", show: "shadow", tokens: [["shadow-soft", "Cards"], ["shadow", "Menus, sheets"]] },
  { title: "Sizes", show: "size", tokens: [["ctl-h", "Buttons, inputs"], ["ctl-h-sm", "Small buttons"], ["hit", "Smallest thing to tap"], ["header-h", "Page header"], ["topbar-h", "Desktop top bar"], ["nav-h", "Phone navigation"], ["sidebar-w", "Side rail"], ["sat", "Phone notch"], ["sab", "Phone home bar"], ["lh", "Line height"]] },
];
