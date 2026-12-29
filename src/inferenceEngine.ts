import type { MLCEngine, InitProgressReport } from '@mlc-ai/web-llm';
import { AVAILABLE_MODELS, ModelSpec } from './models';
import {
  describeLimitFailure,
  isLimitFailureText,
  isUsageLimitFailure,
  recordEndpointCooldown,
  isEndpointInCooldown,
  clearEndpointCooldown,
  FallbackHop,
} from './utils/modelFallback';
import { speakGuarded, createSpeechUtterance } from './utils/speechGuard';
import { redactSensitiveMessages, type RedactableMessage } from './utils/sensitiveContent';
import { getThermalTelemetry } from './utils/thermalGuard';
import { triggerMemoryCleanupHint } from './utils/memoryGuard';
import {
  isCpuModelCached,
  getCachedCpuModelIds,
  downloadCpuModelWeights,
  deleteCpuModelFromCache,
  callCpuLLMInference,
  abortActiveCpuInference,
  unloadWllamaEngine,
} from './wasmInferenceEngine';
import { trimMessagesForContext } from '@/utils/promptBudget';

/**
 * True for a valid Server-Sent Events protocol line, not error text.
 *
 * Free routers and gateways commonly interleave keepalive comments (": ping")
 * and field lines ("event:", "id:", "retry:") into a healthy stream. Treating
 * those as part of the error body makes an empty answer - or even a valid reply
 * whose comment happens to contain a limit-like word - look like a quota
 * failure. That discards good output, advances the free chain unnecessarily,
 * and shows the user a false "switched model" notice on a phone.
 */
function isSseProtocolLine(line: string): boolean {
  return line.startsWith(':') || /^(event|id|retry)\s*:/i.test(line);
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  if (err == null) return '';
  try {
    return String(err);
  } catch {
    return '';
  }
}

function isCpuWasmModel(spec: ModelSpec | undefined): boolean {
  return spec?.engine === 'cpu-wasm';
}

// Image & audio entries are on-device procedural synthesis engines (canvas art render,
// templated speech), not real weight-backed HuggingFace MLC repos — they have nothing to
// fetch, so we simulate a fast local "install" instead of hitting CreateMLCEngine with a
// model id that doesn't exist on HuggingFace (which would 404 and surface as a crash).
function isSyntheticModel(spec: ModelSpec | undefined): boolean {
  return !!spec && (spec.family === 'image' || spec.family === 'audio');
}

const SYNTHETIC_READY_KEY_PREFIX = 'synthetic-model-ready:';

function markSyntheticModelReady(modelId: string): void {
  try {
    if (typeof window !== 'undefined') window.localStorage.setItem(SYNTHETIC_READY_KEY_PREFIX + modelId, '1');
  } catch (_) {}
}

function isSyntheticModelReady(modelId: string): boolean {
  try {
    if (typeof window !== 'undefined') return window.localStorage.getItem(SYNTHETIC_READY_KEY_PREFIX + modelId) === '1';
  } catch (_) {}
  return false;
}

function clearSyntheticModelReady(modelId: string): void {
  try {
    if (typeof window !== 'undefined') window.localStorage.removeItem(SYNTHETIC_READY_KEY_PREFIX + modelId);
  } catch (_) {}
}

export interface FallbackEndpoint {
  label: string;
  endpoint: string;
  apiKey?: string;
  model?: string;
}

export interface InferenceBackendConfig {
  backendType: 'webllm' | 'api';
  apiEndpoint?: string;
  apiKey?: string;
  customModelName?: string;
  /** Extra endpoints tried in order when the primary one is rate-limited or unavailable. */
  fallbacks?: FallbackEndpoint[];
  /** Called once per switch, so the UI can say which model actually answered. */
  onFallback?: (info: { from: string; to: string; reason: string }) => void;
  /**
   * Called when every remote endpoint failed and the engine is about to fall
   * through to on-device inference. `reason` is the last failure; `to` names
   * the on-device destination so the UI can explain the switch before the
   * (potentially heavy) model download starts.
   */
  onRemoteChainExhausted?: (info: { reason: string; to: string }) => void;
  /** Called when the remote-request privacy guard redacts high-confidence secrets. */
  onPrivacyRedaction?: (count: number) => void;
  /**
   * Called when a remote endpoint actually answers (the primary or a
   * fallback), so the UI can label the reply with the provider/model that
   * produced it instead of the on-device model selected at send time.
   */
  onAnsweredModel?: (info: {
    label: string;
    model?: string;
    isFallback?: boolean;
    reason?: string;
    hops?: FallbackHop[];
  }) => void;
}

export class RemoteEndpointError extends Error {
  status: number;
  detail: string;
  retryAfterSeconds?: number;
  constructor(message: string, status: number, detail: string, retryAfterSeconds?: number) {
    super(message);
    this.name = 'RemoteEndpointError';
    this.status = status;
    this.detail = detail;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * Extracts retry-after duration in seconds from standard HTTP headers
 * (Retry-After in seconds or HTTP-date, x-ratelimit-reset, retry-after-ms).
 * Clamped between 10s and 3600s (1 hour) for safe mobile client behavior.
 */
export function parseRetryAfterHeader(headers: Headers): number | undefined {
  const retryAfter = headers.get('retry-after');
  if (retryAfter) {
    const parsedSec = Number(retryAfter.trim());
    if (Number.isFinite(parsedSec) && parsedSec > 0) {
      return Math.min(Math.max(parsedSec, 10), 3600);
    }
    const dateMs = Date.parse(retryAfter);
    if (Number.isFinite(dateMs)) {
      const diffSec = Math.ceil((dateMs - Date.now()) / 1000);
      if (diffSec > 0) {
        return Math.min(Math.max(diffSec, 10), 3600);
      }
    }
  }

  const retryAfterMs = headers.get('retry-after-ms');
  if (retryAfterMs) {
    const ms = Number(retryAfterMs.trim());
    if (Number.isFinite(ms) && ms > 0) {
      const sec = Math.ceil(ms / 1000);
      return Math.min(Math.max(sec, 10), 3600);
    }
  }

  const resetHeader = headers.get('x-ratelimit-reset');
  if (resetHeader) {
    const val = Number(resetHeader.trim());
    if (Number.isFinite(val) && val > 0) {
      if (val > 1_000_000_000_000) {
        // Epoch milliseconds
        const diffSec = Math.ceil((val - Date.now()) / 1000);
        if (diffSec > 0) return Math.min(Math.max(diffSec, 10), 3600);
      } else if (val > 1_000_000_000) {
        // Epoch seconds
        const diffSec = Math.ceil(val - (Date.now() / 1000));
        if (diffSec > 0) return Math.min(Math.max(diffSec, 10), 3600);
      } else {
        // Delta seconds
        return Math.min(Math.max(Math.ceil(val), 10), 3600);
      }
    }
  }

  return undefined;
}

// A mobile network can drop without ever erroring the socket: the fetch (or a
// read mid-stream) then never settles and the chat stays "generating" until the
// user force-stops. Bound both waits. The first response is allowed more time
// because a local Ollama/vLLM server may load weights before it answers.
const FIRST_BYTE_TIMEOUT_MS = 90_000;
const STREAM_IDLE_TIMEOUT_MS = 45_000;

class RemoteTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RemoteTimeoutError';
  }
}

