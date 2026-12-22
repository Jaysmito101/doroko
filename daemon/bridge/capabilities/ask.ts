import { createHash, randomBytes } from "node:crypto";
import { BRIDGE_LIMITS as L } from "../../../shared/bridge.ts";
import type { AskExtra } from "../../../shared/agentchat.ts";
import { ASK_LIMITS, checkStructured, describeAnswer, parseFormFields } from "../../../shared/asks.ts";
import { sendNotice } from "../../uplink.ts";
import { ApiError, bad, spend, type AskBlock, type Capability, type Session } from "../types.ts";
import { wsName } from "./util.ts";

type Ask = AskBlock & { session: Session; state: "waiting" | "answered" | "expired" | "cancelled"; answer?: string; value?: unknown; waiters: Set<() => void>; timer: ReturnType<typeof setTimeout> };
/** Kinds whose card stays answerable after the reply ends: the answer then starts the next message in the conversation. */
const LASTING = new Set(["form", "plan", "review"]);
const asks = new Map<string, Ask>();
const MAX_WAIT_S = 100, DEFAULT_WAIT_S = 90, MAX_OPEN = 2;

function settle(a: Ask, state: "answered" | "expired" | "cancelled", answer?: string, extra?: Partial<AskBlock>) {
  if (a.state !== "waiting") return;
  a.state = state; if (answer !== undefined) a.answer = answer;
  clearTimeout(a.timer);
  try { a.session.hooks.settle?.(a.id, state, answer, extra); } catch {}
  for (const w of a.waiters) w();
  a.waiters.clear();
}

function post(s: Session, question: string, options: string[], allowText: boolean, minutes: number, secret = false, extra: AskExtra = {}, noticeBody?: string): Ask {
  const id = randomBytes(8).toString("hex");
  const a: Ask = { id, question, options, allowText, ...extra, session: s, state: "waiting", waiters: new Set(), timer: setTimeout(() => settle(a, "expired"), minutes * 60_000) };
  asks.set(id, a);
  s.hooks.ask!({ id, question, options, allowText, ...extra });
  // `secret`: the question holds something that must not reach the server (a command, a message for another device). The card itself is shown in the conversation as always;
  // only the notification that goes through the server (inbox, push) says nothing about what is being asked.
  sendNotice({ ws: s.ws, ...(s.thread ? { thread: s.thread } : {}), kind: "ask", level: "warn", title: `Question in ${wsName(s.ws)}`, body: noticeBody ?? (secret ? "An agent needs your approval to use an encrypted channel to another device. Open the conversation to see what it is." : question + (options.length ? `\n[${options.join(" / ")}]` : "")) });
  s.logger?.info(`bridge: question ${id} asked in conversation ${s.thread}`);
  return a;
}

const approvals = new WeakMap<Session, Map<string, Ask>>();
const ALLOW = "Allow", DENY = "Deny";
/**
 * The person's explicit yes for something the agent may not do on its own (reading another device's notes). Asked once per key per reply,
 * as a card only they can answer; the answer holds for the rest of the reply. "waiting": not answered yet, call again to keep waiting.
 */
export async function approve(s: Session, key: string, question: string, secret = false, scope?: AskExtra["scope"]): Promise<"yes" | "no" | "waiting"> {
  if (!s.hooks.ask) throw new ApiError(409, "this needs the person's approval, and nobody is following this run live");
  let m = approvals.get(s);
  if (!m) approvals.set(s, (m = new Map()));
  let a = m.get(key);
  if (!a || a.state === "expired") {
    if ([...asks.values()].filter((x) => x.session === s && x.state === "waiting").length >= MAX_OPEN) throw new ApiError(429, "wait for your earlier question to be answered first");
    if (scope) spend(s, `${scope}-approvals`, 500, scope === "shell" ? "remote command approvals" : "conversation approvals"); // each one is still approved by the person (or by their "allow all this reply")
    else spend(s, "approvals", 3, "approval requests");
    m.set(key, (a = post(s, question, [ALLOW, DENY], false, 10, secret, scope ? { scope } : {})));
  }
  await waitFor(a, DEFAULT_WAIT_S);
  return a.state === "answered" ? (a.answer === ALLOW ? "yes" : "no") : a.state === "waiting" ? "waiting" : "no";
}

/**
 * approve(), turned into what an action needs: return when the person said yes, otherwise throw the refusal the agent should see.
 * `key` should name the exact thing approved (include a digest of any message), so a different message asks again.
 */
export async function requireApproval(s: Session, key: string, question: string, refused: string, secret = false, scope?: AskExtra["scope"]): Promise<void> {
  const ok = await approve(s, key, question.slice(0, L.question), secret, scope);
  if (ok === "waiting") throw new ApiError(409, "Waiting for the person to approve: repeat the same call to keep waiting.");
  if (ok === "no") throw new ApiError(403, refused);
}
/** A short stable digest, for approval keys. */
export const digest = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);
/** One line of agent-written text, cut for showing to the person. */
export const preview = (text: string, n = 300) => { const t = text.replace(/\s+/g, " ").trim(); return t.length > n ? t.slice(0, n) + "…" : t; };

