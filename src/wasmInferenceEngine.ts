import { AVAILABLE_MODELS } from './models';
import { loadKnowledgeDocs } from '@/utils/knowledgeBase';
import { isWebGpuOffloadEnabled } from '@/utils/inferencePrefs';
import { trimMessagesForContext } from '@/utils/promptBudget';
import type { Wllama, LoadModelParams, DownloadOptions } from '@wllama/wllama/esm/index.js';

// Pure CPU (WebAssembly) inference backend via @wllama/wllama v3 (llama.cpp compiled to WASM).
// Uses the v3 API: Wllama.loadModelFromUrl() for download+load,
// and Wllama.createChatCompletion() with onData for streaming.

export interface WasmProgressReport {
  progress: number; // 0..1
  timeElapsed: number;
  text: string;
}

// In Capacitor Android WebView, window.location.origin is "http://localhost" or "capacitor://localhost".
// Using a relative path resolving against document.baseURI guarantees the wasm asset loads reliably.
function getWllamaWasmUrl(): string {
  if (typeof window !== 'undefined') {
    return new URL('/wllama/wllama.wasm', window.location.href).href;
  }
  return '/wllama/wllama.wasm';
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

function errorName(err: unknown): string {
  return err instanceof Error ? err.name : ((err as { name?: string } | null | undefined)?.name || '');
}

let activeWllama: Wllama | null = null;
let currentLoadedGgufUrl: string | null = null;

// Mutex to prevent concurrent init/unload races.
//
// Each acquisition enqueues its OWN resolver; a single overwritten "current"
// resolver slot would release the wrong waiter and deadlock the rest (stuck
// model switch / delete). A FIFO pairs every acquire with exactly one release.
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

// Engine-use marker: while a generation owns the live engine, tearing it down
// (deleting the model, switching to a different model) kills the answer in
// progress — exit() tears the wasm worker and its memory out from under the
// decode loop. Teardown paths therefore wait for the use count to reach zero
// first, bounded so a wedged generation can never make a UI action hang
// forever. No AbortController here on purpose: cancelling the generation is a
// separate concern (abortActiveCpuInference owns that).
let engineUseCount = 0;
const engineIdleWaiters = new Set<() => void>();
let pendingEngineExit: Wllama | null = null;

const ENGINE_IDLE_WAIT_MS = 8000;

function acquireEngineUse(): void {
  engineUseCount += 1;
}

// If a delete timed out waiting for a generation, the engine exit it skipped
// runs here instead — at the exact moment the last generation lets go, and
// always before idle waiters are woken so nobody can be handed an engine that
// is about to be torn down.
function settlePendingEngineExit(): void {
  if (!pendingEngineExit || engineUseCount > 0) return;
  const inst = pendingEngineExit;
  pendingEngineExit = null;
  if (activeWllama === inst) {
    activeWllama = null;
    currentLoadedGgufUrl = null;
  }
  void safeExitWllama(inst);
}

function releaseEngineUse(): void {
  engineUseCount = Math.max(0, engineUseCount - 1);
  if (engineUseCount > 0) return;
  settlePendingEngineExit();
  if (engineIdleWaiters.size > 0) {
    const waiters = Array.from(engineIdleWaiters);
    engineIdleWaiters.clear();
    for (const wake of waiters) wake();
  }
}

// Resolves true once no generation owns the engine (immediately if none does),
// false when the bounded wait expires with one still running.
function waitForEngineIdle(timeoutMs: number = ENGINE_IDLE_WAIT_MS): Promise<boolean> {
  if (engineUseCount === 0) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    let done = false;
    const timer = setTimeout(() => settle(false), timeoutMs);
    const settle = (idle: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      engineIdleWaiters.delete(onIdle);
      resolve(idle);
    };
    const onIdle = () => settle(true);
    engineIdleWaiters.add(onIdle);
  });
}

let cpuInferenceAborted = false;

// Generation-level cancellation controller for the one in-flight chat
// completion. wllama polls its worker for result chunks on the main thread
// and only notices an abort between polls, so handing it a real AbortSignal
// is what makes Stop actually stop: wllama then cancels the request in the
// worker (releasing the slot that occupies the context) instead of the app
// merely ignoring the chunks while the model decodes the rest of the reply
// in the background.
let activeGenerationController: AbortController | null = null;

// No new output for this long during generation means the run is wedged
// (stalled worker, dropped WebGL/WebGPU context, unresponsive wasm thread).
// Prefill of a long prompt on a slow phone can legitimately take minutes,
// so this is deliberately generous: it exists to end a hang, not to be fast.
const CPU_STALL_TIMEOUT_MS = 180000;

export function abortActiveCpuInference(): void {
  cpuInferenceAborted = true;
  const controller = activeGenerationController;
  if (controller && !controller.signal.aborted) {
    try {
      controller.abort();
    } catch (_) {}
  }
}

