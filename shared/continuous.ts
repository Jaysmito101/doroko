export type WorkPrompt = { id: string; title: string; text: string; files: string[]; images: { name: string; mime: string; path: string }[] };
export type ContinuousState = "running" | "waiting-quota" | "waiting-review" | "paused" | "completed" | "stopped" | "error";
export type ProposalState = "working" | "pending" | "reworking" | "approved" | "rejected" | "over-limit" | "error";
export type ProposalActivity = {
  id: string;
  at: number;
  revision: number;
  kind: "message" | "tool" | "error" | "step" | "session";
  title: string;
  text: string;
  stepIndex?: number;
  sessionId?: string;
  toolId?: string;
  status?: "running" | "ok" | "error";
  output?: string;
};
export type ReviewAttachment = {
  id: string;
  name: string;
  mime: string;
  size: number;
  kind: "image" | "text";
  source?: "agent" | "reviewer";
  storageName?: string;
};
export type PatchReviewComment = { id: string; file: string; line: number; side: "before" | "after"; text: string; createdAt: number };
export type PatchRevision = {
  revision: number;
  createdAt: number;
  diff: string;
  files: string[];
  codeLines: number;
  withinLimit: boolean;
  summary: string;
  explanation: string;
  attachments: ReviewAttachment[];
  reviewComments?: PatchReviewComment[];
  /** the review feedback this revision was sent back with (general and inline), kept for later sessions */
  feedback?: string;
  /** "reviewer" when you made this revision by editing the patch yourself; the agent's otherwise */
  author?: "agent" | "reviewer";
};
export type ContinuousProposal = {
  id: string;
  iteration: number;
  promptId?: string;
  promptTitle?: string;
  baseCommit: string;
  title: string;
  state: ProposalState;
  revisions: PatchRevision[];
  activity: ProposalActivity[];
  currentWork?: string;
  comment?: string;
  branch?: string;
  /** The approved branch was successfully pushed to a remote. */
  publishedAt?: number;
  publishedRemote?: string;
  error?: string;
  /** automatic retries used after temporary provider or network failures (reset when the patch is delivered) */
  retries?: number;
  createdAt: number;
  updatedAt: number;
};
export type ContinuousTask = {
  id: string;
  ws: string;
  agent: string;
  prompts: WorkPrompt[];
  model?: string;
  effort?: string;
  baseBranch: string;
  maxActiveItems: number;
  maxCodeLines: number;
  iterationsStarted: number;
  state: ContinuousState;
  nextCheckAt?: number;
  lastError?: string;
  proposals: ContinuousProposal[];
  createdAt: number;
  updatedAt: number;
};
export type ContinuousProposalSummary = Omit<ContinuousProposal, "revisions"> & {
  revision: number;
  files: string[];
  codeLines: number;
  withinLimit: boolean;
  attachmentsCount: number;
};
export type ContinuousTaskSummary = Omit<ContinuousTask, "proposals" | "prompts"> & {
  proposals: ContinuousProposalSummary[];
  promptsCount: number;
  promptPreview: string;
};
export type WorkspaceNote = { id: string; title: string; content: string; createdAt: number; updatedAt: number };
