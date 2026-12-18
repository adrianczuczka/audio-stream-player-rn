/** Raw PCM sample encoding. Bytes are little-endian and interleaved when stereo. */
export type PcmFormat = 's16le' | 'f32le';

/** Playback lifecycle state of an AudioStreamPlayer. */
export type PlayerState = 'idle' | 'playing' | 'paused';

/**
 * How an AudioStreamPlayer manages the platform audio session (iOS) and
 * audio focus (Android).
 *
 * The audio session is shared by every player in the app. On iOS, the
 * configuration of the most recently created player wins. On web this
 * setting has no effect.
 *
 * - `'playback'`: Speech playback that interrupts other apps' audio while it
 *   plays. Activates the iOS `.playback`/`.spokenAudio` session (and
 *   deactivates it ~1s after every player is idle) and requests transient
 *   Android audio focus. Blocks iOS microphone capture.
 * - `'voiceChat'`: Speech playback alongside microphone capture for realtime
 *   voice apps. On iOS uses `.playAndRecord` with `.voiceChat`,
 *   `.defaultToSpeaker`, and Bluetooth HFP; never deactivates the session on
 *   idle so a concurrent recorder keeps capturing. On Android behaves like
 *   `'playback'`.
 * - `'manual'`: The player never touches the iOS audio session or Android
 *   audio focus. Manage them yourself.
 */
export type AudioSessionConfig = 'playback' | 'voiceChat' | 'manual';

/** Options for creating an AudioStreamPlayer. */
export interface AudioStreamPlayerOptions {
  /**
   * Sample rate of the fed PCM data, in hertz (4000..384000).
   * Does not need to match the device's hardware output rate; resampling is
   * handled natively.
   */
  sampleRate: number;

  /** Number of interleaved channels (1 for mono, 2 for stereo). Defaults to 1. */
  channels?: number;

  /** Sample encoding of the fed PCM data. Defaults to `'s16le'`. */
  format?: PcmFormat;

  /**
   * Audio session / audio focus management policy. Defaults to `'playback'`.
   */
  audioSession?: AudioSessionConfig;
}

/** Handle returned when subscribing to player events. */
export interface EventSubscription {
  /** Unsubscribes the listener. Safe to call multiple times. */
  remove(): void;
}

/** Error raised by AudioStreamPlayer or emitted asynchronously by the native backend. */
export class AudioStreamPlayerError extends Error {
  /** Machine-readable error code, e.g. `'audio_focus_denied'` or `'audio_stream_player'`. */
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'AudioStreamPlayerError';
    this.code = code;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** @internal Event payload emitted by the native/web module. */
export type NativePlayerEventPayload =
  | { playerId: number; event: 'state'; state: PlayerState }
  | { playerId: number; event: 'underrun' }
  | { playerId: number; event: 'drained' }
  | { playerId: number; event: 'error'; message: string };

/** @internal Event map exposed by the Expo native module. */
export type AudioStreamPlayerModuleEvents = {
  onPlayerEvent: (payload: NativePlayerEventPayload) => void;
};

/** @internal Native/web backend interface backing AudioStreamPlayer. */
export interface AudioStreamPlayerBackend {
  create(
    playerId: number,
    sampleRate: number,
    channels: number,
    format: PcmFormat,
    audioSession: AudioSessionConfig
  ): Promise<void>;
  feed(playerId: number, data: Uint8Array): Promise<void>;
  play(playerId: number): Promise<void>;
  pause(playerId: number): Promise<void>;
  stop(playerId: number): Promise<void>;
  endOfStream(playerId: number): Promise<void>;
  setVolume(playerId: number, volume: number): Promise<void>;
  bufferedDurationMicros(playerId: number): Promise<number>;
  dispose(playerId: number): Promise<void>;
  addListener(
    eventName: 'onPlayerEvent',
    listener: (payload: NativePlayerEventPayload) => void
  ): EventSubscription;
}

/** @internal Returns bytes per single sample for a PCM format. */
export function bytesPerSample(format: PcmFormat): number {
  return format === 'f32le' ? 4 : 2;
}