// Discard the live engine after a stall: a worker that stopped answering may
// still hold a half-run request, and wllama refuses to reload a instance that
// has already loaded once. Clearing the module reference and exiting (bounded
// by safeExitWllama) guarantees the next message starts on a fresh instance
// instead of queuing behind a wedged one.
async function resetCpuEngineAfterStall(): Promise<void> {
  await acquireEngineInitLock();
  try {
    const stale = activeWllama;
    activeWllama = null;
    currentLoadedGgufUrl = null;
    if (stale) await safeExitWllama(stale);
  } finally {
    releaseEngineInitLock();
  }
}

// Cache-status lookup for many CPU models at once. checkCacheStatus() sweeps
// every spec in AVAILABLE_MODELS on mount and on Model Hub open; answering one
// spec at a time boots a throwaway Wllama (a Web Worker + WASM runtime) per
// model — 23 boots, back to back, before the UI settles. One instance answers
// for all of them: getModels() reads the same cache and validate() only
// compares stored metadata (no hashing), so the whole sweep costs a single
// worker boot.
export async function getCachedCpuModelIds(modelIds: string[]): Promise<Set<string>> {
  const cached = new Set<string>();
  const ggufById = new Map<string, string>();
  for (const id of modelIds) {
    const spec = AVAILABLE_MODELS.find((m) => m.id === id);
    if (spec?.ggufUrl) ggufById.set(id, spec.ggufUrl);
  }
  if (ggufById.size === 0) return cached;

  let tempWllama: Wllama | null = null;
  try {
    const { Wllama } = await import('@wllama/wllama/esm/index.js');
    // Throwaway instance for the whole sweep. It must always be exited: a
    // Wllama instance that is never exited stays alive (its message port
    // retains it) and leaks ~tens of MB per call — one leak per model is
    // what OOM-kills low-RAM WebViews. safeExitWllama bounds the exit so a
    // wedged worker cannot hold the sweep open.
    tempWllama = new Wllama({ default: getWllamaWasmUrl() });
    const models = await tempWllama.modelManager.getModels();
    for (const [id, ggufUrl] of ggufById) {
      const found = models.find((m) => m.url === ggufUrl);
      if (found && found.validate() === 'valid') cached.add(id);
    }
  } catch (err) {
    console.warn('CPU (WASM) batch cache check failed:', err);
  } finally {
    if (tempWllama) await safeExitWllama(tempWllama);
  }
  return cached;
}

// Check if a CPU model is cached in the browser's storage (via wllama ModelManager)
export async function isCpuModelCached(modelId: string): Promise<boolean> {
  try {
    const spec = AVAILABLE_MODELS.find((m) => m.id === modelId);
    if (!spec?.ggufUrl) return false;
    const cached = await getCachedCpuModelIds([modelId]);
    return cached.has(modelId);
  } catch (err) {
    console.warn('CPU (WASM) cache check failed:', err);
    return false;
  }
}

/**
 * Bytes of this model already sitting in the browser's OPFS cache, or 0 when
 * nothing is stored. Used to reseed the download progress bar on a retry so a
 * transfer dropped at 80% on a spotty mobile network doesn't restart from 0.
 * Never throws: a missing cache backend just means "start from zero".
 */
export async function getCachedModelBytes(modelId: string): Promise<number> {
  try {
    const spec = AVAILABLE_MODELS.find((m) => m.id === modelId);
    if (!spec?.ggufUrl) return 0;
    const { Wllama } = await import('@wllama/wllama/esm/index.js');
    const tempWllama = new Wllama({ default: getWllamaWasmUrl() });
    try {
      const models = await tempWllama.modelManager.getModels();
      const found = models.find((m) => m.url === spec.ggufUrl);
      if (!found) return 0;
      const name = found.files?.[0]?.name;
      if (!name) return 0;
      const size = await tempWllama.cacheManager.getSize(name);
      return size >= 0 ? size : 0;
    } finally {
      await safeExitWllama(tempWllama);
    }
  } catch (err) {
    console.warn('CPU (WASM) cached-bytes check failed:', err);
    return 0;
  }
}

let cpuDownloadAborted = false;

// Overall wall-clock deadline: a stalled multi-GB CPU weight download must
// never leave the UI stuck in a downloading state forever.
const CPU_DOWNLOAD_TIMEOUT_MS = 1800000; // 30 minutes

export function abortActiveCpuDownloads(): void {
  cpuDownloadAborted = true;
}

