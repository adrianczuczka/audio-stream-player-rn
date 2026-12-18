import AudioStreamPlayerModule from './AudioStreamPlayerModule';
import { FrameAligner } from './FrameAligner';
import {
  AudioStreamPlayerError,
  bytesPerSample,
  type AudioSessionConfig,
  type AudioStreamPlayerBackend,
  type AudioStreamPlayerOptions,
  type EventSubscription,
  type NativePlayerEventPayload,
  type PcmFormat,
  type PlayerState,
} from './types';

function toAudioStreamPlayerError(error: unknown): AudioStreamPlayerError {
  if (error instanceof AudioStreamPlayerError) {
    return error;
  }
  if (error instanceof Error) {
    const maybeCode = (error as { code?: unknown }).code;
    const code =
      typeof maybeCode === 'string' && maybeCode.length > 0
        ? maybeCode
        : 'audio_stream_player';
    return new AudioStreamPlayerError(code, error.message);
  }
  return new AudioStreamPlayerError('audio_stream_player', String(error));
}

/**
 * A low-latency player for raw PCM audio streams.
 *
 * Designed for feeding audio as it arrives from a TTS or realtime voice API:
 *
 * ```ts
 * const player = await AudioStreamPlayer.create({ sampleRate: 24000 });
 * await player.play();
 * for await (const chunk of ttsStream) {
 *   await player.feed(chunk); // Uint8Array of s16le PCM
 * }
 * await player.endOfStream(); // resolves when the last sample has played
 * await player.dispose();
 * ```
 *
 * Chunks may be any length — frame alignment across chunk boundaries is
 * handled internally. Buffering is unbounded; use {@link bufferedDurationMs}
 * for backpressure if the source can outrun playback indefinitely.
 */
export class AudioStreamPlayer {
  private static nextPlayerId = 0;
  private static backendOverride: AudioStreamPlayerBackend | null = null;

  /** Sample rate of the fed PCM data, in hertz. */
  readonly sampleRate: number;

  /** Number of interleaved channels in the fed PCM data. */
  readonly channels: number;

  /** Sample encoding of the fed PCM data. */
  readonly format: PcmFormat;

  /** Audio session / audio focus management policy. */
  readonly audioSession: AudioSessionConfig;

  private readonly playerId: number;
  private readonly backend: AudioStreamPlayerBackend;
  private readonly aligner: FrameAligner;
  private readonly stateListeners = new Set<(state: PlayerState) => void>();
  private readonly underrunListeners = new Set<() => void>();
  private readonly errorListeners = new Set<
    (error: AudioStreamPlayerError) => void
  >();

  private eventSubscription: EventSubscription | null = null;
  private currentState: PlayerState = 'idle';
  private drainPromise: Promise<void> | null = null;
  private resolveDrain: (() => void) | null = null;
  private eosPending = false;
  private disposed = false;

  private constructor(params: {
    playerId: number;
    backend: AudioStreamPlayerBackend;
    sampleRate: number;
    channels: number;
    format: PcmFormat;
    audioSession: AudioSessionConfig;
  }) {
    this.playerId = params.playerId;
    this.backend = params.backend;
    this.sampleRate = params.sampleRate;
    this.channels = params.channels;
    this.format = params.format;
    this.audioSession = params.audioSession;
    this.aligner = new FrameAligner(params.channels * bytesPerSample(params.format));
  }

