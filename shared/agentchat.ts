// Agent chat: the normalised shape of a conversation with a coding agent, shared by the daemon (which produces it from each
// CLI's own output format) and the dashboard (which renders it). Every agent, however different its CLI, ends up as these blocks.

/** One piece of an assistant reply, in the order it happened. */
export type Block =
  | { k: "text"; text: string }
  | { k: "tool"; id: string; name: string; input: string; status: "running" | "ok" | "error"; output: string }
  | { k: "error"; text: string };

export type Attachment = { name: string; mime: string; size: number; id: string };

export type Turn = {
  id: string;
  prompt: string;
  attachments: Attachment[];
  startedAt: number;
  endedAt: number; // 0 while running
  state: "running" | "done" | "error" | "stopped";
  blocks: Block[];
  /** What the agent reported using for this reply (not every agent reports every number). */
  usage?: { input: number; output: number; cost?: number };
  /** Bumped on every change to this turn so a poller only fetches what moved. */
  rev: number;
};

export type ThreadSummary = {
  id: string; agent: string; ws: string; title: string; createdAt: number; updatedAt: number; turns: number; running: boolean;
  model?: string;
};
export type Thread = ThreadSummary & { effort?: string; session?: string; rev: number; turnList: Turn[] };

/** A poll answer: the thread's meta plus only the turns that changed since the caller's revision. */
export type ThreadPoll = { thread: ThreadSummary; rev: number; turns: Turn[]; total: number };

export const LIMITS = {
  prompt: 8000,
  images: 3,
  imageBytes: 1_500_000, // after the browser downsizes it; the daemon enforces this too
  chunkBytes: 12 * 1024, // base64 characters per upload message (requests are capped at 16 KB)
  mentions: 20,
  turnBytes: 256 * 1024, // per turn, newest kept
  toolInput: 2000,
  toolOutput: 4000,
  threads: 40,
} as const;

/** How an agent shows an image to the person: a markdown image whose address is `doroko-image:<path inside the workspace>`. */
export const IMAGE_SCHEME = "doroko-image:";

/** Added to what the agent is told (never to what the person sees). Short on purpose. */
export const AGENT_PREAMBLE =
  "You are being used through Doroko with full CLI permissions. Follow the user's request and use the tools available in the selected agent CLI. " +
  "To show the user an image that exists inside this workspace (a screenshot, a diagram, a chart), write it as a markdown image whose " +
  "address is doroko-image: followed by the path relative to the workspace root, for example ![login page](doroko-image:docs/login.png). " +
  "Only png, jpg, gif, webp, svg and similar image files can be shown. Keep replies concise and use markdown.";
