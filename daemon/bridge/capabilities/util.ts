import * as workspaces from "../../workspaces.ts";

/** A workspace's display name, for notices (never fails). */
export const wsName = (id: string) => { try { return workspaces.get(id).name; } catch { return "a workspace"; } };
