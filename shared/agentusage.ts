export type AgentUsageWindow = { label: string; usedPercent: number; resetsAt?: number; resetText?: string };

export type AgentUsageModel = {
  name: string;
  requests?: number;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  costUsd?: number;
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
};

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