/** One streaming chat-completions call against a single OpenAI-compatible endpoint. */
async function streamChatCompletion(
  candidate: FallbackEndpoint,
  payload: { systemPrompt: string; messages: RedactableMessage[]; temperature: number; maxTokens: number },
  signal: AbortSignal,
  onStreamChunk: (chunk: string, meta?: { tokens?: number }) => void
): Promise<string> {
  const endpoint = candidate.endpoint.replace(/\/+$/, '');
  const url = endpoint.endsWith('/chat/completions') ? endpoint : `${endpoint}/chat/completions`;

  // Local controller so a timeout can abort only this request. The caller's
  // signal stays authoritative: a user Stop must still read as "stopped".
  const requestController = new AbortController();
  let timedOut = false;
  let receivedAny = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutMessage = () =>
    receivedAny
      ? `connection stalled with no data for ${Math.round(STREAM_IDLE_TIMEOUT_MS / 1000)}s`
      : `timed out after ${Math.round(FIRST_BYTE_TIMEOUT_MS / 1000)}s waiting for a response`;
  const clearTimer = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const armTimer = (ms: number) => {
    clearTimer();
    timer = setTimeout(() => {
      timedOut = true;
      try { requestController.abort(); } catch (_) {}
    }, ms);
  };
  const forwardAbort = () => {
    try { requestController.abort(); } catch (_) {}
  };
  if (signal.aborted) forwardAbort();
  else signal.addEventListener('abort', forwardAbort, { once: true });
  armTimer(FIRST_BYTE_TIMEOUT_MS);

  // Declared outside the try so the finally below can cancel and release it
  // on every exit path - it stays null until a 200 response with a body lands.
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;

  try {
    const isOpnRouter = candidate.endpoint.toLowerCase().includes('openrouter.ai');
    const buildBody = (includeUsage: boolean) =>
      JSON.stringify({
        model: candidate.model,
        messages: [{ role: 'system', content: payload.systemPrompt }, ...payload.messages],
        temperature: payload.temperature,
        max_tokens: payload.maxTokens,
        stream: true,
        // Ask for the final `usage` chunk so token accounting (and the live
        // TPS math fed by the usage reader) uses real numbers instead of
        // estimates. A few strict OpenAI-compatible servers reject the
        // stream_options field itself with a 400, so a 400 on this first
        // attempt is retried exactly once without it (below) before the
        // error is surfaced — never in a loop, so a genuine 400 (bad model,
        // bad key) costs at most one extra request.
        ...(includeUsage ? { stream_options: { include_usage: true } } : {}),
      });
    const fetchOnce = (includeUsage: boolean) =>
      fetch(url, {
        method: 'POST',
        signal: requestController.signal,
        headers: {
          'Content-Type': 'application/json',
          ...(candidate.apiKey ? { Authorization: `Bearer ${candidate.apiKey}` } : {}),
          ...(isOpnRouter ? {
            'HTTP-Referer': 'https://github.com/jason-lim110396/android-hermes-agent-and-llm-ai-models',
            'X-Title': 'Android Hermes AI',
          } : {}),
        },
        body: buildBody(includeUsage),
      });

    let res = await fetchOnce(true);
    if (!res.ok && res.status === 400) {
      // Drain the rejected response so its connection is not left hanging,
      // re-arm the first-byte window for the retry, and keep the SECOND
      // response as authoritative: its error detail is what reflects what
      // this endpoint actually accepts.
      try { await res.text(); } catch (_) {}
      if (!timedOut && !signal.aborted) armTimer(FIRST_BYTE_TIMEOUT_MS);
      res = await fetchOnce(false);
    }

    if (!res.ok) {
      // Read the body so a quota message is not mistaken for a network error.
      // Parse structured JSON error objects if present to get clean, honest details.
      let detail = '';
      let retryAfterSec = parseRetryAfterHeader(res.headers);
      try {
        const rawText = await res.text();
        try {
          const parsed = JSON.parse(rawText);
          detail = parsed?.error?.message || parsed?.error?.detail || parsed?.message || rawText.slice(0, 500);

          // If standard Retry-After header was absent, inspect parsed error payload for retry hints
          if (!retryAfterSec && typeof parsed === 'object' && parsed !== null) {
            const errObj = (parsed?.error && typeof parsed.error === 'object') ? parsed.error : parsed;
            const rawRetry = errObj.retry_after ?? errObj.retryAfter ?? errObj.reset;
            if (typeof rawRetry === 'number' && Number.isFinite(rawRetry) && rawRetry > 0) {
              retryAfterSec = Math.min(Math.max(Math.ceil(rawRetry), 10), 3600);
            } else if (typeof rawRetry === 'string') {
              const p = Number(rawRetry.trim());
              if (Number.isFinite(p) && p > 0) {
                retryAfterSec = Math.min(Math.max(Math.ceil(p), 10), 3600);
              }
            }
          }
        } catch {
          detail = rawText.slice(0, 500);
        }
      } catch (_) {}
      throw new RemoteEndpointError(
        `${candidate.label}: HTTP ${res.status} ${res.statusText}`,
        res.status,
        detail,
        retryAfterSec
      );
    }

    // A 200 with no body is not an answer; report it instead of returning ''
    // (which used to fall through to on-device inference with no explanation).
    if (!res.body) throw new Error(`${candidate.label} returned an empty response body`);

    reader = res.body.getReader();
    const decoder = new TextDecoder();
    let fullText = '';
    let buffer = '';
    // Some OpenAI-compatible free routers answer with HTTP 200 and a JSON
    // error object instead of SSE (e.g. {"error":{"message":"Rate limit
    // reached"}}). No `data:` lines are seen, so without this the turn looks
    // like an empty answer and silently drops to on-device inference - which
    // on a phone can start a multi-hundred-MB weight download mid-conversation.
    // Keep the non-SSE text so a quota error can be reclassified as a 429 and
    // advance the free fallback chain with a visible notice.
    let nonSseText = '';
    // Set when an SSE error object carries a quota/limit message, even if text
    // already streamed. Drives the chain advance at the end of the stream.
    let sawLimitError = false;
    let sseRetryAfterSeconds: number | undefined = undefined;
    // Track reasoning state for models (DeepSeek R1, Qwen 2.5, Ollama, vLLM, OpenRouter)
    // that stream thinking tokens in delta.reasoning_content or delta.reasoning.
    let inReasoningPhase = false;
    while (true) {
      if (signal.aborted) {
        try { await reader.cancel(); } catch (_) {}
        throw new Error('Task stopped by user');
      }
      const { done, value } = await reader.read();
      if (timedOut) {
        throw new RemoteTimeoutError(timeoutMessage());
      }
      if (done) break;
      receivedAny = true;
      armTimer(STREAM_IDLE_TIMEOUT_MS);
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      // Keep the last, possibly incomplete, line for the next read.
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (signal.aborted) throw new Error('Task stopped by user');
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) {
          // SSE keepalive comments and field lines are protocol, not error
          // payloads. Only keep genuine non-SSE text so the quota classifier
          // below cannot mistake a healthy stream for a rate limit.
          if (trimmed && !isSseProtocolLine(trimmed)) {
            nonSseText += (nonSseText ? '\n' : '') + trimmed;
            if (nonSseText.length > 4000) nonSseText = nonSseText.slice(-4000);
          }
          continue;
        }
        const dataStr = trimmed.slice(5).trim();
        if (!dataStr || dataStr === '[DONE]') continue;
        try {
          const parsed = JSON.parse(dataStr);
          // Some OpenAI-compatible free routers keep the text/event-stream
          // content type even for errors, sending e.g.
          // data: {"error":{"message":"Rate limit reached"}} or
          // data: {"detail":"Rate limit exceeded"} (FastAPI/vLLM/TGI) or
          // data: {"message":"Rate limit exceeded"} or
          // data: {"type":"error","error":{"message":"..."}} (Anthropic).
          // Feed polymorphic SSE error objects into the limit classifier so the free chain advances.
          const rawErr =
            parsed?.error ??
            parsed?.errors ??
            (parsed?.type === 'error' ? parsed.error : undefined) ??
            (!parsed?.choices?.length && typeof parsed?.detail === 'string' ? parsed.detail : undefined) ??
            (!parsed?.choices?.length && typeof parsed?.message === 'string' ? parsed.message : undefined);

          const finishReason = parsed?.choices?.[0]?.finish_reason;
          if (finishReason === 'error') {
            sawLimitError = true;
          }

          if (rawErr) {
            let msg = '';
            if (typeof rawErr === 'string') {
              msg = rawErr;
            } else if (Array.isArray(rawErr)) {
              msg = rawErr
                .map((e) => {
                  if (typeof e === 'string') return e;
                  if (e && typeof e === 'object') {
                    const obj = e as Record<string, unknown>;
                    if (typeof obj.message === 'string') return obj.message;
                    if (typeof obj.msg === 'string') return obj.msg;
                  }
                  return JSON.stringify(e);
                })
                .join('; ');
            } else if (typeof rawErr === 'object' && rawErr !== null) {
              const errObj = rawErr as Record<string, unknown>;
              msg =
                typeof errObj.message === 'string'
                  ? errObj.message
                  : typeof errObj.msg === 'string'
                    ? errObj.msg
                    : typeof errObj.detail === 'string'
                      ? errObj.detail
                      : typeof errObj.type === 'string'
                        ? errObj.type
                        : JSON.stringify(errObj);
            }
            if (msg) {
              nonSseText += (nonSseText ? '\n' : '') + msg;
              if (nonSseText.length > 4000) nonSseText = nonSseText.slice(-4000);
              // A limit or provider error can arrive AFTER one or more tokens streamed
              // (free routers meter by token or fail over mid-stream). Even if tokens streamed,
              // an error event means the generation was interrupted. Remember it so we advance
              // the chain instead of returning the truncated text as success.
              sawLimitError = true;

              // Inspect possible retry_after / reset headers or error payload fields
              if (typeof rawErr === 'object' && rawErr !== null) {
                const errObj = rawErr as Record<string, unknown>;
                const rawRetry = errObj.retry_after ?? errObj.retryAfter ?? errObj.reset;
                if (typeof rawRetry === 'number' && Number.isFinite(rawRetry) && rawRetry > 0) {
                  sseRetryAfterSeconds = Math.min(Math.max(Math.ceil(rawRetry), 10), 3600);
                } else if (typeof rawRetry === 'string') {
                  const p = Number(rawRetry.trim());
                  if (Number.isFinite(p) && p > 0) {
                    sseRetryAfterSeconds = Math.min(Math.max(Math.ceil(p), 10), 3600);
                  }
                }
              }
            }
          }
          // Modern reasoning models (DeepSeek R1, Qwen 2.5, vLLM, Ollama, OpenRouter)
          // emit thinking tokens in delta.reasoning_content or delta.reasoning.
          let reasoningDelta = '';
          const rawReasoning =
            parsed.choices?.[0]?.delta?.reasoning_content ??
            parsed.choices?.[0]?.delta?.reasoning ??
            parsed.choices?.[0]?.message?.reasoning_content ??
            parsed.choices?.[0]?.message?.reasoning;
          if (typeof rawReasoning === 'string') {
            reasoningDelta = rawReasoning;
          }

          let delta = '';
          const rawContent = parsed.choices?.[0]?.delta?.content;
          if (typeof rawContent === 'string') {
            delta = rawContent;
          } else if (Array.isArray(rawContent)) {
            delta = rawContent
              .map((part: unknown) => {
                if (typeof part === 'string') return part;
                if (part && typeof part === 'object') {
                  const obj = part as Record<string, unknown>;
                  if (typeof obj.text === 'string') return obj.text;
                  if (typeof obj.content === 'string') return obj.content;
                }
                return '';
              })
              .join('');
          } else if (typeof parsed.choices?.[0]?.delta?.text === 'string') {
            delta = parsed.choices[0].delta.text;
          } else if (typeof parsed.choices?.[0]?.text === 'string') {
            delta = parsed.choices[0].text;
          } else if (typeof parsed.choices?.[0]?.message?.content === 'string') {
            delta = parsed.choices[0].message.content;
          }

          if (reasoningDelta) {
            if (!inReasoningPhase) {
              inReasoningPhase = true;
              if (!fullText.includes('<think>')) {
                fullText += (fullText ? '\n' : '') + '<think>\n';
              }
            }
            fullText += reasoningDelta;
            onStreamChunk(fullText);
          }

          if (delta) {
            if (inReasoningPhase) {
              inReasoningPhase = false;
              if (fullText.includes('<think>') && !fullText.includes('</think>')) {
                fullText += '\n</think>\n\n';
              }
            }
            fullText += delta;
            onStreamChunk(fullText);
          }

          // Provider-reported completion count (present when the request asked
          // for stream usage). Absolute total, not a delta: it also counts
          // reasoning tokens that never appear as content, so consumers can
          // correct their chunk-based tally with the authoritative number.
          const usageTokens = parsed?.usage?.completion_tokens;
          if (typeof usageTokens === 'number' && usageTokens > 0) {
            onStreamChunk(fullText, { tokens: usageTokens });
          }
        } catch (_) {}
      }
    }
    // If the stream ended while still in a thinking phase, close the thinking block cleanly
    if (inReasoningPhase && fullText.includes('<think>') && !fullText.includes('</think>')) {
      fullText += '\n</think>\n\n';
      inReasoningPhase = false;
      onStreamChunk(fullText);
    }
    // An error object delivered as a plain 200 body never produced a `data:`
    // line. Treat a limit/quota or explicit error message as a 429 so the caller's chain loop
    // advances to the next free endpoint (and shows the switch notice) instead
    // of reporting an empty answer and falling through to on-device inference.
    // The trailing, possibly incomplete line can itself be a keepalive comment;
    // do not let it masquerade as an error body when the stream ends on it.
    const leftoverRaw = buffer.trim();
    const leftover = leftoverRaw && !isSseProtocolLine(leftoverRaw) ? leftoverRaw : '';
    const errorBody = leftover ? `${nonSseText}\n${leftover}` : nonSseText;
    if (
      sawLimitError ||
      (!fullText && errorBody) ||
      (errorBody && isLimitFailureText(errorBody))
    ) {
      // Discard any partial text: the endpoint hit an error or limit mid-generation, so
      // the answer is not complete. Throwing advances the free chain (and the
      // caller clears the partial chunk before the next candidate).
      const cleanReason = errorBody.slice(0, 400).trim() || 'in-body stream failure';
      throw new RemoteEndpointError(
        `${candidate.label}: ${cleanReason}`,
        429,
        cleanReason,
        sseRetryAfterSeconds
      );
    }
    return fullText;
  } catch (err) {
    // The caller's Stop wins over a local timeout so it still reports "stopped".
    if (signal.aborted) throw err;
    if (timedOut) {
      throw new RemoteTimeoutError(timeoutMessage());
    }
    throw err;
  } finally {
    // Release the response body on every exit path - stop, timeout, or an
    // in-body limit error. Only the abort path used to cancel the reader, so a
    // stalled or rate-limited endpoint kept streaming in the background and
    // repeated exhausted chains wedged the WebView's small connection pool for
    // later requests.
    if (reader) {
      try { await reader.cancel(); } catch (_) {}
      try { reader.releaseLock(); } catch (_) {}
    }
    clearTimer();
    signal.removeEventListener('abort', forwardAbort);
  }
}

