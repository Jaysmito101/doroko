export type AgentUsageWindow = { label: string; usedPercent: number; resetsAt?: number; resetText?: string };

export type AgentUsageModel = {
  name: string;
  requests?: number;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  costUsd?: number;
};

/** Who a coding agent is signed in as, in its own words. It goes to the owner's browsers only: never to agents, logs or the server. */
export type AgentAccount = {
  /** The same for one account on every device, so a plan used on two devices is shown once. Says nothing about the account itself. */
  key?: string;
  name?: string;
  plan?: string;
  /** How it is signed in, or the providers it has keys for. */
  method?: string;
};

export type AgentUsage = {
  id: string;
  name: string;
  installed: boolean;
  checkedAt: number;
  kind: "quota" | "usage" | "unavailable" | "error";
  summary: string;
  windows: AgentUsageWindow[];
  models?: AgentUsageModel[];
  note?: string;
  account?: AgentAccount;
  /** Of the CLI, where something depends on it. */
  version?: string;
  /** The last check went wrong; the rest is from the one before (`checkedAt`). */
  failed?: { at: number; why: string };
};

/** A device looks again by itself this often while it is in use (daemon/agentusage.ts). */
export const USAGE_EVERY = 5 * 60_000;

export type AgentModelEffort = { id: string; label: string };

export type AgentModelOption = {
  id: string;
  label: string;
  description?: string;
  efforts: AgentModelEffort[];
  defaultEffort?: string;
  /** Some CLIs expose each effort as a separate model slug. */
  modelIdsByEffort?: Record<string, string>;
};

export type AgentModelCatalog = {
  agent: string;
  checkedAt: number;
  models: AgentModelOption[];
  defaultModel?: string;
  effortLabel: string;
  note?: string;
};
