// Health of the native engines the web layer never sees.
//
// Speech input, spoken replies and text scanning all sit behind Capacitor
// plugins, because Android System WebView ships none of the web APIs they
// stand in for. When a user reports "voice does nothing" or "scanning never
// starts", the useful question is which of those three engines is actually
// missing, unbound or denied on the device - not whether the JavaScript
// looked right. This probes the real plugins so the app can answer it.

import { Capacitor, registerPlugin } from '@capacitor/core';

export type EngineId = 'stt' | 'tts' | 'ocr';

export type EngineStatus = 'ok' | 'degraded' | 'unavailable' | 'unsupported' | 'error';

export interface EngineHealth {
  id: EngineId;
  label: string;
  status: EngineStatus;
  /** One human-readable line: what the phone really has, or why it failed. */
  detail: string;
  /** Service or model identifier reported by the plugin, when there is one. */
  engine?: string;
}

interface SttProbe {
  available: boolean;
  engine?: string;
  service?: string;
  reason?: string;
}

interface TtsProbe {
  available: boolean;
  initializing?: boolean;
  reason?: string;
}

interface OcrProbe {
  available: boolean;
  engine?: string;
  reason?: string;
  message?: string;
}

interface SttPlugin {
  isAvailable(): Promise<SttProbe>;
}

interface TtsPlugin {
  isAvailable(): Promise<TtsProbe>;
}

interface OcrPlugin {
  isAvailable(): Promise<OcrProbe>;
}

const LABELS: Record<EngineId, string> = {
  stt: 'Speech to text (voice input)',
  tts: 'Text to speech (spoken replies)',
  ocr: 'Text recognition (scan a photo)',
};

const NATIVE_ONLY =
  'Runs inside the Android APK. Open Hermes on the phone to check this engine.';

const PLUGIN_MISSING = 'The native plugin is not part of this build.';

/** The engine binds lazily and the native side allows 6s before it gives up. */
const TTS_POLL_MS = 700;
const TTS_POLL_ATTEMPTS = 10;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pluginFor<T>(name: string): T | null {
  try {
    if (!Capacitor.isNativePlatform()) return null;
    return registerPlugin<T>(name);
  } catch {
    return null;
  }
}

function health(id: EngineId, status: EngineStatus, detail: string, engine?: string): EngineHealth {
  return { id, label: LABELS[id], status, detail, ...(engine ? { engine } : {}) };
}

function sttDetail(reason: string | undefined, service: string | undefined): string {
  if (service) return `Recognition service installed (${service}).`;
  switch (reason) {
    case 'no_recognizer':
      return 'No speech recognition service is installed on this device, so voice input cannot transcribe anything.';
    default:
      return 'Speech recognition reported no usable service on this device.';
  }
}

function ttsDetail(reason: string | undefined): string {
  switch (reason) {
    case 'engine_unavailable':
    case 'engine_timeout':
      return 'No working Android speech engine bound. Install or enable a text-to-speech voice in system settings.';
    default:
      return 'The Android speech engine did not become ready.';
  }
}

async function probeStt(): Promise<EngineHealth> {
  const plugin = pluginFor<SttPlugin>('HermesSTT');
  if (!plugin) return health('stt', 'unsupported', PLUGIN_MISSING);
  try {
    const result = await plugin.isAvailable();
    if (result?.available) {
      return health('stt', 'ok', sttDetail(undefined, result.service), result.service || result.engine);
    }
    return health('stt', 'unavailable', sttDetail(result?.reason, undefined), result?.reason);
  } catch (error) {
    return health('stt', 'error', `The speech engine check failed: ${messageOf(error)}`);
  }
}

/**
 * The TTS engine binds on first use, so an early probe legitimately answers
 * "initialising". Poll until it settles instead of reporting a false failure.
 */
async function probeTts(): Promise<EngineHealth> {
  const plugin = pluginFor<TtsPlugin>('HermesTTS');
  if (!plugin) return health('tts', 'unsupported', PLUGIN_MISSING);
  try {
    let last: TtsProbe | null = null;
    for (let attempt = 0; attempt < TTS_POLL_ATTEMPTS; attempt++) {
      last = await plugin.isAvailable();
      if (last?.available) {
        return health('tts', 'ok', 'Android speech engine bound and ready to speak.', last.reason || 'android.speech.tts');
      }
      // A settled failure will not change on the next poll; only an engine
      // that is still binding is worth waiting for.
      if (last && !last.initializing) break;
      await sleep(TTS_POLL_MS);
    }
    if (last?.available) {
      return health('tts', 'ok', 'Android speech engine bound and ready to speak.');
    }
    return health('tts', 'unavailable', ttsDetail(last?.reason), last?.reason);
  } catch (error) {
    return health('tts', 'error', `The speech engine check failed: ${messageOf(error)}`);
  }
}

async function probeOcr(): Promise<EngineHealth> {
  const plugin = pluginFor<OcrPlugin>('HermesOCR');
  if (!plugin) return health('ocr', 'unsupported', PLUGIN_MISSING);
  try {
    const result = await plugin.isAvailable();
    if (result?.available) {
      return health(
        'ocr',
        'ok',
        'Bundled ML Kit recognizers ready (Latin and CJK), running on-device.',
        result.engine || 'mlkit'
      );
    }
    return health(
      'ocr',
      'unavailable',
      result?.message || 'Text recognition models could not be loaded on this device.',
      result?.reason
    );
  } catch (error) {
    return health('ocr', 'error', `The text recognition check failed: ${messageOf(error)}`);
  }
}

function messageOf(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error || 'unknown error');
}

/** Result used when the probe itself blows up, so the panel never goes blank. */
export function engineProbeFailed(message: string): EngineHealth[] {
  return (Object.keys(LABELS) as EngineId[]).map((id) => health(id, 'error', message));
}

/** Result for a plain web session, where none of these engines exist. */
export function enginesUnsupported(): EngineHealth[] {
  return (Object.keys(LABELS) as EngineId[]).map((id) => health(id, 'unsupported', NATIVE_ONLY));
}

/**
 * Probes all three engines in parallel. Never rejects: every failure is
 * reported as a row, because the caller only renders what comes back.
 */
export async function probeNativeEngines(): Promise<EngineHealth[]> {
  if (typeof window === 'undefined' || !Capacitor.isNativePlatform()) {
    return enginesUnsupported();
  }
  try {
    return await Promise.all([probeStt(), probeTts(), probeOcr()]);
  } catch (error) {
    return engineProbeFailed(`The engine check failed: ${messageOf(error)}`);
  }
}
