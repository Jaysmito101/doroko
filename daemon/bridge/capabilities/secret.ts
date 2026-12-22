import { ASK_LIMITS as A, SECRET_FILE, SECRET_NAME } from "../../../shared/asks.ts";
import { bad, type Capability } from "../types.ts";
import { postStructured } from "./ask.ts";

/**
 * A secret (an API key, a token, a password) the person types into a card of its own. Doroko writes it straight into an env file in the
 * workspace on this device: the value never enters the conversation, the agent's context, the server, the inbox or a log. The agent only
 * learns that it was saved, and where. It travels from the dashboard over the end-to-end encrypted channel to this device.
 */
export const secret: Capability = {
  id: "secret", base: "/secret", section: "Reach the person", title: "Ask for a secret",
  summary: "Ask the person for an API key or other secret; it is written into an env file (.env) in the workspace without ever passing through you.",
  modes: ["chat"],
  use: ["The work needs a credential the person has (an API key, a token, a database password) and it belongs in an env file."],
  avoid: [
    "Asking for a secret with ask or a form (that puts it in the conversation and your context).",
    "Reading the value back or printing it: refer to the variable by name (process.env.NAME, os.environ[\"NAME\"]) instead.",
  ],
  rules: [
    "Name the variable (letters, digits, _), say why it is needed, and pick the env file: `.env` (default) or `.env.<suffix>`, at the workspace root or in a folder of it.",
    "An existing line for the same variable is replaced; everything else in the file is kept. The file is created with owner-only permissions.",
    "The answer says whether git ignores the file. If it does not, tell the person and suggest adding it to .gitignore before any commit.",
    "Never echo, log or commit the value, and never read the file into the conversation.",
    "Counts toward the per-reply limit on questions; it is cancelled when your reply ends.",
  ],
  related: ["ask"],
  example: { action: "secret.request", input: { name: "STRIPE_SECRET_KEY", why: "To run the payment tests against your Stripe test account." } },
  actions: [{
    name: "request", method: "POST", path: "",
    summary: "Ask the person to enter a secret; wait (up to ~100 s) until it is saved.",
    input: [
      { name: "name", type: "string", required: true, max: A.secretName, desc: "The environment variable, e.g. OPENAI_API_KEY." },
      { name: "why", type: "text", required: true, max: 600, desc: "What it is for, in a sentence (shown to the person)." },
      { name: "file", type: "string", max: 200, desc: "The env file, relative to the workspace (default .env)." },
      { name: "timeoutMinutes", type: "integer", min: 1, maxValue: 24 * 60, desc: "Stop waiting after this long (default 60)." },
      { name: "wait", type: "integer", min: 0, maxValue: 100, in: "query", desc: "Seconds to wait in this call (default 90)." },
    ],
    answer: `{"id", "status", "answer"?: {"saved": true, "name", "file", "gitignored"?}}. "waiting": call ask.wait with the id.`,
    async run(s, i) {
      if (!SECRET_NAME.test(i.name)) throw bad("the name must be an environment variable name (letters, digits and _, not starting with a digit)");
      const file = (i.file ?? ".env").replace(/\\/g, "/").replace(/^\.\//, "");
      if (!SECRET_FILE.test(file) || file.split("/").some((p: string) => p === "..")) throw bad("the file must be an env file in the workspace: .env or .env.<suffix>, optionally in a folder (no ..)");
      return postStructured(s, { question: i.why, extra: { kind: "secret", title: i.name, secret: { name: i.name, file } }, minutes: i.timeoutMinutes ?? 60, wait: i.wait, notice: `An agent needs a secret (${i.name}). Open the conversation to enter it.` });
    },
  }],
};
