// Runtime inference preferences the engines read directly.
//
// The store owns the UI-facing state for these flags; this module holds the
// value the inference code actually consults. Keeping the value here (instead
// of reading the store from the engines) avoids a circular import: appStore
// already imports the engines, so an engine importing appStore back would
// create a cycle. Store actions push their value into this module on change.

let webGpuOffloadEnabled = true;

export function setWebGpuOffloadEnabled(enabled: boolean): void {
  webGpuOffloadEnabled = enabled;
}

export function isWebGpuOffloadEnabled(): boolean {
  return webGpuOffloadEnabled;
}
