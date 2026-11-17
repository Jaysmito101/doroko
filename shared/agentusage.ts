export type AgentUsageWindow = { label: string; usedPercent: number; resetsAt?: number };

export type AgentUsage = {
  id: string;
  name: string;
  installed: boolean;
  checkedAt: number;
  kind: "quota" | "usage" | "unavailable" | "error";
  summary: string;
  windows: AgentUsageWindow[];
  detail: string;
};