  /**
   * Creates a player for a PCM stream with the given properties.
   *
   * `sampleRate` and `channels` describe the data you will {@link feed} —
   * they do not need to match the device's output; resampling is handled
   * natively.
   */
  static async create(
    options: AudioStreamPlayerOptions
  ): Promise<AudioStreamPlayer> {
    const {
      sampleRate,
      channels = 1,
      format = 's16le',
      audioSession = 'playback',
    } = options;

    if (!Number.isInteger(sampleRate) || sampleRate < 4000 || sampleRate > 384000) {
      throw new RangeError(`sampleRate must be an integer in 4000..384000: ${sampleRate}`);
    }
    if (channels !== 1 && channels !== 2) {
      throw new RangeError(`channels must be 1 or 2: ${channels}`);
    }
    if (format !== 's16le' && format !== 'f32le') {
      throw new RangeError(`Unsupported format: ${String(format)}`);
    }
    if (
      audioSession !== 'playback' &&
      audioSession !== 'voiceChat' &&
      audioSession !== 'manual'
    ) {
      throw new RangeError(`Unsupported audioSession: ${String(audioSession)}`);
    }

    const backend = AudioStreamPlayer.backendOverride ?? AudioStreamPlayerModule;
    const playerId = AudioStreamPlayer.nextPlayerId++;
    const player = new AudioStreamPlayer({
      playerId,
      backend,
      sampleRate,
      channels,
      format,
      audioSession,
    });

    player.subscribe();
    try {
      await backend.create(playerId, sampleRate, channels, format, audioSession);
    } catch (error) {
      player.unsubscribe();
      throw toAudioStreamPlayerError(error);
    }
    return player;
  }

  /** @internal Overrides the native module backend for unit tests. */
  static setBackendForTesting(backend: AudioStreamPlayerBackend | null): void {
    AudioStreamPlayer.backendOverride = backend;
  }

  /** The current playback state. */
  get state(): PlayerState {
    return this.currentState;
  }

  /** Subscribes to playback state changes. */
  onStateChanged(listener: (state: PlayerState) => void): EventSubscription {
    this.stateListeners.add(listener);
    return {
      remove: () => {
        this.stateListeners.delete(listener);
      },
    };
  }

  /**
   * Subscribes to underrun events, fired when the player runs out of buffered
   * audio while `'playing'`.
   *
   * Playback resumes automatically when more data is fed. Not fired for the
   * expected buffer exhaustion after {@link endOfStream}.
   */
  onUnderrun(listener: () => void): EventSubscription {
    this.underrunListeners.add(listener);
    return {
      remove: () => {
        this.underrunListeners.delete(listener);
      },
    };
  }

  /**
   * Subscribes to asynchronous playback errors reported outside of a method
   * call (such as an Android AudioTrack write error or a failed engine
   * restart after an iOS route change).
   */
  onError(listener: (error: AudioStreamPlayerError) => void): EventSubscription {
    this.errorListeners.add(listener);
    return {
      remove: () => {
        this.errorListeners.delete(listener);
      },
    };
  }

  /**
   * Appends a chunk of raw PCM bytes to the playback buffer.
   *
   * Chunks may split frames at any byte boundary; a trailing partial frame is
   * held back and prepended to the next chunk.
   *
   * Throws if called between {@link endOfStream} and its completion, or after
   * {@link dispose}.
   */
  async feed(chunk: Uint8Array | ArrayBuffer): Promise<void> {
    this.checkNotDisposed();
    if (this.eosPending) {
      throw new Error('Cannot feed after endOfStream() until the stream drains');
    }
    const bytes = chunk instanceof ArrayBuffer ? new Uint8Array(chunk) : chunk;
    const aligned = this.aligner.align(bytes);
    if (aligned.byteLength === 0) return;
    try {
      await this.backend.feed(this.playerId, aligned);
    } catch (error) {
      throw toAudioStreamPlayerError(error);
    }
  }

  /**
   * Starts or resumes playback of buffered audio.
   *
   * Safe to call before the first {@link feed}. Unless `audioSession` is
   * `'manual'`, this activates the iOS audio session or requests Android
   * audio focus and rejects with {@link AudioStreamPlayerError} (code
   * `'audio_focus_denied'` on Android) if the system refuses.
   *
   * On web, browsers only allow audio to start after a user gesture — make
   * the first `play()` call from an input handler.
   */
  async play(): Promise<void> {
    this.checkNotDisposed();
    try {
      await this.backend.play(this.playerId);
    } catch (error) {
      throw toAudioStreamPlayerError(error);
    }
  }

  /** Pauses playback, retaining buffered audio. */
  async pause(): Promise<void> {
    this.checkNotDisposed();
    try {
      await this.backend.pause(this.playerId);
    } catch (error) {
      throw toAudioStreamPlayerError(error);
    }
  }

