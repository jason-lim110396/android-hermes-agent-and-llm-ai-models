// Lightweight stability guard for mobile runtime.
import { navigatorExtras } from '@/utils/browserGlobals';
export function isLowMemoryDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  const mem = navigatorExtras().deviceMemory;
  return typeof mem === 'number' && mem <= 4;
}

export function shouldThrottleInference(): boolean {
  return isLowMemoryDevice();
}