// Download CPU model weights only (no inference engine load)
export async function downloadCpuModelWeights(
  modelId: string,
  onProgress?: (report: WasmProgressReport) => void
): Promise<void> {
  cpuDownloadAborted = false;
  const spec = AVAILABLE_MODELS.find((m) => m.id === modelId);
  if (!spec?.ggufUrl) throw new Error(`No GGUF URL configured for model "${modelId}"`);

  // Bytes already sitting in the OPFS cache from an interrupted earlier
  // attempt; seeding progress from it keeps the bar honest on retry instead of
  // snapping back to 0.
  const cachedBytes = await getCachedModelBytes(modelId);

  const { Wllama } = await import('@wllama/wllama/esm/index.js');
  const wasmUrl = getWllamaWasmUrl();
  const tempWllama = new Wllama({ default: wasmUrl });
  let timedOut = false;
  let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
  const deadline = new Promise<never>((resolve) => {
    deadlineTimer = setTimeout(() => {
      timedOut = true;
      resolve(undefined as never);
    }, CPU_DOWNLOAD_TIMEOUT_MS);
  });
  try {
    await Promise.race([
      tempWllama.modelManager.downloadModel(
        { url: spec.ggufUrl },
        {
          progressCallback: ({ loaded, total }: { loaded: number; total: number }) => {
            if (cpuDownloadAborted) {
              throw new Error('Download stopped by user');
            }
            if (onProgress && total > 0) {
              // Report cumulative progress: bytes already in cache plus what
              // this attempt transfers, so a retry doesn't snap the bar back
              // to 0.
              const pct = Math.min(1, (cachedBytes + loaded) / total);
              onProgress({ progress: pct, timeElapsed: 0, text: `Downloading ${spec.name} (CPU weights)...` });
            }
          },
        }
      ),
      deadline,
    ]);
    if (timedOut) {
      cpuDownloadAborted = true;
      throw new Error(`CPU model download timed out after ${Math.round(CPU_DOWNLOAD_TIMEOUT_MS / 1000)}s`);
    }
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer);
    // The download only needs the modelManager; release the WASM worker/runtime
    // so a completed, cancelled, or timed-out download does not leak a Wllama instance.
    // Bounded teardown: if the worker wedges, exit() never settles and this
    // finally would hang a download that has actually finished, leaving the
    // progress UI stuck on a completed transfer.
    await safeExitWllama(tempWllama);
  }
}

// Delete a CPU model from the browser cache
export async function deleteCpuModelFromCache(modelId: string): Promise<void> {
  try {
    const spec = AVAILABLE_MODELS.find((m) => m.id === modelId);
    if (!spec?.ggufUrl) return;

    // Unload active engine if it was this model — but never underneath a
    // generation that is still using it: wait for the engine-use count to
    // settle first (bounded), and if it does not settle in time, defer the
    // exit to the moment the generation finishes instead of killing it.
    if (activeWllama && currentLoadedGgufUrl === spec.ggufUrl) {
      const prev = activeWllama;
      const idle = await waitForEngineIdle();
      if (idle) {
        activeWllama = null;
        currentLoadedGgufUrl = null;
        await safeExitWllama(prev);
      } else if (engineUseCount > 0 && activeWllama === prev) {
        pendingEngineExit = prev;
        console.warn(
          `[Hermes CPU] delete of ${modelId}: generation still running, ` +
            'engine unload deferred until it finishes'
        );
      } else {
        // The generation ended between the wait timing out and here: exit now.
        if (activeWllama === prev) {
          activeWllama = null;
          currentLoadedGgufUrl = null;
        }
        await safeExitWllama(prev);
      }
    }

    const { Wllama } = await import('@wllama/wllama/esm/index.js');
    const wasmUrl = getWllamaWasmUrl();
    const tempWllama = new Wllama({ default: wasmUrl });
    try {
      const models = await tempWllama.modelManager.getModels();
      const found = models.find((m) => m.url === spec.ggufUrl);
      if (found) await found.remove();
    } finally {
      await safeExitWllama(tempWllama);
    }
  } catch (err) {
    console.warn('CPU (WASM) cache deletion failed:', err);
  }
}

// Unload active CPU WASM engine and free RAM immediately
export async function unloadWllamaEngine(): Promise<void> {
  await acquireEngineInitLock();
  try {
    if (activeWllama) {
      const prev = activeWllama;
      // Never exit the worker underneath a generation that is still using it:
      // wait for the engine-use count to settle (bounded), and if it does not,
      // defer the exit to the moment the generation finishes instead of
      // killing the decode mid-reply. Same contract as deleteCpuModelFromCache.
      const idle = await waitForEngineIdle();
      if (idle) {
        activeWllama = null;
        currentLoadedGgufUrl = null;
        // Bounded: this runs while the engine init lock is held, so an exit()
        // that never settles would deadlock every future model load behind it.
        await safeExitWllama(prev);
      } else if (engineUseCount > 0 && activeWllama === prev) {
        pendingEngineExit = prev;
        console.warn(
          '[Hermes CPU] unload deferred: generation still running, ' +
            'engine exit postponed until it finishes'
        );
      } else {
        // The generation ended between the wait timing out and here: exit now.
        if (activeWllama === prev) {
          activeWllama = null;
          currentLoadedGgufUrl = null;
        }
        await safeExitWllama(prev);
      }
    }
  } finally {
    releaseEngineInitLock();
  }
}

