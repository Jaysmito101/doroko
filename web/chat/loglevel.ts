export type LineLevel = "error" | "warn" | "";
/** Whether an output line reports an error or a warning. "0 errors", crate names like `thiserror` and paths like `error.ts` do not count. */
export function lineLevel(text: string): LineLevel {
  if (/^\s*(compiling|checking|downloaded|downloading|fetching|installing)\b/i.test(text)) return "";
  const t = text.replace(/\b(?:0|no)\s+(?:errors?|warnings?|failed|failures?)\b/gi, "");
  if (/(?<![\w./\\-])(?:\w*Error|errors?|ERR!|failed|failure|fatal|panicked|exception)(?![\w/\\-]|\.\w)/i.test(t)) return "error";
  return /(?<![\w./\\-])warn(?:ing)?s?(?![\w/\\-]|\.\w)/i.test(t) ? "warn" : "";
}