/** The person answered in the dashboard (rpc chat.answer). */
export function answer(thread: string, id: string, text: string) {
  const a = asks.get(id);
  if (!a || a.session.thread !== thread) throw new Error("that question is no longer waiting");
  if (a.state !== "waiting") throw new Error(`that question was already ${a.state}`);
  if (a.kind === "secret") throw new Error("a secret is entered in its own card");
  if (a.kind) { // a form, plan or review: JSON, checked against what was asked
    const r = checkStructured(a, text);
    a.value = r.value;
    settle(a, "answered", r.json);
    a.session.logger?.info(`bridge: ${a.kind} ${id} answered`);
    return { ok: true };
  }
  if (text.length > L.answer) throw new Error("that answer is too long");
  if (!a.allowText && a.options.length && !a.options.includes(text)) throw new Error("pick one of the offered answers");
  settle(a, "answered", text);
  a.session.logger?.info(`bridge: question ${id} answered`);
  return { ok: true };
}

/** A reply in this conversation is waiting for the person. */
export const waiting = (thread: string) => [...asks.values()].some((a) => a.state === "waiting" && a.session.thread === thread);

async function waitFor(a: Ask, seconds: number) {
  if (a.state === "waiting" && seconds > 0) {
    await new Promise<void>((resolve) => {
      const done = () => { clearTimeout(t); a.waiters.delete(done); resolve(); };
      const t = setTimeout(done, seconds * 1000);
      a.waiters.add(done);
    });
  }
  const answered = a.state === "answered" ? (a.kind && a.kind !== "secret" ? { answer: a.value, summary: describeAnswer(a.kind, a.title ?? a.question, a.value) } : { answer: a.kind === "secret" ? a.value : a.answer }) : {};
  const hint = a.state !== "waiting" ? {} : { hint: `Not answered yet: call ask.wait (GET /ask/${a.id}) to keep waiting.${a.kind && LASTING.has(a.kind) ? " Or end your reply saying what you are waiting for: when the person answers later, their answer arrives as the next message." : ""}` };
  return { id: a.id, status: a.state, ...answered, ...hint };
}

/**
 * A structured card (form, plan, review, secret): the same rules and budget as a question, a longer default timeout, and the answer as data.
 * Used by the plan, review and secret capabilities.
 */
export async function postStructured(s: Session, o: { question: string; extra: AskExtra; minutes?: number; wait?: number; notice: string }) {
  if (!s.hooks.ask) throw new ApiError(409, "Nobody is following this run live, so there is nobody to show this to. Decide sensibly and explain your choice.");
  if ([...asks.values()].filter((a) => a.session === s && a.state === "waiting").length >= MAX_OPEN) throw new ApiError(429, "wait for your earlier question to be answered first");
  spend(s, "asks", L.asksPerTurn, "questions");
  return waitFor(post(s, o.question, [], false, o.minutes ?? 24 * 60, false, o.extra, o.notice), o.wait ?? DEFAULT_WAIT_S);
}

/** A secret the person entered (rpc chat.secret): the caller stores it; only "saved" and where reach the agent and the conversation. */
export function secretEntered(thread: string, id: string): { session: Session; name: string; file: string; done(ignored: boolean | undefined): void } {
  const a = asks.get(id);
  if (!a || a.session.thread !== thread || a.kind !== "secret" || !a.secret) throw new Error("that request is no longer waiting");
  if (a.state !== "waiting") throw new Error(`that request was already ${a.state}`);
  return {
    session: a.session, name: a.secret.name, file: a.secret.file,
    done(ignored) {
      a.value = { saved: true, name: a.secret!.name, file: a.secret!.file, ...(ignored !== undefined ? { gitignored: ignored } : {}) };
      a.secret = { ...a.secret!, ...(ignored !== undefined ? { ignored } : {}) };
      settle(a, "answered", "saved", { secret: a.secret });
      a.session.logger?.info(`bridge: secret ${a.secret.name} saved to ${a.secret.file}`);
    },
  };
}

const waitField = { name: "wait", type: "integer", min: 0, maxValue: MAX_WAIT_S, in: "query", desc: `Seconds to wait for the answer in this call (default ${DEFAULT_WAIT_S}).` } as const;

