/**
 * Prompt-budget trimming: keep the chat history inside the model's context
 * window before it is sent to the engine.
 *
 * Why this exists: the CPU engine runs with a fixed n_ctx (min(contextWindow,
 * 2048)). A long conversation makes the prompt larger than that window, and a
 * prompt that does not fit wastes prefill time on work llama.cpp must then
 * discard or fail on - the reply gets slower the longer the chat has been
 * going, which is exactly backwards. Trimming the oldest turns bounds prefill
 * to the window every time, so time-to-first-token stops degrading as history
 * grows.
 *
 * This is a budget estimate, not a tokenizer: it deliberately over-counts
 * (CJK characters are near one token each, other text ~4 characters per
 * token), so it trims a little earlier than strictly necessary rather than
 * letting an oversized prompt through.
 */

export interface TrimMessage {
  role: string;
  content: string;
}

/** Reserve for the chat template wrapper + a little slack. */
const TEMPLATE_RESERVE_TOKENS = 64;

/**
 * Rough, deliberately conservative token estimate: CJK ~1 token/char,
 * everything else ~4 chars/token.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    // CJK ideographs, kana, hangul, full-width forms
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk++;
    }
  }
  const other = text.length - cjk;
  return cjk + Math.ceil(other / 4);
}

/**
 * Drop the oldest turns (and, if a single message is still too big, truncate
 * it) until system prompt + history + reserved output fit the window.
 *
 * Guarantees:
 * - the system prompt is never dropped;
 * - the newest message (the question being asked) is never dropped;
 * - if even system + newest message do not fit, the newest message is
 *   truncated to what remains of the budget, head first (the current request
 *   is what the model must answer).
 *
 * Returns the trimmed list and how much was dropped, for logging.
 */
export function trimMessagesForContext(
  messages: TrimMessage[],
  options: { systemPrompt: string; contextWindow: number; maxTokens: number }
): { messages: TrimMessage[]; droppedTurns: number; truncated: boolean } {
  const { systemPrompt, contextWindow, maxTokens } = options;
  const budget =
    contextWindow - maxTokens - TEMPLATE_RESERVE_TOKENS;
  // Never operate on a window smaller than a minimal exchange.
  const effectiveBudget = Math.max(budget, 128);

  const systemCost = estimateTokens(systemPrompt);
  const kept = [...messages];

  const totalCost = (list: TrimMessage[]): number =>
    systemCost + list.reduce((sum, m) => sum + estimateTokens(m.content) + 4, 0);

  let droppedTurns = 0;
  // Drop oldest turns first; always keep at least the newest message.
  while (kept.length > 1 && totalCost(kept) > effectiveBudget) {
    kept.shift();
    droppedTurns++;
  }

  let truncated = false;
  // The newest message alone (with the system prompt) can still overflow:
  // a pasted log or document. Cut it head-first to fit the remainder.
  if (kept.length === 1 && totalCost(kept) > effectiveBudget) {
    const allowanceChars = Math.max(
      0,
      (effectiveBudget - systemCost - 4) * 4
    );
    const content = kept[0].content;
    if (content.length > allowanceChars) {
      kept[0] = { ...kept[0], content: content.slice(0, allowanceChars) };
      truncated = true;
    }
  }

  return { messages: kept, droppedTurns, truncated };
}
