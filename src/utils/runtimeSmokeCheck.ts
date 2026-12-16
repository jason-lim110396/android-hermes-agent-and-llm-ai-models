// Lightweight runtime smoke checks for production readiness on mobile.
export interface SmokeCheckResult {
  ok: boolean;
  checks: { name: string; ok: boolean; detail: string }[];
}

// A fetch with no deadline can hang the whole check on a blocked or slow
// mobile network. Abort after the timeout so a single dead endpoint never
// stalls the startup smoke suite.
async function fetchWithTimeout(url: string, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { mode: 'no-cors', cache: 'no-store', signal: controller.signal });
  } finally {
    clearTimeout(timeoutId);
  }
}

interface WebGpuLike {
  requestAdapter?: () => Promise<unknown | null>;
}

async function probeGpuAdapter(gpu: WebGpuLike, timeoutMs: number): Promise<'available' | 'no-adapter' | 'timeout' | 'error'> {
  if (typeof gpu.requestAdapter !== 'function') return 'error';
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<'timeout'>((resolve) => {
    timeoutId = setTimeout(() => resolve('timeout'), timeoutMs);
  });
  try {
    return await Promise.race([
      gpu.requestAdapter().then((adapter) => (adapter ? 'available' : 'no-adapter')),
      timeout,
    ]);
  } catch (_) {
    return 'error';
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

export async function runRuntimeSmokeChecks(): Promise<SmokeCheckResult> {
  const checks: { name: string; ok: boolean; detail: string }[] = [];

  let hasWebGpu = false;
  let webGpuDetail = 'Missing (CPU fallback)';
  if (typeof navigator !== 'undefined' && 'gpu' in navigator) {
    const gpu = (navigator as Navigator & { gpu?: WebGpuLike }).gpu;
    if (gpu) {
      const adapter = await probeGpuAdapter(gpu, 4000);
      if (adapter === 'available') {
        hasWebGpu = true;
        webGpuDetail = 'Available (adapter acquired)';
      } else if (adapter === 'no-adapter') {
        webGpuDetail = 'No compatible GPU adapter (CPU fallback)';
      } else if (adapter === 'timeout') {
        webGpuDetail = 'Adapter probe timed out (CPU fallback)';
      } else {
        webGpuDetail = 'Adapter request failed (CPU fallback)';
      }
    } else {
      webGpuDetail = 'Incomplete API surface (CPU fallback)';
    }
  }
  checks.push({ name: 'WebGPU', ok: hasWebGpu, detail: webGpuDetail });

  const hasIndexedDb = typeof indexedDB !== 'undefined';
  checks.push({ name: 'IndexedDB', ok: hasIndexedDb, detail: hasIndexedDb ? 'Available' : 'Missing' });

  let fetchOk = false;
  try {
    await fetchWithTimeout('https://1.1.1.1/cdn-cgi/trace', 8000);
    fetchOk = true;
  } catch (_) {
    fetchOk = false;
  }
  checks.push({ name: 'Network Fetch', ok: fetchOk, detail: fetchOk ? 'OK' : 'Offline or blocked' });

  const ok = checks.every((c) => c.ok);
  return { ok, checks };
}
