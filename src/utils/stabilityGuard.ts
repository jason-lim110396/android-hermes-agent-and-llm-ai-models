// Lightweight stability guard for mobile runtime.
import { navigatorExtras } from '@/utils/browserGlobals';
import { isValidDeviceMemory } from '@/utils/memoryGuard';

export function isLowMemoryDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  const mem = navigatorExtras().deviceMemory;
  return isValidDeviceMemory(mem) && mem <= 4;
}

export function shouldThrottleInference(): boolean {
  return isLowMemoryDevice();
}
