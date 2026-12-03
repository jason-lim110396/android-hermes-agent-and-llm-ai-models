export {};

declare global {
  interface Window {
    /** Safari/iOS and some Android WebViews expose the audio context under this prefix. */
    webkitAudioContext?: typeof AudioContext;
  }
}
