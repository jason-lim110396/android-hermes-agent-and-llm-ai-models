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

export async function runRuntimeSmokeChecks(): Promise<SmokeCheckResult> {
  const checks: { name: string; ok: boolean; detail: string }[] = [];

  const hasWebGpu = typeof navigator !== 'undefined' && 'gpu' in navigator;
  checks.push({ name: 'WebGPU', ok: hasWebGpu, detail: hasWebGpu ? 'Available' : 'Missing (CPU fallback)' });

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
