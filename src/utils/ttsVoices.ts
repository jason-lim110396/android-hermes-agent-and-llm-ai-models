// The device's installed text-to-speech voices, and which one is chosen.
//
// Android System WebView has no `speechSynthesis`, so the voice picker in
// Settings was populated from `window.speechSynthesis.getVoices()` - an empty
// list on every phone. The picker was rendered only when that list had entries,
// which quietly hid the whole control on the device the app ships on. These
// helpers ask the native HermesTTS plugin for the voices the phone really has
// and read back the one the user picked (stored under the same key the web
// path already uses, so one selection serves both).

import { Capacitor, registerPlugin } from '@capacitor/core';

export interface NativeTtsVoice {
  /** Identifier the engine speaks with; this is what gets stored and sent. */
  name: string;
  /** BCP-47 tag, e.g. "en-US". */
  lang: string;
  /** Android voice quality score; higher is better. */
  quality: number;
  /** True when the engine has to download this voice before speaking. */
  network: boolean;
  /** Absent when the engine does not report feature support per voice. */
  supported?: boolean;
}

interface HermesTTSVoicePlugin {
  listVoices(): Promise<{
    available: boolean;
    voices?: NativeTtsVoice[];
    reason?: string;
  }>;
}

/** Same key appStore already persists the chosen voice under. */
export const VOICE_STORAGE_KEY = 'hermes_voice_uri';

/** True when the native HermesTTS plugin is registered and reports itself available. */
export async function ttsEngineAvailable(): Promise<boolean> {
  const plugin = getVoicePlugin();
  if (!plugin) return false;
  try {
    const result = await plugin.listVoices();
    return !!result?.available;
  } catch {
    return false;
  }
}

let voicePlugin: HermesTTSVoicePlugin | null = null;
let cachedVoices: NativeTtsVoice[] | null = null;

function getVoicePlugin(): HermesTTSVoicePlugin | null {
  if (voicePlugin) return voicePlugin;
  try {
    if (typeof window !== 'undefined' && Capacitor.isNativePlatform()) {
      voicePlugin = registerPlugin<HermesTTSVoicePlugin>('HermesTTS');
      return voicePlugin;
    }
  } catch {
    // Plugin missing from this build: fall through to the empty list.
  }
  return null;
}

/**
 * Voices the phone can actually speak with. Empty on the plain web, where the
 * browser's own `speechSynthesis` list is used instead. Never rejects, so a
 * broken engine leaves the picker empty instead of breaking the screen.
 */
export async function listNativeTtsVoices(): Promise<NativeTtsVoice[]> {
  if (cachedVoices) return cachedVoices;
  const plugin = getVoicePlugin();
  if (!plugin) return [];
  try {
    const result = await plugin.listVoices();
    if (!result?.available || !Array.isArray(result.voices)) return [];
    const usable = result.voices.filter(
      (voice) => !!voice && typeof voice.name === 'string' && voice.name.length > 0 && voice.supported !== false
    );
    if (usable.length > 0) cachedVoices = usable;
    return usable;
  } catch {
    return [];
  }
}

/** The stored voice name, or null when the engine default should be used. */
export function readSelectedVoiceName(): string | null {
  try {
    if (typeof window === 'undefined') return null;
    const stored = window.localStorage.getItem(VOICE_STORAGE_KEY);
    return stored && stored.trim() ? stored.trim() : null;
  } catch {
    return null;
  }
}

/**
 * Best presentation order: on-device voices first (no download needed), then
 * by quality, then alphabetically so the list does not jump around.
 */
export function sortNativeVoices(voices: NativeTtsVoice[], preferredLang?: string): NativeTtsVoice[] {
  const lang = (preferredLang || '').toLowerCase().split('-')[0];
  return [...voices].sort((a, b) => {
    if (a.network !== b.network) return a.network ? 1 : -1;
    if ((b.quality || 0) !== (a.quality || 0)) return (b.quality || 0) - (a.quality || 0);
    if (lang) {
      const aMatch = (a.lang || '').toLowerCase().startsWith(lang) ? 0 : 1;
      const bMatch = (b.lang || '').toLowerCase().startsWith(lang) ? 0 : 1;
      if (aMatch !== bMatch) return aMatch - bMatch;
    }
    return (a.name || '').localeCompare(b.name || '');
  });
}
