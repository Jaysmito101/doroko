export type ReferencePrompt = { id: string; title: string; text: string; files: string[]; images: { name: string; mime: string; path: string }[] };
export type ContinuousState = "running" | "waiting-quota" | "waiting-review" | "paused" | "completed" | "stopped" | "error";
export type ProposalState = "working" | "pending" | "reworking" | "approved" | "rejected" | "over-limit" | "error";
export type PatchRevision = {
  revision: number;
  createdAt: number;
  diff: string;
  files: string[];
  codeLines: number;
  withinLimit: boolean;
  summary: string;
};
export type ContinuousProposal = {
  id: string;
  iteration: number;
  reference?: string;
  referenceId?: string;
  baseCommit: string;
  title: string;
  state: ProposalState;
  revisions: PatchRevision[];
  comment?: string;
  branch?: string;
  error?: string;
  createdAt: number;
  updatedAt: number;
};
export type ContinuousTask = {
  id: string;
  ws: string;
  agent: string;
  prompt: string;
  references: ReferencePrompt[];
  model?: string;
  effort?: string;
  baseBranch: string;
  maxIterations: number;
  maxActiveItems: number;
  maxCodeLines: number;
  completedIterations: number;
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
};
export type ContinuousTaskSummary = Omit<ContinuousTask, "proposals" | "references" | "prompt"> & {
  proposals: ContinuousProposalSummary[];
  referencesCount: number;
  promptPreview: string;
};
export type WorkspaceNote = { id: string; title: string; content: string; createdAt: number; updatedAt: number };
