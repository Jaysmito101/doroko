import { json } from "./http.ts";
import type { Session } from "./auth.ts";
import { recentAudit } from "./audit.ts";
export async function handleAccount(req: Request, s: Session, path: string): Promise<Response | null> {
  const method = req.method;

  if (path === "/api/account" && method === "GET") {
    return json({ accountId: s.userId });
  }
  if (path === "/api/account/audit" && method === "GET") return json(recentAudit(s.userId, 100));
  return null;
}