// Decode is memory-bandwidth bound on CPU, and the wllama build bundled with
// this app ships llama.cpp's ggml WebGPU backend: passing n_gpu_layers > 0 hands
// the layers to the GPU instead of running them through WASM threads. For the
// small models that fit in GPU-visible memory this is the single biggest
// decode-throughput lever available here, so it is worth using when the device
// offers a WebGPU adapter at all.
//
// The size cap is deliberate. Mobile GPUs (Adreno/Mali/PowerVR) are the
// low-throughput cluster in the LlamaWeb evaluation: they only fit the smallest
// models before memory pressure, and the weights have to live in GPU buffers on
// top of everything else the WebView holds. Models above the cap keep the
// pure-CPU path they have today — the 22-37GB Qwen4 builds are nowhere near
// eligible.
const WEBGPU_OFFLOAD_MAX_MB = 1536;

// wllama only wires WebGPU up when JSPI is available: the ggml backend's
// adapter/device setup goes through WebAssembly.Suspending, and wllama's own
// source warns that WebGPU is disabled where JSPI is missing. Without it the
// load would fail late (after minutes of weight download), so check up front.
function hasJspi(): boolean {
  try {
    return Boolean((WebAssembly as unknown as { Suspending?: unknown }).Suspending);
  } catch (_) {
    return false;
  }
}

async function shouldOffloadToWebGpu(spec: { sizeMB?: number }): Promise<boolean> {
  // The Settings toggle lets a device with a flaky GPU driver opt out without
  // losing the feature everywhere else.
  if (!isWebGpuOffloadEnabled()) return false;
  const sizeMB = spec.sizeMB ?? 0;
  if (!(sizeMB > 0 && sizeMB <= WEBGPU_OFFLOAD_MAX_MB)) return false;
  if (typeof navigator === 'undefined' || !('gpu' in navigator)) return false;
  if (!hasJspi()) return false;
  // navigator.gpu existing does not mean an adapter does: some WebViews expose
  // the API with no usable GPU behind it. Probing here (milliseconds, cached by
  // the browser) avoids attempting a load that would fail after the weights
  // finish downloading.
  try {
    const gpu = (navigator as unknown as { gpu: { requestAdapter: () => Promise<unknown> } }).gpu;
    if (!(await gpu.requestAdapter())) return false;
  } catch (_) {
    return false;
  }
  return true;
}