export const ask: Capability = {
  id: "ask", base: "/ask", section: "Reach the person", title: "Ask the person",
  summary: "Show a question card (buttons and/or a text box), or a form with several fields, and wait for the answer.",
  modes: ["chat"],
  use: ["A decision you cannot sensibly make yourself (deploy now? which of two designs? delete these files?).", "Information only the person has (a name, where a credential lives, a preference)."],
  avoid: ["Confirming routine steps or asking permission for normal work.", "Questions the code or docs answer.", "Status updates: use notify."],
  rules: [`At most ${L.asksPerTurn} questions per reply (forms, plans, reviews and secrets count too), and at most ${MAX_OPEN} waiting at once.`, "With options and no allowText, only one of the options is accepted.", "Several things to ask at once: one ask.form, not several questions.", "A form stays answerable after your reply ends: if you stop waiting, the answers arrive as the next message.", "Only in chat: elsewhere nobody is watching live, so it answers 409."],
  related: ["plan", "review", "secret", "notify"],
  example: { action: "ask.create", input: { question: "Deploy to production now?", options: ["Deploy", "Wait"], timeoutMinutes: 60 } },
  actions: [
    {
      name: "create", method: "POST", path: "", mcp: "doroko_ask",
      summary: "Ask a question and wait up to ~100 s for the answer.",
      input: [
        { name: "question", type: "text", required: true, max: L.question, desc: "Short and self-contained." },
        { name: "options", type: "string[]", maxItems: L.options, max: L.option, desc: "Buttons; put the recommended one first." },
        { name: "allowText", type: "boolean", desc: "Also offer a text box (always on when there are no options)." },
        { name: "timeoutMinutes", type: "integer", min: 1, maxValue: 24 * 60, desc: "Give up after this long (default 60)." },
        waitField,
      ],
      answer: `{"id", "status": "answered" | "waiting" | "expired" | "cancelled", "answer"?}. On "waiting" call ask.wait until it changes; on "expired" continue with a safe default and say which; "cancelled" means the reply was stopped.`,
      async run(s, i) {
        if (!s.hooks.ask) throw new ApiError(409, "Asking is not available here: nobody is following this run live. Decide sensibly and explain your choice.");
        if ([...asks.values()].filter((a) => a.session === s && a.state === "waiting").length >= MAX_OPEN) throw new ApiError(429, "wait for your earlier question to be answered first");
        spend(s, "asks", L.asksPerTurn, "questions");
        const options: string[] = i.options ?? [];
        const allowText = i.allowText === true || options.length === 0;
        const minutes = i.timeoutMinutes ?? 60;
        return waitFor(post(s, i.question, options, allowText, minutes), i.wait ?? DEFAULT_WAIT_S);
      },
    },
    {
      name: "form", method: "POST", path: "/form",
      summary: "Ask for several things at once: one card with fields (text, long text, number, choice, multiple choice, checkbox); the answers come back as one object.",
      input: [
        { name: "title", type: "string", required: true, max: ASK_LIMITS.title, desc: "What the form is for, shown as its heading." },
        { name: "intro", type: "text", max: L.question, desc: "A sentence or two above the fields (optional)." },
        { name: "fields", type: "object[]", required: true, maxItems: ASK_LIMITS.fields, desc: `Each {"name", "label", "type": "text" | "textarea" | "number" | "choice" | "multi" | "checkbox", "options"? (for choice and multi), "required"?, "placeholder"?, "help"?, "default"?}. At most ${ASK_LIMITS.fields}.` },
        { name: "timeoutMinutes", type: "integer", min: 1, maxValue: 7 * 24 * 60, desc: "Stop waiting after this long (default 1 day)." },
        waitField,
      ],
      answer: `Like ask.create; "answer" is {fieldName: value or null}, with a "summary" in words.`,
      async run(s, i) {
        let fields;
        try { fields = parseFormFields(i.fields); } catch (e) { throw bad((e as Error).message); }
        return postStructured(s, { question: i.intro ?? i.title, extra: { kind: "form", title: i.title, fields }, minutes: i.timeoutMinutes, wait: i.wait, notice: `A form to fill in: ${i.title}` });
      },
    },
    {
      name: "wait", method: "GET", path: "/{id}", mcp: "doroko_ask_wait",
      summary: "Keep waiting (up to ~100 s per call) for an earlier question's answer.",
      input: [{ name: "id", type: "id", required: true, in: "path", desc: "The id ask.create returned." }, waitField],
      answer: "Same as ask.create.",
      run(s, i) {
        const a = asks.get(i.id);
        if (!a || a.session !== s) throw new ApiError(404, "unknown question");
        return waitFor(a, i.wait ?? DEFAULT_WAIT_S);
      },
    },
  ],
  onClose(s) {
    for (const [id, a] of asks) {
      if (a.session !== s) continue;
      if (a.state === "waiting" && a.kind && LASTING.has(a.kind)) { // still answerable from the conversation (daemon/agentchat.ts answer)
        a.state = "cancelled"; clearTimeout(a.timer);
        try { s.hooks.settle?.(a.id, "open"); } catch {}
        for (const w of a.waiters) w();
      } else { settle(a, "cancelled"); clearTimeout(a.timer); }
      asks.delete(id);
    }
  },
};
