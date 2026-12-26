// Version of the build that is actually running.
//
// Three places used to claim a version independently: `package.json`, the
// Android `versionName` and a hardcoded string in the Settings footer. The
// device showed 1.1.0 in system settings while the app claimed 1.2.0. Inside
// the APK the native App plugin reports the installed `versionName`, so the
// About line follows whatever APK is really installed; this constant is only
// the fallback for a desktop preview, where no native version exists.

import { App as CapApp } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';

/** Keep in step with `versionName` in android/app/build.gradle. */
export const APP_VERSION_FALLBACK = '1.2.0';

let cachedVersion: string | null = null;

/**
 * Version string for display. Never rejects: a missing plugin or a bridge
 * that is not up yet must not break the screen that shows it.
 */
export async function getInstalledAppVersion(): Promise<string> {
  if (cachedVersion) return cachedVersion;
  if (Capacitor.isNativePlatform()) {
    try {
      const info = await CapApp.getInfo();
      const version = typeof info?.version === 'string' ? info.version.trim() : '';
      if (version) {
        cachedVersion = version;
        return cachedVersion;
      }
    } catch {
      // Plugin unavailable: fall through to the static fallback.
    }
  }
  return APP_VERSION_FALLBACK;
}