// Bounded teardown for any Wllama instance being discarded. exit() goes over
// the worker message port and may itself never settle — a half-initialised
// worker after a failed load, or one wedged mid-generation — and every caller
// below waits on it while holding (or before acquiring) the engine lock, so an
// unbounded wait turns one stuck worker into a permanently stuck app. The
// instance is being discarded either way, hence racing instead of cancelling.
async function safeExitWllama(instance: Wllama): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      instance.exit(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 3000);
      }),
    ]);
  } catch (_) {
    // Nothing to recover: the instance is being discarded anyway.
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// Get or initialize a Wllama engine with the given model loaded for inference
async function getOrInitWllamaEngine(
  modelId: string,
  onProgress?: (report: WasmProgressReport) => void
): Promise<Wllama> {
  const spec = AVAILABLE_MODELS.find((m) => m.id === modelId);
  if (!spec?.ggufUrl) throw new Error(`No GGUF URL configured for model "${modelId}"`);

  // Fast path: same model already loaded
  if (activeWllama && currentLoadedGgufUrl === spec.ggufUrl) {
    if (onProgress) onProgress({ progress: 1.0, timeElapsed: 0, text: `${spec.name} ready!` });
    return activeWllama;
  }

  await acquireEngineInitLock();
  try {
    // Re-check after acquiring lock
    if (activeWllama && currentLoadedGgufUrl === spec.ggufUrl) {
      if (onProgress) onProgress({ progress: 1.0, timeElapsed: 0, text: `${spec.name} ready!` });
      return activeWllama;
    }

    const { Wllama } = await import('@wllama/wllama/esm/index.js');

    // Fully exit and release previous engine and memory first — but only once
    // no generation still owns it. A chat generating on the previous model
    // would otherwise have its wasm worker torn down mid-decode. The wait is
    // bounded: if it expires, the model switch is refused rather than killing
    // a healthy reply in progress. The exit itself is bounded too (this runs
    // while the engine init lock is held, so a stuck worker must not hold it).
    if (activeWllama) {
      const idle = await waitForEngineIdle();
      if (!idle) {
        throw new Error(
          'Another reply is still generating on the current model. ' +
            'Wait for it to finish, then send this message again.'
        );
      }
      const prev = activeWllama;
      if (prev) {
        if (pendingEngineExit === prev) pendingEngineExit = null;
        activeWllama = null;
        currentLoadedGgufUrl = null;
        await safeExitWllama(prev);
        await new Promise((r) => setTimeout(r, 60));
      }
    }

    const wasmUrl = getWllamaWasmUrl();

    // Dynamically size the CPU thread pool for the device: every core except
    // one, clamped to 2..8. The previous 75%-capped-at-6 heuristic undershot
    // real hardware — a 6-core phone ran only 4 threads and an 8-core phone
    // only 6 — while prompt prefill, the slowest part of a reply, scales close
    // to linearly with thread count until the cores are saturated. Reserving
    // exactly one core keeps the renderer able to paint chat scrolling while
    // generation runs, and the 8-thread ceiling stops oversized pools from
    // thrashing under big.LITTLE scheduling.
    const mobileThreads = typeof navigator !== 'undefined' && navigator.hardwareConcurrency
      ? Math.max(2, Math.min(8, navigator.hardwareConcurrency - 1))
      : 2;

    // Decide the backend before the capability log so the line reports what the
    // session will actually run on.
    const useWebGpu = await shouldOffloadToWebGpu(spec);

    // Honest capability line for logs: wllama can only start WASM worker
    // threads when the page is cross-origin isolated (SharedArrayBuffer is
    // hidden otherwise) and then silently runs on a single thread. This says
    // which mode the session actually got instead of assuming multi-thread.
    try {
      console.log(
        `[Hermes CPU] ${spec.name}: threads requested=${mobileThreads}, ` +
        `backend=${useWebGpu ? 'webgpu-offload' : 'cpu'} ` +
        `(model ${spec.sizeMB}MB, offload cap ${WEBGPU_OFFLOAD_MAX_MB}MB, ` +
        `webgpuPref=${typeof navigator !== 'undefined' && 'gpu' in navigator}, ` +
        `jspi=${hasJspi()}, offloadPref=${isWebGpuOffloadEnabled()}), ` +
        `crossOriginIsolated=${typeof window !== 'undefined' ? window.crossOriginIsolated : 'n/a'}, ` +
        `SharedArrayBuffer=${typeof SharedArrayBuffer}`
      );
    } catch (_) {}

    const nCtx = Math.min(spec.contextWindow || 2048, 2048);

    if (onProgress) onProgress({ progress: 0.1, timeElapsed: 0, text: `Initializing CPU runtime for ${spec.name}...` });

    // Create the wllama instance with allowOffline to prefer cached weights
    const wllama = new Wllama(
      { default: wasmUrl },
      {
        allowOffline: true,
      }
    );

    // Fast check if model weights already exist in local browser cache
    let isCached = false;
    try {
      const cachedModels = await wllama.modelManager.getModels();
      const existing = cachedModels.find((m) => m.url === spec.ggufUrl);
      isCached = Boolean(existing && existing.validate() === 'valid');
    } catch (_) {}

    if (onProgress) {
      onProgress({
        progress: isCached ? 0.35 : 0.15,
        timeElapsed: 0,
        text: isCached ? `Loading ${spec.name} from fast local cache...` : `Fetching ${spec.name} weights...`,
      });
    }

    // Use loadModelFromUrl with useCache: true so cached models load instantly from disk/IndexedDB
    //
    // Built as a function of the layer count so the GPU attempt and the CPU
    // fallback below share one definition of the load parameters — the two runs
    // must differ only in where the layers execute.
    const loadParams = (
      gpuLayers: number
    ): LoadModelParams & DownloadOptions & { useCache?: boolean } => ({
      n_ctx: nCtx,
      // Prompt prefill runs in batches; a full-width batch (up to the whole
      // context) processes a long prompt in fewer passes than the engine's
      // smaller default, which is where most of the waiting happens.
      n_batch: nCtx,
      // n_batch is the logical batch and is already full width (see above);
      // n_ubatch is the physical pass size llama.cpp actually runs through
      // the weights. Left unset it stays at the default 512, so every prompt
      // is chopped into 512-token passes. Doubling it on the pure-CPU path
      // halves the number of passes per prompt at the cost of a larger
      // activation buffer. The WebGPU path keeps the conservative default so
      // its GPU buffers do not grow. Reasoned from llama.cpp batching, not
      // benchmarked.
      n_ubatch: gpuLayers > 0 ? 512 : 1024,
      n_threads: mobileThreads,
      // 0 keeps the pure-CPU path (and makes wllama stub navigator.gpu inside
      // the worker so llama.cpp never probes it). 99999 hands every layer to
      // the ggml WebGPU backend compiled into this wllama build; llama.cpp
      // clamps it to the model's real layer count.
      n_gpu_layers: gpuLayers,
      // q8_0 KV cache: roughly half the memory traffic of the f16 default
      // during attention, with no meaningful quality cost. Bigger context in
      // less RAM, and decode (token-by-token speed) is bandwidth-bound on
      // CPU, so this is the cheapest real speedup available here.
      cache_type_k: 'q8_0',
      cache_type_v: 'q8_0',
      // Flash attention reads the KV cache with fused kernels instead of
      // materialising the full attention matrix, which is what makes the
      // q8_0 KV cache above legal (llama.cpp refuses a quantized V cache
      // without it). Decode is bandwidth-bound on CPU, so this is a real
      // per-token win, and if a backend ever lacks the kernel llama.cpp
      // logs a warning and falls back rather than failing the load.
      flash_attn: true,
      useCache: true,
      progressCallback: ({ loaded, total }: { loaded: number; total: number }) => {
        if (onProgress && total > 0) {
          const pct = loaded / total;
          onProgress({
            progress: 0.15 + pct * 0.8,
            timeElapsed: 0,
            text: pct < 1
              ? `Downloading ${spec.name} (${Math.round(pct * 100)}%)...`
              : `Parsing & mounting ${spec.name} weights...`,
          });
        }
      },
    });

    let loadedWllama = wllama;
    try {
      await wllama.loadModelFromUrl({ url: spec.ggufUrl }, loadParams(useWebGpu ? 99999 : 0));
    } catch (err) {
      if (!useWebGpu) {
        // A failed CPU load used to throw straight out and leave this worker
        // alive: it keeps its message port and tens of MB of WASM memory for
        // the rest of the session, so repeated failed loads piled up until the
        // WebView was OOM-killed.
        await safeExitWllama(wllama);
        throw err;
      }
      // The GPU load refused (no adapter in the worker, driver error, shader
      // compile failure). That must never cost the user their request: drop to
      // the pure-CPU path on a fresh instance, because a partially initialised
      // worker cannot be reloaded — loadModel() refuses a second run.
      console.warn(`[Hermes CPU] ${spec.name}: WebGPU offload failed, restarting on CPU:`, err);
      if (onProgress) {
        onProgress({ progress: 0.2, timeElapsed: 0, text: `GPU offload unavailable — restarting ${spec.name} on CPU...` });
      }
      await safeExitWllama(wllama);
      const cpuWllama = new Wllama(
        { default: wasmUrl },
        {
          allowOffline: true,
        }
      );
      // Point at the CPU instance before loading it: if this load fails, the
      // guard below has to exit the CPU worker, not the GPU one just exited.
      loadedWllama = cpuWllama;
      try {
        await cpuWllama.loadModelFromUrl({ url: spec.ggufUrl }, loadParams(0));
      } catch (cpuErr) {
        await safeExitWllama(cpuWllama);
        throw cpuErr;
      }
    }

    if (onProgress) onProgress({ progress: 1.0, timeElapsed: 0, text: `${spec.name} ready!` });

    activeWllama = loadedWllama;
    currentLoadedGgufUrl = spec.ggufUrl;
    return loadedWllama;
  } finally {
    releaseEngineInitLock();
  }
}

// Honest on-device knowledge search for embedding-model queries.
//
// The old version of this path fabricated a phone file index (hardcoded
// VID_/IMG_/PDF names that were never on the device), invented 768-d
// "cosine similarity" scores, and streamed them as if a model had scanned
// the user's storage - while never running the embedding model at all.
//
// This version searches the one real corpus the app actually has: the
// documents the user ingested in the File Search studio's knowledge base
// (persisted locally, shared via utils/knowledgeBase). Ranking is a
// deterministic term-overlap score, and the response says exactly that:
// nothing pretends to be an embedding computation or a storage scan.
function searchKnowledgeBaseResponse(userQuery: string, modelName: string): string {
  const docs = loadKnowledgeDocs();
  const header =
    `📚 **Local Knowledge Base Search**\n\n` +
    `Searched **${docs.length}** document${docs.length === 1 ? '' : 's'} ingested in your File Search knowledge base` +
    (userQuery.trim() ? ` for: *"${userQuery}"*.\n` : '.\n');

  if (!userQuery.trim()) {
    return (
      header +
      `\nAsk a question with some keywords and I will rank your ingested documents against it. ` +
      `(Deterministic keyword ranking - ${modelName} weights are not run for this search.)`
    );
  }

  const terms = Array.from(new Set(userQuery.toLowerCase().split(/\s+/).filter((t) => t.length > 2)));

  const scored = docs
    .map((doc) => {
      const titleLower = doc.title.toLowerCase();
      const contentLower = doc.content.toLowerCase();
      const matched: string[] = [];
      let score = 0;
      for (const term of terms) {
        const inTitle = titleLower.includes(term);
        const inContent = contentLower.includes(term);
        if (!inTitle && !inContent) continue;
        matched.push(term);
        score += (inTitle ? 2 : 0) + (inContent ? 1 : 0);
        if (inContent) {
          // A doc that mentions a term several times outranks one that
          // mentions it once; cap the bonus so one spammy doc cannot dominate.
          const occurrences = contentLower.split(term).length - 1;
          if (occurrences > 1) score += Math.min(occurrences - 1, 3);
        }
      }
      return { doc, matched, score };
    })
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score);

  if (scored.length === 0) {
    return (
      header +
      `\nNo ingested document matched any keyword of the query. Ingest more text in the ` +
      `**File Search → Knowledge Base** tab and ask again.`
    );
  }

  let body = '';
  scored.slice(0, 3).forEach(({ doc, matched, score }, idx) => {
    // Best excerpt: the first content line containing a matched term.
    const excerptLine =
      doc.content.split('\n').find((line) => matched.some((t) => line.toLowerCase().includes(t))) ||
      doc.content.split('\n')[0] ||
      '';
    const trimmed = excerptLine.length > 240 ? excerptLine.slice(0, 240) + '…' : excerptLine;
    body +=
      `\n### ${idx + 1}. ${doc.title}\n` +
      `- **Category**: ${doc.category} • **Updated**: ${doc.lastUpdated}\n` +
      `- **Matched keywords**: ${matched.map((t) => `\`${t}\``).join(', ')} (match score ${score})\n` +
      `> ${trimmed}\n`;
  });

  return (
    header +
    body +
    `\n*(Deterministic keyword ranking over your locally stored documents - ${modelName} weights are not run for this search; no phone storage scan and no vector embeddings are involved.)*`
  );
}

export async function callCpuLLMInference({
  messages,
  modelId,
  systemPrompt,
  temperature = 0.7,
  maxTokens = 512,
  onProgress,
  onStreamChunk,
  signal,
}: {
  messages: { role: string; content: string }[];
  modelId: string;
  systemPrompt: string;
  temperature?: number;
  maxTokens?: number;
  onProgress?: (text: string, pct: number) => void;
  onStreamChunk: (chunk: string) => void;
  signal?: AbortSignal;
}): Promise<string> {
  const spec = AVAILABLE_MODELS.find((m) => m.id === modelId);
  cpuInferenceAborted = false;

  const generationAbort = new AbortController();
  activeGenerationController = generationAbort;
  let stallTriggered = false;
  let stallTimer: ReturnType<typeof setTimeout> | null = null;
  // Set only once the engine is actually in hand (after getOrInitWllamaEngine
  // returns): the marker must not count this call itself while it is still
  // waiting inside the init path for the previous generation to finish, or the
  // wait would be waiting on its own release.
  let engineUseHeld = false;

  // Armed once generation starts and re-armed on every received chunk, so the
  // clock always measures "time since the model last produced something".
  const armStallWatchdog = () => {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      stallTriggered = true;
      try {
        generationAbort.abort();
      } catch (_) {}
    }, CPU_STALL_TIMEOUT_MS);
  };
  const relayExternalAbort = () => {
    try {
      generationAbort.abort();
    } catch (_) {}
  };
  if (signal) {
    if (signal.aborted) relayExternalAbort();
    else signal.addEventListener('abort', relayExternalAbort, { once: true });
  }

  try {
    // Knowledge-search requests (embedding models) never touch the LLM
    // weights: answer them from the real, locally ingested knowledge base
    // before any engine load. The old path downloaded and mounted the GGUF
    // weights first - hundreds of MB and long startup - and then never used
    // them, because its "search" was a hardcoded fake file list.
    if (spec?.category === 'embedding' || modelId.includes('embeddinggemma')) {
      if (onProgress) onProgress('Searching the local knowledge base...', 30);
      const userQuery = messages[messages.length - 1]?.content || '';
      const resultText = searchKnowledgeBaseResponse(userQuery, spec?.name || modelId);
      if (cpuInferenceAborted) throw new Error('Task stopped by user');
      onStreamChunk(resultText);
      return resultText;
    }

    if (onProgress) onProgress('Loading model weights into memory...', 10);

    const wllama = await getOrInitWllamaEngine(modelId, (report) => {
      if (cpuInferenceAborted) return;
      if (onProgress) onProgress(report.text, Math.max(10, Math.round(report.progress * 100)));
    });

    if (cpuInferenceAborted) throw new Error('Task stopped by user');

    // From here until the finally below, this generation owns the engine:
    // deletes and model switches must settle before they may exit() it.
    acquireEngineUse();
    engineUseHeld = true;

    // Customize system prompt with each model's primary specialty
    let effectiveSystemPrompt = systemPrompt;
    if (spec?.id === 'minicpm-v-1b-cpu') {
      effectiveSystemPrompt = `${systemPrompt}\n[Role Specialization]: You are MiniCPM-V 4.7, an edge vision & multimodal intelligence. Excel at parsing visual details, OCR text extraction, photos, and camera scenes.`;
    } else if (spec?.id === 'qwen2.5-1.5b-cpu') {
      effectiveSystemPrompt = `${systemPrompt}\n[Role Specialization]: You are Qwen 2.5 1.5B, specialized in complex algorithms, code generation, mathematical analysis, and structured outputs.`;
    } else if (spec?.id === 'qwen2.5-0.5b-cpu') {
      effectiveSystemPrompt = `${systemPrompt}\n[Role Specialization]: You are Qwen 2.5 0.5B, ultra-fast concise mobile assistant. Deliver rapid, accurate, high-efficiency answers.`;
    } else if (spec?.id === 'gemma-2-2b-cpu') {
      effectiveSystemPrompt = `${systemPrompt}\n[Role Specialization]: You are Google Gemma 2, specialized in articulate writing, nuanced logic, factual synthesis, and creative explanations.`;
    }

    // Keep the prompt inside the window this engine actually runs with
    // (n_ctx = min(contextWindow, 2048), see getOrInitWllamaEngine). Without
    // this, a long chat pushes prefill past the window: time-to-first-token
    // grows with history and an oversized prompt can be rejected outright.
    // The newest message is always kept (it is the question being asked).
    const nCtx = Math.min(spec?.contextWindow || 2048, 2048);
    const { messages: budgetedMessages, droppedTurns, truncated } =
      trimMessagesForContext(messages, {
        systemPrompt: effectiveSystemPrompt,
        contextWindow: nCtx,
        maxTokens,
      });
    if (droppedTurns > 0 || truncated) {
      console.info(
        `[Hermes CPU] prompt trimmed to fit ${nCtx}-token window: ` +
          `${droppedTurns} oldest turn(s) dropped${truncated ? ', newest message truncated' : ''}`
      );
    }

    // Build messages in the format wllama expects
    const formattedMessages = [
      { role: 'system' as const, content: effectiveSystemPrompt },
      ...budgetedMessages.map((m) => ({
        role: (m.role === 'user' ? 'user' : 'assistant') as 'user' | 'assistant',
        content: m.content,
      })),
    ];
    let fullGenerated = '';

    // Arm the watchdog only now: model download/mount above can legitimately
    // take many minutes and reports its own progress, while this window covers
    // prefill + decode, where "no output at all" is a genuine fault.
    armStallWatchdog();

    // Use createChatCompletion with stream:true and onData callback for true streaming
    const completion = wllama.createChatCompletion({
      messages: formattedMessages,
      stream: true,
      // Reuse what the engine already computed. Every turn used to re-prefill
      // the entire conversation (system prompt + all earlier turns) before the
      // first new token, and that prefill is the slowest part of a reply - it
      // grows with every message. The server layer bundled in this wllama build
      // matches the longest prefix it already has in the KV cache and only
      // computes the tokens after it, so a multi-turn chat prefills just the new
      // message. When nothing matches (history edited, cache cleared) it falls
      // back to a full prefill, so this can only ever save work.
      cache_prompt: true,
      temperature,
      max_tokens: maxTokens,
      // Real cancellation: wllama checks this between result polls and then
      // cancels the request inside the worker, freeing the slot instead of
      // letting the model finish an answer the user already abandoned.
      abortSignal: generationAbort.signal,
      onData: (chunk) => {
        if (cpuInferenceAborted || generationAbort.signal.aborted) return;
        armStallWatchdog();
        const delta = chunk.choices?.[0]?.delta?.content || '';
        if (delta) {
          fullGenerated += delta;
          onStreamChunk(fullGenerated);
        }
      },
    });
    // If this run gives up first (Stop or watchdog), the wllama promise can
    // settle later or never; attach a handler so that outcome can never reach
    // the console as an unhandled rejection.
    completion.catch(() => {});

    // Race the generation against our own cancellation so the chat always
    // settles promptly: a wedged worker must not pin the UI on a promise that
    // never resolves, which is exactly what happens today.
    const cancellation = new Promise<never>((_, reject) => {
      const fail = () => reject(new Error('CPU generation cancelled'));
      if (generationAbort.signal.aborted) fail();
      else generationAbort.signal.addEventListener('abort', fail, { once: true });
    });
    await Promise.race([completion, cancellation]);

    // wllama can resolve normally after a user stop (the onData handler just
    // stops emitting). Without this check the caller would treat the aborted
    // generation as a completed one and overwrite the stopped notice.
    if (cpuInferenceAborted || signal?.aborted || generationAbort.signal.aborted) {
      throw new Error('Task stopped by user');
    }

    return fullGenerated;
  } catch (err: unknown) {
    // The watchdog fired: report it as the fault it is (never as a user stop,
    // which would hide the failure) and drop the unresponsive engine first so
    // the retry runs on a clean instance instead of queuing behind a stuck one.
    if (stallTriggered && !cpuInferenceAborted && !signal?.aborted) {
      console.warn(`[Hermes CPU] ${spec?.name || modelId}: generation stalled, resetting engine:`, err);
      try {
        await resetCpuEngineAfterStall();
      } catch (_) {}
      throw new Error(
        `The model stopped responding: no new output for ${Math.round(CPU_STALL_TIMEOUT_MS / 1000)} seconds. ` +
        `The model was reset automatically - send your message again.`
      );
    }
    if (cpuInferenceAborted || errorName(err) === 'AbortError' || errorName(err) === 'WllamaAbortError') {
      throw new Error('Task stopped by user');
    }
    console.error('CPU (WASM) inference error:', err);
    const errorMsg = errorText(err);
    const errorDisplay = `⚠️ **CPU (WASM) Inference Error**\n\n` +
      `Unable to run local CPU model **${spec?.name || modelId}**:\n` +
      `> \`${errorMsg}\`\n\n` +
      `**Diagnostic**: This model runs on pure CPU via WebAssembly and never touches WebGPU. ` +
      `If the model failed to load, it may need to be re-downloaded — try deleting and re-downloading it in the Model Hub.`;
    onStreamChunk(errorDisplay);
    return errorDisplay;
  } finally {
    if (stallTimer) clearTimeout(stallTimer);
    if (signal) signal.removeEventListener('abort', relayExternalAbort);
    if (activeGenerationController === generationAbort) activeGenerationController = null;
    // Release last: wake any delete/model-switch waiting on the engine only
    // after this call has fully let go of it (this also settles a deferred
    // engine exit before those waiters run).
    if (engineUseHeld) releaseEngineUse();
  }
}