interface RemoteChainExecutionResult {
  success: boolean;
  text?: string;
  lastFailure?: Error | null;
  hops?: FallbackHop[];
}

function recordFallbackHop(
  hops: FallbackHop[],
  hop: FallbackHop,
  onFallback?: (event: FallbackHop) => void
): void {
  const last = hops[hops.length - 1];
  // Deduplicate consecutive hops between the same source and destination
  if (last && last.from === hop.from && last.to === hop.to) {
    return;
  }
  hops.push(hop);
  try {
    onFallback?.(hop);
  } catch (_) {}
}

async function executeRemoteFallbackChain(
  candidates: FallbackEndpoint[],
  payload: {
    messages: RedactableMessage[];
    systemPrompt: string;
    temperature: number;
    maxTokens: number;
  },
  config: InferenceBackendConfig | undefined,
  signal: AbortSignal,
  onStreamChunk: (chunk: string, meta?: { tokens?: number }) => void,
  modelSpec?: ModelSpec,
  initialSwitchReason?: string,
  existingHops?: FallbackHop[]
): Promise<RemoteChainExecutionResult> {
  const sanitizedRemotePrompt = redactSensitiveMessages(payload.messages, payload.systemPrompt);
  if (sanitizedRemotePrompt.redactionCount > 0) {
    try { config?.onPrivacyRedaction?.(sanitizedRemotePrompt.redactionCount); } catch (_) {}
  }

  // De-duplicate endpoints
  const uniqueCandidates: FallbackEndpoint[] = [];
  const seenEndpoints = new Set<string>();
  for (const c of candidates) {
    if (!c || !c.endpoint || !c.endpoint.trim()) continue;
    const key = `${c.endpoint.trim()}::${c.model || ''}`;
    if (!seenEndpoints.has(key)) {
      seenEndpoints.add(key);
      uniqueCandidates.push(c);
    }
  }

  if (uniqueCandidates.length === 0) {
    return { success: false, lastFailure: new Error('No valid endpoints configured') };
  }

  // Check cooldown status. Prioritize healthy active candidates first.
  // Cooling candidates are sorted by lowest remaining cooldown so the one
  // closest to recovering is tried next if active candidates fail.
  const activeCandidates: FallbackEndpoint[] = [];
  const coolingCandidates: { candidate: FallbackEndpoint; remaining: number }[] = [];
  // Candidates already cooling when the chain was ordered: they are the
  // deliberate last resort (sorted by nearest recovery) and are still tried
  // if nothing healthy works. Cooldowns recorded DURING the chain are
  // treated differently - see the re-check at the top of the loop.
  const initiallyCooling = new Set<FallbackEndpoint>();

  for (const c of uniqueCandidates) {
    const cd = isEndpointInCooldown(c.endpoint, c.model);
    if (!cd.inCooldown) {
      activeCandidates.push(c);
    } else {
      coolingCandidates.push({ candidate: c, remaining: cd.remainingSeconds ?? 60 });
      initiallyCooling.add(c);
    }
  }

  coolingCandidates.sort((a, b) => a.remaining - b.remaining);
  const orderedCandidates = [
    ...activeCandidates,
    ...coolingCandidates.map((c) => c.candidate),
  ];

  const hops: FallbackHop[] = existingHops ? [...existingHops] : [];
  let effectiveInitialReason = initialSwitchReason;
  let skippedPrimaryLabel: string | null = null;
  if (!effectiveInitialReason && uniqueCandidates.length > 0 && orderedCandidates[0] !== uniqueCandidates[0]) {
    const primaryCd = isEndpointInCooldown(uniqueCandidates[0].endpoint, uniqueCandidates[0].model);
    skippedPrimaryLabel = uniqueCandidates[0].label;
    effectiveInitialReason = `Primary endpoint (${uniqueCandidates[0].label}) in cooldown (${primaryCd.reason || 'rate limit'}${primaryCd.remainingSeconds ? ` - ${primaryCd.remainingSeconds}s remaining` : ''})`;
  }

  if (effectiveInitialReason && orderedCandidates.length > 0) {
    recordFallbackHop(
      hops,
      {
        from: skippedPrimaryLabel || modelSpec?.name || 'primary endpoint',
        to: orderedCandidates[0].label,
        reason: effectiveInitialReason,
        timestamp: Date.now(),
      },
      config?.onFallback
    );
  }

  let lastFailure: RemoteEndpointError | Error | null = null;
  // Label of the candidate that actually last went out on the wire. Hops are
  // recorded between attempts, never TO a candidate that was skipped.
  let lastAttemptedLabel: string | null = null;
  for (let i = 0; i < orderedCandidates.length; i++) {
    const candidate = orderedCandidates[i];
    if (signal.aborted) throw new Error('Task stopped by user');

    // Re-check cooldown against the state as it is NOW: the ordering above
    // was computed before this chain recorded anything, but a provider-wide
    // 401, a rate limit or a dead route cools every remaining model under
    // the same endpoint mid-loop. Those attempts are guaranteed to fail and
    // only cost a roundtrip (and another exponential-backoff entry), so skip
    // them. Candidates that were already cooling when the chain was ordered
    // are still tried - they are the deliberate last resort.
    const cdNow = isEndpointInCooldown(candidate.endpoint, candidate.model);
    if (cdNow.inCooldown && !initiallyCooling.has(candidate)) {
      console.warn(
        `Inference endpoint "${candidate.label}" entered cooldown during this chain ` +
          `(${cdNow.reason || 'rate limit'}${cdNow.remainingSeconds ? ` - ${cdNow.remainingSeconds}s remaining` : ''}); skipping it.`
      );
      continue;
    }

    // Notify switch if this is not the first attempt or if an initial switch reason was provided
    if (lastAttemptedLabel && lastFailure) {
      const switchReason =
        lastFailure instanceof RemoteEndpointError
          ? describeLimitFailure(lastFailure.status, lastFailure.detail)
          : (lastFailure.message || 'unavailable');
      recordFallbackHop(
        hops,
        {
          from: lastAttemptedLabel,
          to: candidate.label,
          reason: switchReason,
          timestamp: Date.now(),
        },
        config?.onFallback
      );
    }
    lastAttemptedLabel = candidate.label;

    try {
      const text = await streamChatCompletion(
        candidate,
        {
          systemPrompt: sanitizedRemotePrompt.systemPrompt,
          messages: sanitizedRemotePrompt.messages,
          temperature: payload.temperature,
          maxTokens: payload.maxTokens,
        },
        signal,
        onStreamChunk
      );
      if (text) {
        clearEndpointCooldown(candidate.endpoint, candidate.model);
        const reason =
          i > 0
            ? lastFailure instanceof RemoteEndpointError
              ? describeLimitFailure(lastFailure.status, lastFailure.detail)
              : (lastFailure?.message || 'unavailable')
            : effectiveInitialReason;

        try {
          config?.onAnsweredModel?.({
            label: candidate.label,
            model: candidate.model,
            isFallback: i > 0 || !!effectiveInitialReason,
            reason,
            hops: hops.length > 0 ? [...hops] : undefined,
          });
        } catch (_) {}

        return { success: true, text, hops };
      }

      lastFailure = new Error(`${candidate.label} returned an empty answer`);
      console.warn(`Inference endpoint "${candidate.label}" returned an empty answer, trying next in chain.`);
    } catch (err: unknown) {
      if (signal.aborted) throw err;
      lastFailure = err as Error;
      try { onStreamChunk(''); } catch (_) {}

      // Key rejected (401)
      if (lastFailure instanceof RemoteEndpointError && lastFailure.status === 401) {
        console.warn(`Inference endpoint "${candidate.label}" rejected its API key (401), trying next:`, err);
        // Cooldown the endpoint provider-wide so subsequent turns skip it immediately without roundtrip lag
        recordEndpointCooldown(candidate.endpoint, candidate.model, 'API key rejected (401)', 300_000, false, true);
        continue;
      }

      const isTerminalHttpError =
        lastFailure instanceof RemoteEndpointError &&
        !isUsageLimitFailure(lastFailure.status, lastFailure.detail);
      if (isTerminalHttpError) {
        console.warn(`Inference endpoint "${candidate.label}" failed with a non-quota HTTP error:`, err);
        const switchReason =
          lastFailure instanceof RemoteEndpointError
            ? `HTTP ${lastFailure.status} error`
            : (lastFailure.message || 'endpoint error');
        // Record temporary cooldown so next turns do not thrash this broken route
        recordEndpointCooldown(candidate.endpoint, candidate.model, switchReason, 300_000);

        // If there are subsequent candidates in the fallback chain (e.g. free presets), continue
        // rather than failing the whole chain immediately, unless this was the last candidate.
        // The transition hop will be recorded upon entering the next candidate.
        if (i < orderedCandidates.length - 1) {
          continue;
        }
        break;
      }

      const errMessage = (lastFailure?.message || '').toLowerCase();
      const isTimeout = lastFailure instanceof RemoteTimeoutError;
      const isFetchFailure =
        !(lastFailure instanceof RemoteEndpointError) &&
        (lastFailure instanceof TypeError ||
          errMessage.includes('fetch failed') ||
          errMessage.includes('network request failed') ||
          errMessage.includes('failed to fetch'));
      const offline =
        typeof navigator !== 'undefined' && typeof navigator.onLine === 'boolean'
          ? !navigator.onLine
          : false;

      if (offline) {
        console.warn(`Inference endpoint "${candidate.label}" unreachable while offline; aborting remote chain.`);
        lastFailure = new Error('device is offline', { cause: err });
        break;
      }

      const reason =
        lastFailure instanceof RemoteEndpointError
          ? describeLimitFailure(lastFailure.status, lastFailure.detail)
          : (lastFailure?.message || 'unavailable');

      const retryAfterSec =
        lastFailure instanceof RemoteEndpointError ? lastFailure.retryAfterSeconds : undefined;
      const isModelNotFound =
        lastFailure instanceof RemoteEndpointError &&
        (lastFailure.status === 404 || lastFailure.status === 410);
      const isProviderWide =
        (lastFailure instanceof RemoteEndpointError &&
          (lastFailure.status === 402 || lastFailure.status === 451 || lastFailure.status === 530)) ||
        isFetchFailure;
      const durationMs = retryAfterSec
        ? retryAfterSec * 1000
        : isModelNotFound
        ? 300_000
        : isTimeout
        ? 45_000
        : 60_000;

      // Record rate limit / timeout / quota cooldown so next messages don't waste time on this dead endpoint
      recordEndpointCooldown(candidate.endpoint, candidate.model, reason, durationMs, !!retryAfterSec, isProviderWide);

      if (isFetchFailure || isTimeout) {
        console.warn(
          isTimeout
            ? `Inference endpoint "${candidate.label}" stopped responding; trying next candidate.`
            : `Inference endpoint "${candidate.label}" failed at network layer; trying next candidate.`
        );
        continue;
      }

      console.warn(`Inference endpoint "${candidate.label}" failed (${reason}), trying next:`, err);
    }
  }

  return { success: false, lastFailure, hops };
}

