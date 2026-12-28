import { json } from "./http.ts";
import type { Session } from "./auth.ts";

export async function handleAccount(req: Request, s: Session, path: string): Promise<Response | null> {
  return path === "/api/account" && req.method === "GET" ? json({ accountId: s.userId }) : null;
}
