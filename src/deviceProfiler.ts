export interface DeviceHardwareProfile {
  estimatedRamGB: number;
  cpuCores: number;
  hasWebGpu: boolean;
  webGpuUnavailableReason: string | null;
  webviewVersion: string | null;
  gpuRenderer: string;
  storageEstimateGB: {
    /** False when navigator.storage.estimate() could not provide a reading. */
    measured: boolean;
    quota: number;
    usage: number;
    available: number;
  };
  deviceTier: 'ultra-light' | 'standard' | 'flagship';
  recommendedModelId: string;
  isMobileDevice: boolean;
  thermalStateSafe: boolean;
}

export async function profileMobileHardware(): Promise<DeviceHardwareProfile> {
  let ram = 4; // safe default fallback
  if (typeof navigator !== 'undefined' && 'deviceMemory' in navigator) {
    ram = (navigator as unknown as { deviceMemory: number }).deviceMemory || 4;
  }

  const cores = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 4 : 4;
  const isMobile = typeof navigator !== 'undefined' ? /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent) : true;

  // Check WebGPU & WebGL Renderer
  let hasWebGpu = false;
  let webGpuUnavailableReason: string | null = null;
  let gpuRenderer = 'Standard Mobile Adreno/Mali GPU';

  if (typeof navigator !== 'undefined' && 'gpu' in navigator) {
    try {
      const adapter = await (navigator as unknown as { gpu: { requestAdapter: () => Promise<unknown> } }).gpu.requestAdapter();
      if (adapter) {
        hasWebGpu = true;
      } else {
        webGpuUnavailableReason = 'navigator.gpu.requestAdapter() resolved to null — the WebView reports a WebGPU API surface but no compatible GPU adapter was found.';
      }
    } catch (err) {
      hasWebGpu = false;
      webGpuUnavailableReason = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    }
  } else {
    webGpuUnavailableReason = 'navigator.gpu is undefined — this WebView build has no WebGPU API at all (needs a newer Android System WebView).';
  }

  // Extract the Chromium/WebView build number from the UA string (e.g. "...Chrome/131.0.6778.200...")
  // so users know exactly which WebView version they need to update to.
  let webviewVersion: string | null = null;
  if (typeof navigator !== 'undefined') {
    const match = navigator.userAgent.match(/Chrome\/([\d.]+)/);
    if (match) webviewVersion = match[1];
  }

  if (typeof document !== 'undefined') {
    try {
      const canvas = document.createElement('canvas');
      const gl = canvas.getContext('webgl') || canvas.getContext('experimental-webgl');
      if (gl) {
        const debugInfo = (gl as WebGLRenderingContext).getExtension('WEBGL_debug_renderer_info');
        if (debugInfo) {
          gpuRenderer = (gl as WebGLRenderingContext).getParameter(debugInfo.UNMASKED_RENDERER_WEBGL) || gpuRenderer;
        }
      }
    } catch (_) {}
  }

  // Storage estimation
  let quota = 0;
  let usage = 0;
  let storageMeasured = false;
  if (typeof navigator !== 'undefined' && navigator.storage && navigator.storage.estimate) {
    try {
      const est = await navigator.storage.estimate();
      const validQuota = typeof est.quota === 'number' && Number.isFinite(est.quota) && est.quota >= 0;
      const validUsage = typeof est.usage === 'number' && Number.isFinite(est.usage) && est.usage >= 0;
      if (validQuota) quota = Math.round((est.quota as number) / (1024 * 1024 * 1024) * 10) / 10;
      if (validUsage) usage = Math.round((est.usage as number) / (1024 * 1024 * 1024) * 10) / 10;
      storageMeasured = validQuota && validUsage;
    } catch (_) {}
  }

  const available = storageMeasured ? Math.max(0, Math.round((quota - usage) * 10) / 10) : 0;

  // Determine Mobile Tier & Best Model
  let deviceTier: DeviceHardwareProfile['deviceTier'] = 'standard';
  let recommendedModelId = 'qwen2.5-0.5b-cpu';

  if (ram <= 3 || cores <= 4) {
    deviceTier = 'ultra-light';
    recommendedModelId = 'qwen2.5-0.5b-cpu';
  } else if (ram >= 8 && (hasWebGpu || cores >= 8)) {
    deviceTier = 'flagship';
    recommendedModelId = 'qwen2.5-1.5b-cpu';
  } else {
    deviceTier = 'standard';
    recommendedModelId = 'qwen2.5-0.5b-cpu';
  }

  if (!hasWebGpu) {
    recommendedModelId = ram <= 2 ? 'smollm-360m-cpu' : 'qwen2.5-0.5b-cpu';
  } else if (ram < 6 || cores < 8) {
    // For mid-range or budget Android phones, default to 100% reliable universal CPU model to prevent GPU driver crashes
    recommendedModelId = 'qwen2.5-0.5b-cpu';
  }

  return {
    estimatedRamGB: ram,
    cpuCores: cores,
    hasWebGpu,
    webGpuUnavailableReason: hasWebGpu ? null : webGpuUnavailableReason,
    webviewVersion,
    gpuRenderer,
    storageEstimateGB: {
      measured: storageMeasured,
      quota,
      usage,
      available,
    },
    deviceTier,
    recommendedModelId,
    isMobileDevice: isMobile,
    thermalStateSafe: true,
  };
}