  /**
   * Stops playback and discards all buffered audio.
   *
   * Any pending {@link endOfStream} promise resolves immediately.
   */
  async stop(): Promise<void> {
    this.checkNotDisposed();
    this.aligner.reset();
    this.eosPending = false;
    try {
      await this.backend.stop(this.playerId);
    } catch (error) {
      this.completeDrain();
      throw toAudioStreamPlayerError(error);
    }
    this.completeDrain();
  }

  /** Sets playback volume, clamped to `0.0` (silent) through `1.0` (full). */
  async setVolume(volume: number): Promise<void> {
    this.checkNotDisposed();
    if (Number.isNaN(volume)) {
      throw new RangeError('volume must not be NaN');
    }
    const clamped = Math.min(1, Math.max(0, volume));
    try {
      await this.backend.setVolume(this.playerId, clamped);
    } catch (error) {
      throw toAudioStreamPlayerError(error);
    }
  }

  /** Returns how much fed audio is buffered but not yet played, in milliseconds. */
  async bufferedDurationMs(): Promise<number> {
    const micros = await this.bufferedDurationMicros();
    return micros / 1000;
  }

  /** Returns how much fed audio is buffered but not yet played, in microseconds. */
  async bufferedDurationMicros(): Promise<number> {
    this.checkNotDisposed();
    try {
      const micros = await this.backend.bufferedDurationMicros(this.playerId);
      return micros ?? 0;
    } catch (error) {
      throw toAudioStreamPlayerError(error);
    }
  }

  /**
   * Signals that no more chunks will be fed for the current stream.
   *
   * Resolves when every buffered sample has been played (or the player is
   * stopped or disposed first). Afterwards the player is `'idle'` and can be
   * fed a new stream.
   *
   * A held-back partial frame from an unaligned final chunk is discarded.
   */
  async endOfStream(): Promise<void> {
    this.checkNotDisposed();
    if (this.eosPending && this.drainPromise) {
      return this.drainPromise;
    }
    this.aligner.reset();
    this.eosPending = true;
    const promise = new Promise<void>((resolve) => {
      this.resolveDrain = resolve;
    });
    this.drainPromise = promise;
    try {
      await this.backend.endOfStream(this.playerId);
    } catch (error) {
      this.completeDrain();
      throw toAudioStreamPlayerError(error);
    }
    return promise;
  }

  /** Releases native resources. Safe to call multiple times. */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.aligner.reset();
    this.completeDrain();
    this.unsubscribe();
    this.stateListeners.clear();
    this.underrunListeners.clear();
    this.errorListeners.clear();
    try {
      await this.backend.dispose(this.playerId);
    } catch (error) {
      throw toAudioStreamPlayerError(error);
    }
  }

  private subscribe(): void {
    this.eventSubscription = this.backend.addListener(
      'onPlayerEvent',
      (payload) => this.handlePlatformEvent(payload)
    );
  }

  private unsubscribe(): void {
    this.eventSubscription?.remove();
    this.eventSubscription = null;
  }

  private handlePlatformEvent(payload: NativePlayerEventPayload): void {
    if (payload.playerId !== this.playerId || this.disposed) return;
    switch (payload.event) {
      case 'state':
        this.currentState = payload.state;
        for (const listener of [...this.stateListeners]) {
          listener(payload.state);
        }
        break;
      case 'underrun':
        for (const listener of [...this.underrunListeners]) {
          listener();
        }
        break;
      case 'drained':
        this.completeDrain();
        break;
      case 'error': {
        const error = new AudioStreamPlayerError(
          'audio_stream_player',
          payload.message
        );
        for (const listener of [...this.errorListeners]) {
          listener(error);
        }
        break;
      }
    }
  }

  private completeDrain(): void {
    this.eosPending = false;
    const resolve = this.resolveDrain;
    this.resolveDrain = null;
    this.drainPromise = null;
    resolve?.();
  }

  private checkNotDisposed(): void {
    if (this.disposed) {
      throw new Error('AudioStreamPlayer has been disposed');
    }
  }
}