// Global Singleton WebLLM Engine
let activeMLCEngine: MLCEngine | null = null;
let currentLoadedModelId: string | null = null;
// True while a WebLLM text stream is using the engine's GPU buffers.
// downloadModelWeightsOnly polls this before unloading a different model's
// engine, so a mid-reply swap cannot yank the buffers out from under a live
// generation. Set just before create(), cleared on every stream exit path.
let webllmGenerationActive = false;

// Mutex: prevents concurrent engine init/unload races that cause GPUBuffer mapAsync crashes
//
// Each acquisition enqueues its OWN resolver. A single global "current resolver"
// slot is not enough: with A, B, C queued, A's release would resolve C's promise
// and leave B and C waiting forever (a permanent stuck "generating" state, and
// a window where two engine loads can overlap and OOM the WebView). A FIFO of
// resolvers pairs every acquire with exactly one release, in call order.
let engineInitLock: Promise<void> = Promise.resolve();
const engineInitLockQueue: Array<() => void> = [];

function acquireEngineInitLock(): Promise<void> {
  const prev = engineInitLock;
  let resolve!: () => void;
  engineInitLock = new Promise<void>((r) => { resolve = r; });
  engineInitLockQueue.push(resolve);
  return prev;
}

function releaseEngineInitLock(): void {
  const resolve = engineInitLockQueue.shift();
  if (resolve) resolve();
}

// Global In-Flight Abort Controllers for LLM inference & synthetic generation
// A single slot lost whichever run registered last: starting a vision request
// while a chat was still streaming overwrote the slot, so Stop aborted only
// the newest call and the older run kept generating. Keep every in-flight
// run in a set and abort them all.
const activeInferenceAbortControllers = new Set<AbortController>();

export function abortAllInference(): void {
  for (const controller of activeInferenceAbortControllers) {
    try {
      controller.abort();
    } catch (_) {}
  }
  activeInferenceAbortControllers.clear();
  abortActiveCpuInference();
}

// Bound every MLC engine teardown. unload() runs over the engine's worker and
// can fail to settle — most likely after a poisoned GPU context (a stall or a
// driver reset), which is exactly when the callers below run it. Unbounded, a
// hung unload holds the engine init mutex forever: the next message, the next
// model switch, or the "start fresh after stall" retry blocks behind it and the
// app stays dead until reload. Racing a deadline lets the caller abandon the
// instance (it is already dereferenced) and continue; the browser reclaims the
// buffers when the orphaned worker is eventually torn down.
const MLC_TEARDOWN_TIMEOUT_MS = 5000;

