// Non-standard browser APIs that Chromium and Android WebView builds expose.
//
// TypeScript's DOM lib only covers the standard surface, so these helpers
// replace the `as any` casts that used to be scattered across the guards.

export interface NetworkInformationLike {
  effectiveType?: string;
  rtt?: number;
  downlink?: number;
  saveData?: boolean;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
}

export interface BatteryManagerLike {
  level: number;
  charging: boolean;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
}

export interface NavigatorWithExtras {
  onLine?: boolean;
  /** Chromium device memory hint, in GB. */
  deviceMemory?: number;
  connection?: NetworkInformationLike;
  wakeLock?: { request(type: 'screen'): Promise<WakeLockSentinel> };
  getBattery?: () => Promise<BatteryManagerLike>;
}

export interface PerformanceWithMemory extends Performance {
  memory?: {
    usedJSHeapSize: number;
    totalJSHeapSize: number;
    jsHeapSizeLimit: number;
  };
}

export interface WindowWithGc extends Window {
  /** Only present when Chromium runs with --expose-gc. */
  gc?: () => void;
}

export function navigatorExtras(): NavigatorWithExtras {
  return navigator as unknown as NavigatorWithExtras;
}

export function performanceWithMemory(): PerformanceWithMemory {
  return window.performance as unknown as PerformanceWithMemory;
}

export function windowWithGc(): WindowWithGc {
  return window as unknown as WindowWithGc;
}