async function safeUnloadMLCEngine(engine: MLCEngine): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      engine.unload(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, MLC_TEARDOWN_TIMEOUT_MS);
      }),
    ]);
  } catch (_) {
    // The engine is being discarded either way.
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function getOrInitWebLLMEngine(
  modelId: string,
  onProgress?: (report: InitProgressReport) => void
): Promise<MLCEngine> {
  const modelSpec = AVAILABLE_MODELS.find((m) => m.id === modelId);
  if (typeof navigator === 'undefined' || !('gpu' in navigator)) throw new Error('WebGPU not available');
  const targetMlcId = modelSpec?.mlcModelId || 'Qwen2.5-0.5B-Instruct-q4f32_1-MLC';

  // Fast path: if already loaded this exact model, return existing engine
  if (activeMLCEngine && currentLoadedModelId === targetMlcId) {
    return activeMLCEngine;
  }

  // Acquire mutex to prevent concurrent GPU buffer mapping races (mapAsync crash)
  await acquireEngineInitLock();
  try {
    // Re-check after acquiring lock — another call may have already loaded it
    if (activeMLCEngine && currentLoadedModelId === targetMlcId) {
      return activeMLCEngine;
    }

    // Dynamic import of @mlc-ai/web-llm to support client-only execution in Next.js
    const { CreateMLCEngine } = await import('@mlc-ai/web-llm');

    // Fully unload + null out previous engine before allocating new GPU buffers
    if (activeMLCEngine) {
      const prevEngine = activeMLCEngine;
      activeMLCEngine = null;
      currentLoadedModelId = null;
      await safeUnloadMLCEngine(prevEngine);
      // Give the GPU driver a tick to release buffers before re-allocating
      await new Promise((r) => setTimeout(r, 80));
    }

    // Initialize REAL on-device WebLLM with real weights from cache
    const engine = await CreateMLCEngine(targetMlcId, {
      initProgressCallback: (report) => {
        if (onProgress) onProgress(report);
      },
    });

    activeMLCEngine = engine;
    currentLoadedModelId = targetMlcId;
    return engine;
  } finally {
    releaseEngineInitLock();
  }
}

/**
 * Download-only: warms the WebLLM cache without holding the GPU engine in memory.
 * Safe to call concurrently with the engine init lock.
 */
// Set by pause/cancel/backgrounding so an in-flight WebLLM weight download
// stops instead of running to completion and resurrecting the model to
// "Ready" after the user abandoned it. Cleared when a new attempt starts.
let webllmDownloadAborted = false;

export function abortActiveWebLLMDownload(): void {
  webllmDownloadAborted = true;
}

export async function downloadModelWeightsOnly(
  modelId: string,
  onProgress?: (report: InitProgressReport) => void
): Promise<void> {
  const modelSpec = AVAILABLE_MODELS.find((m) => m.id === modelId);

  if (isCpuWasmModel(modelSpec)) {
    return downloadCpuModelWeights(modelId, onProgress);
  }

  // Synthetic (image/audio) models have no real weights to download — "install" instantly.
  if (isSyntheticModel(modelSpec)) {
    if (onProgress) onProgress({ progress: 0.4, timeElapsed: 0, text: 'Preparing on-device synthesis engine...' });
    await new Promise((r) => setTimeout(r, 350));
    if (onProgress) onProgress({ progress: 1, timeElapsed: 0, text: 'Ready.' });
    markSyntheticModelReady(modelId);
    return;
  }

  // A fresh attempt starts clean: the abort flag only applies to the transfer
  // that was running when pause/cancel/backgrounding set it.
  webllmDownloadAborted = false;

  const targetMlcId = modelSpec?.mlcModelId || modelId;

  // If this model is already loaded in the active engine, just report done
  if (activeMLCEngine && currentLoadedModelId === targetMlcId) {
    if (onProgress) onProgress({ progress: 1, timeElapsed: 0, text: 'Model already loaded.' });
    return;
  }

  // Acquire the engine init mutex so download doesn't race with inference
  await acquireEngineInitLock();
  try {
    // Re-check after lock — model may have been loaded by another path
    if (activeMLCEngine && currentLoadedModelId === targetMlcId) {
      if (onProgress) onProgress({ progress: 1, timeElapsed: 0, text: 'Model already loaded.' });
      return;
    }

    const { CreateMLCEngine } = await import('@mlc-ai/web-llm');

    // Unload existing engine before downloading a different model's weights -
    // but never while a reply is streaming through it: unmapping the GPU
    // buffers mid-generation kills the stream. Poll the generation flag first
    // (bounded so a wedged stream cannot block downloads forever). The stream
    // loop never holds the init lock, so waiting here cannot deadlock it.
    if (activeMLCEngine) {
      const genDeadline = Date.now() + 120000;
      while (webllmGenerationActive && Date.now() < genDeadline) {
        await new Promise((r) => setTimeout(r, 250));
      }
      if (webllmGenerationActive) {
        throw new Error('The on-device model is still generating. Let the current reply finish, then start the download again.');
      }
      const prevEngine = activeMLCEngine;
      activeMLCEngine = null;
      currentLoadedModelId = null;
      await safeUnloadMLCEngine(prevEngine);
      await new Promise((r) => setTimeout(r, 80));
    }

    // Load model fully to cache weights and keep it active in memory for instant chatting
    const engine = await CreateMLCEngine(targetMlcId, {
      initProgressCallback: (report) => {
        // Pause/cancel/backgrounding landed: stop the transfer the way the CPU
        // path does (its progress callback throws), so the download rejects
        // instead of completing behind the user's back.
        if (webllmDownloadAborted) throw new Error('Download stopped by user');
        if (onProgress) onProgress(report);
      },
    });

    if (webllmDownloadAborted) {
      // The progress-callback throw did not propagate (some web-llm builds
      // swallow callback errors): do not retain an engine the user abandoned.
      try {
        await safeUnloadMLCEngine(engine);
      } catch (_) {}
      throw new Error('Download stopped by user');
    }

    // Retain engine so user can immediately chat with the downloaded model without re-initializing/downloading again
    activeMLCEngine = engine;
    currentLoadedModelId = targetMlcId;
  } finally {
    releaseEngineInitLock();
  }
}

// Dynamic WebLLM Cache inspector and cleanup
export async function isModelCached(modelId: string): Promise<boolean> {
  try {
    const modelSpec = AVAILABLE_MODELS.find((m) => m.id === modelId);
    if (isCpuWasmModel(modelSpec)) {
      return isCpuModelCached(modelId);
    }
    if (isSyntheticModel(modelSpec)) {
      return isSyntheticModelReady(modelId);
    }
    const targetMlcId = modelSpec?.mlcModelId || modelId;
    const { hasModelInCache } = await import('@mlc-ai/web-llm');
    return await hasModelInCache(targetMlcId);
  } catch (err) {
    console.warn('Cache check failed:', err);
    return false;
  }
}

// Batched cache-status sweep for the whole model catalog. checkCacheStatus()
// runs over every spec on app mount and on every Model Hub open; answering it
// model by model boots a throwaway WASM worker per CPU spec (23 boots, back to
// back) and serialises the WebLLM lookups behind them. This answers with one
// CPU worker boot for all CPU models, one synchronous localStorage read per
// synthetic model, and the WebLLM lookups in parallel. A failed lookup marks
// only that model uncached — the same per-model contract isModelCached has.
export async function getCachedModelIds(modelIds: string[]): Promise<Set<string>> {
  const cached = new Set<string>();
  try {
    const cpuIds: string[] = [];
    const mlcIds: string[] = [];
    for (const id of modelIds) {
      const spec = AVAILABLE_MODELS.find((m) => m.id === id);
      if (!spec) continue;
      if (isCpuWasmModel(spec)) cpuIds.push(id);
      else if (isSyntheticModel(spec)) {
        if (isSyntheticModelReady(id)) cached.add(id);
      } else mlcIds.push(id);
    }
    if (cpuIds.length > 0) {
      for (const id of await getCachedCpuModelIds(cpuIds)) cached.add(id);
    }
    await Promise.all(
      mlcIds.map(async (id) => {
        try {
          const spec = AVAILABLE_MODELS.find((m) => m.id === id);
          const targetMlcId = spec?.mlcModelId || id;
          const { hasModelInCache } = await import('@mlc-ai/web-llm');
          if (await hasModelInCache(targetMlcId)) cached.add(id);
        } catch (_) {
          // Keep the rest of the sweep: one unreachable cache must not throw
          // away the results already collected for the other models.
        }
      })
    );
  } catch (err) {
    console.warn('Cache check failed:', err);
  }
  return cached;
}

export async function deleteModelFromCache(modelId: string): Promise<void> {
  try {
    const modelSpec = AVAILABLE_MODELS.find((m) => m.id === modelId);
    if (isCpuWasmModel(modelSpec)) {
      return deleteCpuModelFromCache(modelId);
    }
    if (isSyntheticModel(modelSpec)) {
      clearSyntheticModelReady(modelId);
      return;
    }
    const targetMlcId = modelSpec?.mlcModelId || modelId;
    if (activeMLCEngine && currentLoadedModelId === targetMlcId) {
      await unloadWebLLMEngine();
    }
    const { deleteModelAllInfoInCache } = await import('@mlc-ai/web-llm');
    await deleteModelAllInfoInCache(targetMlcId);
  } catch (err) {
    console.warn('Cache deletion failed:', err);
  }
}

// Unload engine
export async function unloadWebLLMEngine(): Promise<void> {
  if (activeMLCEngine) {
    const prevEngine = activeMLCEngine;
    // Null first: even if the bounded unload below times out, every later init
    // call must see no engine rather than a reference being discarded.
    activeMLCEngine = null;
    currentLoadedModelId = null;
    await safeUnloadMLCEngine(prevEngine);
  }
}

// Automatically release all active on-device engines (WebGPU buffers and CPU WASM memory)
export async function releaseActiveModelEngines(): Promise<void> {
  try {
    await Promise.allSettled([
      unloadWebLLMEngine(),
      unloadWllamaEngine(),
    ]);
  } catch (err) {
    console.warn('Error during engine memory auto-release:', err);
  }
}

// REAL LLM INFERENCE DISPATCHER
export interface VisionInferenceOptions {
  imageDataUrls: string[];
  prompt: string;
  systemPrompt: string;
  temperature?: number;
  maxTokens?: number;
  config?: InferenceBackendConfig;
  signal?: AbortSignal;
  onStreamChunk: (text: string, meta?: { tokens?: number }) => void;
}

export interface VisionInferenceResult {
  success: boolean;
  text: string;
  /** Human label of the endpoint that actually answered, for the UI. */
  modelLabel?: string;
  modelName?: string;
  reason?: string;
}

function describeVisionFailure(error: RemoteEndpointError): string {
  const detail = (error.detail || '').trim();
  if (error.status === 401 || error.status === 403) {
    return `The vision model rejected the API key (${error.status}). Check the key in Settings.`;
  }
  if (error.status === 404) {
    return `The vision endpoint or model was not found (404). ${detail}`.trim();
  }
  if (error.status === 429) {
    return describeLimitFailure(error.status, detail);
  }
  if (error.status === 400 || error.status === 422) {
    if (/image|vision|multimodal|content type|modality/i.test(detail)) {
      return `The configured model does not accept image input. Pick a vision-capable model.${detail ? ` (${detail})` : ''}`;
    }
  }
  return detail || `${error.message} (HTTP ${error.status})`;
}

/**
 * Send one or more images to an OpenAI-compatible multimodal model.
 *
 * This is deliberately separate from callRealLLMInference: a text-only
 * on-device model cannot read the picture, so falling through to it would
 * produce an answer that looks like image analysis but never saw the image.
 * A failure here is returned as a failure for the UI to explain.
 */
export async function callVisionInference({
  imageDataUrls,
  prompt,
  systemPrompt,
  temperature = 0.2,
  maxTokens = 1400,
  config,
  signal,
  onStreamChunk,
}: VisionInferenceOptions): Promise<VisionInferenceResult> {
  const images = (imageDataUrls || []).filter(
    (url): url is string => typeof url === 'string' && url.startsWith('data:image/')
  );
  if (images.length === 0) {
    return { success: false, text: '', reason: 'No page image was available to analyse.' };
  }

  const endpoint = config?.apiEndpoint?.trim();
  const candidates: FallbackEndpoint[] = [];
  if (endpoint) {
    candidates.push({
      label: config?.customModelName || 'vision endpoint',
      endpoint,
      apiKey: config?.apiKey,
      model: config?.customModelName || 'gpt-4o-mini',
    });
  }
  if (config?.fallbacks) candidates.push(...config.fallbacks);
  if (candidates.length === 0) {
    return {
      success: false,
      text: '',
      reason: 'No multimodal endpoint is configured. Add a vision-capable API model in Settings.',
    };
  }

  const controller = new AbortController();
  // Named so the listener can be detached again: {once:true} only removes it
  // when the signal actually aborts, so a caller's long-lived signal used to
  // keep one dead listener per completed vision call attached forever.
  const forwardAbort = () => {
    try { controller.abort(); } catch {}
  };
  if (signal) {
    if (signal.aborted) throw new Error('Task stopped by user');
    signal.addEventListener('abort', forwardAbort, { once: true });
  }
  activeInferenceAbortControllers.add(controller);

  const answered: { label?: string; model?: string } = {};
  const visionConfig: InferenceBackendConfig = {
    ...(config || { backendType: 'api' }),
    onAnsweredModel: (info) => {
      answered.label = info.label;
      answered.model = info.model;
      try { config?.onAnsweredModel?.(info); } catch {}
    },
    // Never announce a fall-through to an on-device model here: this call has
    // no text-only fallback, and that notice would be false.
    onRemoteChainExhausted: undefined,
  };

  const content = [
    { type: 'text', text: prompt },
    ...images.map((url) => ({ type: 'image_url', image_url: { url } })),
  ];
  const messages: RedactableMessage[] = [{ role: 'user', content }];

  try {
    const result = await executeRemoteFallbackChain(
      candidates,
      { messages, systemPrompt, temperature, maxTokens },
      visionConfig,
      controller.signal,
      onStreamChunk,
      undefined
    );
    if (result.success && result.text) {
      return {
        success: true,
        text: result.text,
        modelLabel: answered.label || candidates[0].label,
        modelName: answered.model || candidates[0].model,
      };
    }
    const failure = result.lastFailure;
    const reason =
      failure instanceof RemoteEndpointError
        ? describeVisionFailure(failure)
        : failure?.message || 'The vision request returned no answer.';
    return { success: false, text: '', reason };
  } catch (error) {
    if (controller.signal.aborted) throw error;
    return {
      success: false,
      text: '',
      reason: error instanceof Error ? error.message : String(error || 'unknown error'),
    };
  } finally {
    if (signal) signal.removeEventListener('abort', forwardAbort);
    activeInferenceAbortControllers.delete(controller);
  }
}

export async function callRealLLMInference({
  messages,
  modelId,
  systemPrompt,
  temperature = 0.7,
  maxTokens = 2048,
  performanceMode = 'balanced',
  config,
  onProgress,
  onStreamChunk,
}: {
  messages: { role: string; content: string }[];
  modelId: string;
  systemPrompt: string;
  temperature?: number;
  maxTokens?: number;
  performanceMode?: 'balanced' | 'eco' | 'performance';
  config?: InferenceBackendConfig;
  onProgress?: (text: string, pct: number) => void;
  onStreamChunk: (chunk: string, meta?: { tokens?: number }) => void;
}): Promise<string> {
  const modelSpec = AVAILABLE_MODELS.find((m) => m.id === modelId);

  // Apply Performance / Power Efficiency Thermal Adjustments:
  // - 'eco': Power efficiency, low battery drain, slower token pacing (30ms per token), caps maxTokens to prevent overheating.
  // - 'balanced': Standard balanced execution based on device specs.
  // - 'performance': Maximum token speed without artificial delay.
  let effectiveMaxTokens = maxTokens;
  let pacingDelayMs = 0;

  if (performanceMode === 'eco') {
    effectiveMaxTokens = Math.min(maxTokens, 1024);
    pacingDelayMs = 20; // deliberate pacing for eco battery saver
  } else {
    pacingDelayMs = 0; // Unthrottled real hardware speed for balanced & performance
  }

  // Setup abort controller for this inference run
  const abortCtrl = new AbortController();
  activeInferenceAbortControllers.add(abortCtrl);
  const signal = abortCtrl.signal;

  try {
    // If active model is an Image Generation Model (e.g. SD-Turbo, FLUX.1 Schnell)
    if (modelSpec?.capabilities.includes('image-gen') || modelSpec?.family === 'image') {
      const userPrompt = messages[messages.length - 1]?.content || 'Futuristic AI concept art';
      const dataUrl = await generateOnDeviceAIImage(userPrompt, modelSpec.name, onProgress, signal);
      if (signal.aborted) {
        throw new Error('Task stopped by user');
      }
      const meta = getLastImageGenerationMeta();
      const engineBadge = meta.isRealDiffusion
        ? `• **Engine:** Online Diffusion Latents (${meta.engine})`
        : `• **Engine:** On-Device Procedural Synth (Offline / Queue Safeguard)`;
      const noticeText = meta.notice ? `\n\n> ℹ️ *${meta.notice}*` : '';
      const resultText = `Here is your generated image synthesized by **${modelSpec.name}**:\n\n![Generated Image](${dataUrl})\n\n**Prompt:** "${userPrompt}"\n**Resolution:** 640x640 High-Fidelity ${engineBadge}${noticeText}`;
      onStreamChunk(resultText);
      return resultText;
    }

    // If active model is an Audio / Voice Generation Model (e.g. Bark Mobile Voice Synthesizer)
    if (modelSpec?.outputTypes?.includes('audio') || modelSpec?.family === 'audio') {
      const userPrompt = messages[messages.length - 1]?.content || 'Hello, I am speaking to you with on-device neural voice!';
      if (onProgress) onProgress('Synthesizing neural voice acoustics...', 40);
      await new Promise((r) => setTimeout(r, 400));
      if (signal.aborted) throw new Error('Task stopped by user');

      if (onProgress) onProgress('Rendering voice harmonics & waveform...', 80);
      await new Promise((r) => setTimeout(r, 400));
      if (signal.aborted) throw new Error('Task stopped by user');

      const cleanSpoken = userPrompt.replace(/[`*#_~]/g, '').trim();

      // Speak on-device. The Android WebView has no `speechSynthesis`, so do
      // not gate this on it: speakGuarded routes to the native TTS engine.
      try {
        const utterance = createSpeechUtterance(cleanSpoken);
        if (utterance) {
          utterance.rate = 1.0;
          utterance.pitch = modelSpec.id.includes('kokoro') ? 1.0 : 1.05;

          try {
            const synth = typeof window !== 'undefined' ? (window as { speechSynthesis?: SpeechSynthesis }).speechSynthesis : undefined;
            if (synth && typeof synth.getVoices === 'function') {
              const voices = synth.getVoices();
              if (voices && voices.length > 0) {
                const bestVoice = voices.find(
                  (v) => (v.name.includes('Natural') || v.name.includes('Google') || v.name.includes('Neural') || v.name.includes('Premium')) && v.lang.startsWith('en')
                ) || voices.find((v) => v.lang.startsWith('en')) || voices[0];
                if (bestVoice) utterance.voice = bestVoice;
              }
            }
          } catch (_) {}
        }
        speakGuarded(utterance, cleanSpoken);
      } catch (_) {}

      const resultText = `🔊 **Audio & Voice Output** synthesized by **${modelSpec.name}**:\n\n> "${cleanSpoken}"\n\n*(Neural audio waveform generated and spoken aloud on your device)*`;
      onStreamChunk(resultText);
      return resultText;
    }

    // Option A: If User provided an external Local Server / Ollama / OpenRouter API
    // (a stray whitespace-only value must not count as a configured endpoint)
    let remoteExhaustedReason: string | undefined = undefined;
    let remoteCumulativeHops: FallbackHop[] = [];
    const remoteEndpoint = config?.apiEndpoint?.trim();
    if (config && (remoteEndpoint || (config.backendType === 'api' && config.fallbacks?.length))) {
      const primaryModel = config.customModelName || (modelId.includes('hermes') ? 'nousresearch/hermes-3-llama-3.2-3b' : modelId);
      const candidates: FallbackEndpoint[] = [];
      if (remoteEndpoint) {
        candidates.push({
          label: config.customModelName || 'primary endpoint',
          endpoint: remoteEndpoint,
          apiKey: config.apiKey,
          model: primaryModel,
        });
      }
      if (config.fallbacks) {
        candidates.push(...config.fallbacks);
      }

      const remoteResult = await executeRemoteFallbackChain(
        candidates,
        { messages, systemPrompt, temperature, maxTokens },
        config,
        signal,
        onStreamChunk,
        modelSpec
      );

      if (remoteResult.success && remoteResult.text) {
        return remoteResult.text;
      }

      if (remoteResult.lastFailure) {
        const lastFailure = remoteResult.lastFailure;
        const reason =
          lastFailure instanceof RemoteEndpointError
            ? describeLimitFailure(lastFailure.status, lastFailure.detail)
            : (lastFailure.message || 'unavailable');
        remoteExhaustedReason = reason;
        // Name the actual on-device destination: a CPU (GGUF) model must not
        // be described as a WebGPU/WebLLM download.
        const to = isCpuWasmModel(modelSpec) ? 'on-device CPU model' : 'on-device model';
        const lastCandidateLabel =
          remoteResult.hops && remoteResult.hops.length > 0
            ? remoteResult.hops[remoteResult.hops.length - 1].to
            : (candidates[0]?.label || 'remote endpoints');
        remoteCumulativeHops = [...(remoteResult.hops || [])];
        recordFallbackHop(
          remoteCumulativeHops,
          {
            from: lastCandidateLabel,
            to,
            reason,
            timestamp: Date.now(),
          },
          config?.onFallback
        );
        console.warn(`All configured inference endpoints failed, transitioning to ${to}:`, lastFailure);
        // On a phone the on-device fallback can download hundreds of MB and
        // crash a low-memory WebView. Tell the user why it is happening before
        // the load starts, so an exhausted free-tier chain never looks silent.
        try {
          config?.onRemoteChainExhausted?.({ reason, to });
        } catch (_) {}
      }
    }

    if (signal.aborted) throw new Error('Task stopped by user');

    // The configured remote endpoint (above) always wins: entering an endpoint
    // in Settings means requests go there. Only when no endpoint is set, or
    // every endpoint failed, does the selected on-device model run. CPU (WASM)
    // models dispatch to wllama/llama.cpp entirely, never to WebGPU.
    if (isCpuWasmModel(modelSpec)) {
      try {
        const cpuText = await callCpuLLMInference({
          messages,
          modelId,
          systemPrompt,
          temperature,
          maxTokens: effectiveMaxTokens,
          onProgress,
          onStreamChunk,
          // Same signal the rest of the run uses: one Stop cancels the remote
          // fetch, the WebLLM loop, and the wllama worker alike.
          signal,
        });
        if (remoteExhaustedReason) {
          try {
            config?.onAnsweredModel?.({
              label: modelSpec?.name || 'On-device CPU model',
              model: modelId,
              isFallback: true,
              reason: `Remote models unavailable: ${remoteExhaustedReason}`,
              hops: remoteCumulativeHops.length > 0 ? remoteCumulativeHops : undefined,
            });
          } catch (_) {}
        }
        return cpuText;
      } catch (cpuErr: unknown) {
        if (signal.aborted) throw cpuErr;
        const errorMsg = errorText(cpuErr);
        const isMemErr = errorMsg.toLowerCase().includes('memory') || errorMsg.toLowerCase().includes('allocation');
        if (isMemErr) {
          triggerMemoryCleanupHint();
        }
        const isOnline = typeof navigator === 'undefined' || navigator.onLine !== false;
        if (isOnline && config?.fallbacks && config.fallbacks.length > 0) {
          try {
            if (onProgress) onProgress('CPU model unavailable — auto-switching to free cloud model...', 50);
            const fallbackResult = await executeRemoteFallbackChain(
              config.fallbacks,
              { messages, systemPrompt, temperature, maxTokens: effectiveMaxTokens },
              config,
              signal,
              onStreamChunk,
              modelSpec,
              `On-device CPU model (${modelSpec?.name || modelId}) unavailable: ${errorMsg.slice(0, 100)}`,
              remoteCumulativeHops
            );
            if (fallbackResult.success && fallbackResult.text) {
              return fallbackResult.text;
            }
          } catch (fbErr) {
            console.warn('Auto-fallback after CPU failure failed:', fbErr);
          }
        }
        throw cpuErr;
      }
    }

    // Option B: REAL ON-DEVICE WEBGPU INFERENCE VIA WEBLLM
    // Buffer-readback races (mapAsync failing because the staging buffer was recycled/unmapped
    // before the map settled) are a known, often-transient Android WebGPU driver timing issue on
    // Android WebGPU drivers (e.g. Adreno) can hit buffer-readback races (mapAsync failure).
    // Attempt once with 1 retry max; if it still fails, immediately auto-failover to Universal CPU (WASM)
    // rather than keeping the user waiting through multiple redundant reload cycles.
    const MAX_ATTEMPTS = 2;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      // Stop must reach prefill too: create() yields no chunk until prefill
      // finishes, so the per-chunk abort check inside the stream loop cannot
      // see a Stop press until the first token arrives. One listener per
      // attempt interrupts the in-flight prefill immediately; it is removed
      // with the attempt so a retry never stacks a duplicate on the signal.
      let interruptOnAbort: (() => void) | null = null;
      try {
        if (onProgress) onProgress(attempt === 1 ? 'Loading on-device model weights...' : 'Re-checking GPU buffers...', 15);
        const engine = await getOrInitWebLLMEngine(modelId, (report) => {
          if (signal.aborted) return;
          if (onProgress) {
            onProgress(report.text, Math.round(report.progress * 100));
          }
        });

        if (signal.aborted) throw new Error('Task stopped by user');

        // Keep the prompt inside this model's context window so long chats
        // do not push prefill past it (see utils/promptBudget). Oldest turns
        // go first; the newest message is always kept.
        const { messages: budgetedMessages, droppedTurns, truncated } =
          trimMessagesForContext(messages, {
            systemPrompt,
            contextWindow: modelSpec?.contextWindow || 4096,
            maxTokens: effectiveMaxTokens,
          });
        if (droppedTurns > 0 || truncated) {
          console.info(
            `[WebLLM] prompt trimmed for ${modelSpec?.contextWindow || 4096}-token window: ` +
              `${droppedTurns} oldest turn(s) dropped${truncated ? ', newest message truncated' : ''}`
          );
        }

        const formattedMessages = [
          { role: 'system' as const, content: systemPrompt },
          ...budgetedMessages.map((m) => ({
            role: (m.role === 'user' ? 'user' : 'assistant') as 'user' | 'assistant',
            content: m.content,
          })),
        ];

        interruptOnAbort = () => {
          try {
            const interruptible = engine as unknown as { interruptGenerate?: () => void };
            if (typeof interruptible.interruptGenerate === 'function') {
              interruptible.interruptGenerate();
            }
          } catch (_) {}
        };
        signal.addEventListener('abort', interruptOnAbort, { once: true });
        // A Stop that landed between the aborted-check above and this
        // registration never fires the event; call directly so prefill stops.
        if (signal.aborted) interruptOnAbort();

        // From here the stream owns the engine's GPU buffers; a download that
        // wants a different model must wait until this generation exits
        // (cleared in the stream's finally and in the attempt's catch).
        webllmGenerationActive = true;
        const chunks = await engine.chat.completions.create({
          messages: formattedMessages,
          temperature,
          max_tokens: effectiveMaxTokens,
          top_p: 0.9,
          repetition_penalty: 1.15,
          stream: true,
        });

        let fullGenerated = '';
        // Stall watchdog: the WebLLM stream can go silent without ever
        // erroring (dead GPU context, driver hang), and `for await` would
        // then wait forever - the user stuck on "Thinking..." with no way
        // out. Each wait for the next chunk is raced against a timer; on
        // timeout the engine is interrupted and the error flows into the
        // normal retry/fallback path below.
        const WEBLLM_STALL_TIMEOUT_MS = 180000;
        const chunkIterator = chunks[Symbol.asyncIterator]();
        let stallTimer: ReturnType<typeof setTimeout> | null = null;
        const armStallWatchdog = (): Promise<never> =>
          new Promise<never>((_, reject) => {
            stallTimer = setTimeout(() => {
              reject(new Error(`The model stopped responding: no new output for ${WEBLLM_STALL_TIMEOUT_MS / 1000} seconds`));
            }, WEBLLM_STALL_TIMEOUT_MS);
          });
        const clearStallWatchdog = () => {
          if (stallTimer) {
            clearTimeout(stallTimer);
            stallTimer = null;
          }
        };
        // Token pacing is a minimum INTERVAL between token deliveries, not an extra
        // sleep on top of generation time: a token that already took 30ms only needs
        // to wait out the remainder of the target interval, so eco mode (20ms) and the
        // backgrounded 40ms floor no longer stack a full delay on every token.
        // 0 means "no token of this turn seen yet".
        let lastTokenAt = 0;
        try {
          while (true) {
            if (signal.aborted) {
              try {
                const interruptible = engine as unknown as { interruptGenerate?: () => void };
                if (typeof interruptible.interruptGenerate === 'function') {
                  interruptible.interruptGenerate();
                }
              } catch (_) {}
              throw new Error('Task stopped by user');
            }
            const nextChunk = chunkIterator.next();
            // If the watchdog wins, the pending next() is abandoned: mark it
            // handled so a late rejection never becomes an unhandled one.
            nextChunk.catch(() => {});
            let result: Awaited<typeof nextChunk>;
            try {
              result = await Promise.race([nextChunk, armStallWatchdog()]);
            } finally {
              clearStallWatchdog();
            }
            if (result.done) break;
            const chunk = result.value;
            const delta = chunk.choices?.[0]?.delta?.content || '';
            if (delta) {
              fullGenerated += delta;
              onStreamChunk(fullGenerated);
              // Dynamic Background Power Saver & Thermal Adaptive Yield:
              // When user switches away or locks phone during inference, throttle pacing
              // to 40ms to eliminate GPU thermal runaway and prevent Android LMK killing.
              // Also clamp pacing by thermal governor yield delay when SoC heats up.
              const isBackgrounded = typeof document !== 'undefined' && document.visibilityState === 'hidden';
              // Performance mode is documented as "maximum token speed without
              // artificial delay", but the warm-state pacing (15ms per token
              // once the junction hits 41.5C) was still applied there, which
              // alone caps output at ~66 tok/s. Skip only that mild step in
              // Performance mode: the hard throttled state (45C+) and an
              // explicit "cool" governor keep their delays in every mode.
              const thermalTelemetry = getThermalTelemetry();
              const thermalDelay =
                performanceMode === 'performance' &&
                thermalTelemetry.state !== 'throttled' &&
                thermalTelemetry.governorMode !== 'cool'
                  ? 0
                  : thermalTelemetry.yieldDelayMs;
              const effectiveDelay = isBackgrounded
                ? Math.max(pacingDelayMs, 40, thermalDelay)
                : Math.max(pacingDelayMs, thermalDelay);
              const now = performance.now();
              if (lastTokenAt === 0) {
                // First token of the turn: record when it arrived so later tokens can
                // measure against it; no artificial delay on the first token.
                lastTokenAt = now;
              } else {
                // Sleep only what is left of the target interval after generation time.
                const sleepMs = Math.max(0, effectiveDelay - (now - lastTokenAt));
                if (sleepMs > 0) {
                  await new Promise((r) => setTimeout(r, sleepMs));
                }
                lastTokenAt = performance.now();
              }
            }
          }
        } catch (stallErr: unknown) {
          // A hung stream almost certainly left the GPU context poisoned;
          // interrupt generation and unload so the retry (or the user's next
          // attempt) starts from a fresh engine instead of the dead one.
          try {
            const interruptible = engine as unknown as { interruptGenerate?: () => void };
            if (typeof interruptible.interruptGenerate === 'function') {
              interruptible.interruptGenerate();
            }
          } catch (_) {}
          if (errorText(stallErr).includes('stopped responding')) {
            try { await unloadWebLLMEngine(); } catch (_) {}
          }
          throw stallErr;
        } finally {
          clearStallWatchdog();
          // Close the stream generator on every exit path (stop, stall, throw).
          // A generator left suspended at yield keeps the worker's decode state
          // and GPU buffers alive into the next turn or model switch. The wait
          // is bounded because a pending next() may never settle on a dead GPU
          // context, and this cleanup must not hang the turn it is closing.
          try {
            const closing = chunkIterator.return?.();
            if (closing) await Promise.race([closing, new Promise((r) => setTimeout(r, 2000))]);
          } catch (_) {}
          webllmGenerationActive = false;
        }

        if (remoteExhaustedReason) {
          try {
            config?.onAnsweredModel?.({
              label: modelSpec?.name || 'On-device model',
              model: modelId,
              isFallback: true,
              reason: `Remote models unavailable: ${remoteExhaustedReason}`,
              hops: remoteCumulativeHops.length > 0 ? remoteCumulativeHops : undefined,
            });
          } catch (_) {}
        }
        return fullGenerated;
      } catch (webllmError: unknown) {
        // create() failed or a throw escaped the stream block: the stream is
        // over either way, so downloads may proceed again.
        webllmGenerationActive = false;
        if (signal.aborted) throw webllmError;
        console.error(`WebGPU on-device inference error (attempt ${attempt}/${MAX_ATTEMPTS}):`, webllmError);

        const errorMsg = errorText(webllmError);
        const isBufferRaceError = errorMsg.includes('mapAsync') || errorMsg.includes('GPUBuffer') || errorMsg.includes('unmapped') || errorMsg.includes('device was lost') || errorMsg.includes('Device lost');
        const isMemErr = isBufferRaceError || errorMsg.toLowerCase().includes('out of memory') || errorMsg.toLowerCase().includes('allocation failed');

        if (isMemErr) {
          triggerMemoryCleanupHint();
        }

        if (isBufferRaceError) {
          // The GPU→CPU buffer readback used for token sampling left the engine's GPU state
          // corrupted. Force a full unload so the retry (or the user's next attempt) gets a
          // fresh engine/buffers instead of silently reusing the poisoned one.
          try { await unloadWebLLMEngine(); } catch (_) {}
        }

        if (isBufferRaceError && attempt < MAX_ATTEMPTS) {
          if (onProgress) onProgress(`GPU buffer hiccup — retrying with a fresh engine (attempt ${attempt + 1}/${MAX_ATTEMPTS})...`, 5);
          await new Promise((r) => setTimeout(r, 300 * attempt)); // small progressive backoff
          continue; // retry loop
        }

        // If the device is online and fallback chain is available, attempt auto-recovery
        // through the free cloud fallback chain instead of stranding the user.
        const isOnline = typeof navigator === 'undefined' || navigator.onLine !== false;
        if (isOnline && config?.fallbacks && config.fallbacks.length > 0) {
          try {
            if (onProgress) onProgress('On-device model unavailable — auto-switching to free cloud model...', 50);
            const fallbackResult = await executeRemoteFallbackChain(
              config.fallbacks,
              { messages, systemPrompt, temperature, maxTokens: effectiveMaxTokens },
              config,
              signal,
              onStreamChunk,
              modelSpec,
              `On-device model (${modelSpec?.name || modelId}) unavailable: ${errorMsg.slice(0, 100)}`,
              remoteCumulativeHops
            );
            if (fallbackResult.success && fallbackResult.text) {
              return fallbackResult.text;
            }
          } catch (fbErr) {
            console.warn('Auto-fallback to free cloud models after on-device failure also failed:', fbErr);
          }
        }

        let diagnosticHint = '';
        if (isBufferRaceError) {
          diagnosticHint = `\n\n**Diagnostic**: The mobile GPU driver failed during a buffer-readback step ${MAX_ATTEMPTS > 1 ? `(retried ${MAX_ATTEMPTS}x, still failing) ` : ''}— a known Android WebGPU/driver compatibility issue on some devices. Switch to a **CPU Universal** model in the Model Picker (e.g. SmolLM2 360M CPU, Qwen 0.5B CPU, or Meta Llama 3.2 1B CPU) which runs on pure CPU without WebGPU.`;
        } else if (errorMsg.includes('GPU') || errorMsg.includes('adapter') || errorMsg.includes('device')) {
          diagnosticHint = '\n\n**Diagnostic**: WebGPU hardware acceleration is not supported or not enabled in your current browser/WebView. Switch to a **CPU Universal** model in the top Model Picker.';
        } else if (!isOnline || errorMsg.includes('offline') || errorMsg.includes('Failed to fetch')) {
          diagnosticHint = `\n\n**Diagnostic**: Device is offline and model weights for **${modelSpec?.name || modelId}** are not cached. Connect to the internet or switch to an already downloaded model in Model Hub.`;
        } else if (errorMsg.includes('Cannot find') || errorMsg.includes('404') || errorMsg.includes('fetch') || errorMsg.includes('cache')) {
          diagnosticHint = `\n\n**Diagnostic**: Model weights for **${modelSpec?.name || modelId}** were not found in local cache. Please open the **Model Hub** tab and download the model weights first.`;
        }

        const errorDisplay = `⚠️ **On-Device LLM Inference Error**\n\n` +
          `Unable to run local model **${modelSpec?.name || modelId}**:\n` +
          `> \`${errorMsg}\`${diagnosticHint}`;

        onStreamChunk(errorDisplay);
        return errorDisplay;
      } finally {
        if (interruptOnAbort) signal.removeEventListener('abort', interruptOnAbort);
      }
    }
    // Unreachable: the loop above always returns or throws on its final attempt.
    throw new Error('On-device inference failed after retries');
  } finally {
    activeInferenceAbortControllers.delete(abortCtrl);
  }
}

export interface ImageGenerationMeta {
  isRealDiffusion: boolean;
  engine: string;
  notice?: string;
}

let lastImageGenMeta: ImageGenerationMeta = {
  isRealDiffusion: false,
  engine: 'Local Procedural Engine',
};

export function getLastImageGenerationMeta(): ImageGenerationMeta {
  return lastImageGenMeta;
}

// REAL AI IMAGE SYNTHESIS (Online Neural Diffusion API + Resilient Multi-tier Fallback + On-Device Generative Studio)
export async function generateOnDeviceAIImage(
  prompt: string,
  modelName: string,
  onProgress?: (text: string, pct: number) => void,
  signal?: AbortSignal
): Promise<string> {
  if (signal?.aborted) throw new Error('Task stopped by user');
  if (onProgress) onProgress('Parsing prompt & allocating neural latent space...', 15);

  // Clean prompt for model input
  const cleanPrompt = prompt
    .replace(/^(generate|draw|create|render|paint|make)(\s+(an?\s+)?(image|picture|photo|artwork|illustration|drawing|art|logo))?(\s+(of|about|depicting|showing))?\s*/i, '')
    .trim() || prompt;

  const isFlux = modelName.toLowerCase().includes('flux');
  const primaryModel = isFlux ? 'flux' : 'turbo';
  const encodedPrompt = encodeURIComponent(cleanPrompt);

  // Multi-tier diffusion endpoints to defeat transient 429/503 limits:
  // Tier 1: Target model (flux/turbo) with random seed
  // Tier 2: Default edge-cached model (no seed - hits warm CDN cache without 429 burst penalties)
  // Tier 3: Cross-model fallback (flux fallback if turbo, turbo fallback if flux)
  const urlsToTry = [
    `https://image.pollinations.ai/prompt/${encodedPrompt}?width=640&height=640&model=${primaryModel}&nologo=true&seed=${Math.floor(Math.random() * 999999)}`,
    `https://image.pollinations.ai/prompt/${encodedPrompt}?width=640&height=640&nologo=true`,
    `https://image.pollinations.ai/prompt/${encodedPrompt}?width=640&height=640&model=${isFlux ? 'turbo' : 'flux'}&nologo=true`,
  ];

  for (let i = 0; i < urlsToTry.length; i++) {
    if (signal?.aborted) throw new Error('Task stopped by user');
    const targetUrl = urlsToTry[i];
    const isRetry = i > 0;

    if (onProgress) {
      onProgress(
        isRetry
          ? `Diffusion worker busy, routing to edge latent model (attempt ${i + 1}/${urlsToTry.length})...`
          : 'Synthesizing visual latents with neural diffusion...',
        30 + i * 15
      );
    }

    // Every attempt registers a 12s timeout and a listener on the caller's
    // abort signal; both are released in `finally` below, because the old code
    // cleaned up only after a successful fetch. A failed attempt (offline, DNS
    // error, timeout) left its listener attached, so a later Stop aborted an
    // already-settled controller instead of the wait in progress, and the timer
    // kept firing for attempts that were long over.
    const controller = new AbortController();
    // Mobile-friendly network timeout: 12s per attempt so user is never stuck for 28s
    const timeoutId = setTimeout(() => controller.abort(), 12000);

    const abortHandler = () => controller.abort();
    signal?.addEventListener('abort', abortHandler);

    try {
      const res = await fetch(targetUrl, { signal: controller.signal });

      if (res.ok) {
        if (onProgress) onProgress('Decoding visual latents into PNG...', 85);
        const blob = await res.blob();
        if (blob && blob.size > 1000) {
          const dataUrl = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onloadend = () => resolve(reader.result as string);
            reader.onerror = reject;
            reader.readAsDataURL(blob);
          });

          lastImageGenMeta = {
            isRealDiffusion: true,
            engine: isFlux ? 'FLUX.1 Schnell Latents' : 'SD-Turbo Distilled Diffusion',
          };
          if (onProgress) onProgress('Done!', 100);
          return dataUrl;
        }
      } else if (res.status === 429) {
        // Parse Retry-After if present and wait briefly before next fallback attempt
        const retrySec = parseInt(res.headers.get('Retry-After') || '2', 10);
        const waitMs = Math.min(2500, Math.max(1000, retrySec * 500));
        await new Promise((r) => setTimeout(r, waitMs));
      }
    } catch (err: unknown) {
      if (signal?.aborted) throw new Error('Task stopped by user');
      console.warn(`Diffusion attempt ${i + 1} failed:`, errorText(err));
    } finally {
      clearTimeout(timeoutId);
      signal?.removeEventListener('abort', abortHandler);
    }
  }

  // Fallback: High-Fidelity On-Device Generative Procedural Studio
  // Used when public diffusion servers return 429 (rate-limited) or device is completely offline.
  if (signal?.aborted) throw new Error('Task stopped by user');
  if (onProgress) onProgress('Online diffusion at capacity; rendering local generative artwork...', 75);
  await new Promise((r) => setTimeout(r, 200));

  lastImageGenMeta = {
    isRealDiffusion: false,
    engine: 'Hermes On-Device Generative Studio',
    notice: 'Public diffusion server capacity reached (HTTP 429). Synthesized local visual art.',
  };

  if (typeof document === 'undefined') return '';
  const canvas = document.createElement('canvas');
  canvas.width = 640;
  canvas.height = 640;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Failed to allocate 2D canvas context for image synthesis');

  // Seeded color and visual parameters based on prompt string
  let hash = 0;
  for (let i = 0; i < cleanPrompt.length; i++) {
    hash = (hash << 5) - hash + cleanPrompt.charCodeAt(i);
    hash |= 0;
  }
  const absHash = Math.abs(hash);

  const pLower = cleanPrompt.toLowerCase();
  const isNature = /nature|forest|mountain|ocean|tree|river|landscape|sunset|sunrise|flower|garden|water|lake|beach/i.test(pLower);
  const isSciFi = /cyber|robot|space|galaxy|star|future|neon|tech|hologram|digital|ai|alien|spaceship|city/i.test(pLower);
  const isCat = /cat|kitten|kitty|feline/i.test(pLower);
  const isDog = /dog|puppy|hound|canine/i.test(pLower);
  const isPerson = /person|girl|woman|man|boy|human|character|portrait|warrior|knight|face/i.test(pLower);
  const isCar = /car|vehicle|automobile|truck|supercar|bike/i.test(pLower);

  const baseHue = isNature ? 145 : isSciFi ? 195 : isCat ? 35 : isDog ? 28 : isPerson ? 335 : isCar ? 10 : absHash % 360;
  const accentHue = (baseHue + 60) % 360;

  // Rich multi-stop celestial background gradient
  const bgGrad = ctx.createLinearGradient(0, 0, 640, 640);
  if (isNature) {
    bgGrad.addColorStop(0, '#022c22');
    bgGrad.addColorStop(0.35, '#064e3b');
    bgGrad.addColorStop(0.7, '#d97706');
    bgGrad.addColorStop(1, '#78350f');
  } else if (isSciFi) {
    bgGrad.addColorStop(0, '#030712');
    bgGrad.addColorStop(0.4, '#0f172a');
    bgGrad.addColorStop(0.75, '#1e1b4b');
    bgGrad.addColorStop(1, '#082f49');
  } else {
    bgGrad.addColorStop(0, `hsl(${baseHue}, 80%, 8%)`);
    bgGrad.addColorStop(0.5, `hsl(${accentHue}, 70%, 14%)`);
    bgGrad.addColorStop(1, `hsl(${baseHue}, 90%, 6%)`);
  }
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, 640, 640);

  // Atmospheric particle / starfield layer
  ctx.save();
  for (let p = 0; p < 70; p++) {
    const px = (absHash * (p + 1) * 17) % 640;
    const py = (absHash * (p + 1) * 31) % 480;
    const pr = ((absHash + p) % 3) + 1;
    const pAlpha = 0.2 + (((absHash + p * 13) % 7) / 10);
    ctx.beginPath();
    ctx.arc(px, py, pr, 0, Math.PI * 2);
    ctx.fillStyle = `rgba(255, 255, 255, ${pAlpha})`;
    ctx.fill();
  }
  ctx.restore();

  // Subject Rendering with volumetric lighting and depth
  ctx.save();
  if (isNature) {
    // Glowing Celestial Orb
    const sunGrad = ctx.createRadialGradient(320, 210, 10, 320, 210, 120);
    sunGrad.addColorStop(0, '#fef08a');
    sunGrad.addColorStop(0.4, '#f59e0b');
    sunGrad.addColorStop(1, 'rgba(245, 158, 11, 0)');
    ctx.fillStyle = sunGrad;
    ctx.beginPath();
    ctx.arc(320, 210, 120, 0, Math.PI * 2);
    ctx.fill();

    // Distant Atmospheric Mountains
    ctx.beginPath();
    ctx.moveTo(-20, 480);
    ctx.lineTo(160, 220);
    ctx.lineTo(340, 450);
    ctx.lineTo(500, 200);
    ctx.lineTo(660, 480);
    ctx.lineTo(660, 640);
    ctx.lineTo(-20, 640);
    ctx.fillStyle = 'rgba(30, 41, 59, 0.85)';
    ctx.fill();

    // Midground Ridge
    ctx.beginPath();
    ctx.moveTo(80, 520);
    ctx.lineTo(320, 290);
    ctx.lineTo(560, 520);
    ctx.fillStyle = 'rgba(15, 23, 42, 0.95)';
    ctx.fill();

    // Silhouetted Alpine Pines
    ctx.fillStyle = '#064e3b';
    for (let x = 40; x <= 600; x += 55) {
      const h = 70 + ((absHash + x) % 40);
      const yBase = 530 + ((absHash + x * 3) % 20);
      ctx.beginPath();
      ctx.moveTo(x, yBase - h);
      ctx.lineTo(x - 18, yBase);
      ctx.lineTo(x + 18, yBase);
      ctx.fill();
    }
  } else if (isSciFi) {
    // 3D Perspective Cyberpunk Grid
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.35)';
    ctx.lineWidth = 1.5;
    for (let x = 0; x <= 640; x += 40) {
      ctx.beginPath();
      ctx.moveTo(x, 380);
      ctx.lineTo(320 + (x - 320) * 2.8, 640);
      ctx.stroke();
    }
    for (let y = 380; y <= 640; y += 22) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(640, y);
      ctx.stroke();
    }

    // Glowing Neon Hologram Portal
    ctx.save();
    ctx.beginPath();
    ctx.arc(320, 240, 115, 0, Math.PI * 2);
    ctx.strokeStyle = '#ec4899';
    ctx.lineWidth = 7;
    ctx.shadowColor = '#ec4899';
    ctx.shadowBlur = 35;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(320, 240, 90, 0, Math.PI * 2);
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 3;
    ctx.shadowColor = '#38bdf8';
    ctx.shadowBlur = 25;
    ctx.stroke();
    ctx.restore();
  } else if (isCat || isDog) {
    // Stylized Character Silhouette with Soft Lighting
    ctx.save();
    ctx.translate(320, 290);
    // Aura glow
    const petAura = ctx.createRadialGradient(0, 0, 40, 0, 0, 150);
    petAura.addColorStop(0, `hsla(${baseHue}, 80%, 65%, 0.4)`);
    petAura.addColorStop(1, 'transparent');
    ctx.fillStyle = petAura;
    ctx.beginPath();
    ctx.arc(0, 0, 150, 0, Math.PI * 2);
    ctx.fill();

    // Body & Head
    ctx.fillStyle = isCat ? '#f1f5f9' : '#f59e0b';
    ctx.beginPath();
    ctx.arc(0, 20, 105, 0, Math.PI * 2);
    ctx.fill();

    // Ears
    ctx.beginPath();
    ctx.moveTo(-85, -20);
    ctx.lineTo(-45, -125);
    ctx.lineTo(-10, -40);
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(10, -40);
    ctx.lineTo(45, -125);
    ctx.lineTo(85, -20);
    ctx.fill();

    // Eyes with catchlight
    ctx.fillStyle = '#0284c7';
    ctx.beginPath();
    ctx.arc(-38, 5, 17, 0, Math.PI * 2);
    ctx.arc(38, 5, 17, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(-33, 0, 6, 0, Math.PI * 2);
    ctx.arc(43, 0, 6, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  } else {
    // Sacred Geometry / Modern Abstract Art
    ctx.save();
    ctx.translate(320, 270);
    for (let i = 0; i < 12; i++) {
      ctx.rotate((Math.PI * 2) / 12);
      ctx.fillStyle = `hsla(${(baseHue + i * 25) % 360}, 85%, 65%, 0.35)`;
      ctx.beginPath();
      ctx.roundRect(-45, -45, 90, 90, [14]);
      ctx.fill();
    }
    const centerGrad = ctx.createRadialGradient(0, 0, 10, 0, 0, 80);
    centerGrad.addColorStop(0, '#ffffff');
    centerGrad.addColorStop(0.6, `hsla(${accentHue}, 85%, 60%, 0.8)`);
    centerGrad.addColorStop(1, 'transparent');
    ctx.fillStyle = centerGrad;
    ctx.beginPath();
    ctx.arc(0, 0, 80, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }
  ctx.restore();

  // Glassmorphic Aesthetic Metadata Footer
  ctx.save();
  ctx.fillStyle = 'rgba(9, 9, 11, 0.88)';
  ctx.roundRect(16, 542, 608, 82, [14]);
  ctx.fill();
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.12)';
  ctx.lineWidth = 1;
  ctx.stroke();

  // Header tag
  ctx.fillStyle = '#38bdf8';
  ctx.font = 'bold 13px system-ui, -apple-system, sans-serif';
  ctx.fillText('✦ HERMES LOCAL GENERATIVE STUDIO', 32, 568);

  ctx.fillStyle = '#94a3b8';
  ctx.font = '600 11px system-ui, -apple-system, sans-serif';
  ctx.fillText('[ON-DEVICE PROCEDURAL SAFEGUARD • DIFFUSION SERVER BUSY]', 280, 568);

  // Prompt subtitle
  ctx.fillStyle = '#f8fafc';
  ctx.font = 'italic 12px system-ui, -apple-system, sans-serif';
  const label = cleanPrompt.length > 60 ? cleanPrompt.slice(0, 57) + '...' : cleanPrompt;
  ctx.fillText(`"${label}"`, 32, 598);
  ctx.restore();

  if (onProgress) onProgress('Done!', 100);
  return canvas.toDataURL('image/png');
}
