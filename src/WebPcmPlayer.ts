import type { PlayerState } from './types';

/** @internal Event emitted by WebPcmPlayer without playerId wrapping. */
export type WebPcmPlayerEvent =
  | { event: 'state'; state: PlayerState }
  | { event: 'underrun' }
  | { event: 'drained' }
  | { event: 'error'; message: string };

/** Minimal AudioBuffer interface satisfied by DOM AudioBuffer and test fakes. */
export interface AudioBufferLike {
  copyToChannel(source: Float32Array<ArrayBuffer>, channelNumber: number): void;
}

/** Minimal AudioBufferSourceNode interface satisfied by DOM nodes and test fakes. */
export interface AudioBufferSourceNodeLike {
  buffer: AudioBufferLike | null;
  connect(destination: GainNodeLike): void;
  disconnect(): void;
  start(when?: number): void;
  stop(when?: number): void;
  addEventListener(type: 'ended', listener: () => void): void;
}

/** Minimal GainNode interface satisfied by DOM GainNode and test fakes. */
export interface GainNodeLike {
  readonly gain: { value: number };
  connect(destination: unknown): void;
}

/** Minimal AudioContext interface satisfied by DOM AudioContext and test fakes. */
export interface AudioContextLike {
  readonly currentTime: number;
  readonly destination: unknown;
  createBuffer(
    numberOfChannels: number,
    length: number,
    sampleRate: number
  ): AudioBufferLike;
  createBufferSource(): AudioBufferSourceNodeLike;
  createGain(): GainNodeLike;
  resume(): Promise<void>;
  suspend(): Promise<void>;
  close(): Promise<void>;
}

export interface WebPcmPlayerOptions {
  sampleRate: number;
  channels: number;
  isFloat: boolean;
  emit: (event: WebPcmPlayerEvent) => void;
  createAudioContext?: () => AudioContextLike;
}

function defaultCreateAudioContext(): AudioContextLike {
  const g = globalThis as unknown as {
    AudioContext?: new () => AudioContextLike;
    webkitAudioContext?: new () => AudioContextLike;
  };
  const Ctor = g.AudioContext ?? g.webkitAudioContext;
  if (!Ctor) {
    throw new Error('Web Audio API (AudioContext) is not available in this environment');
  }
  return new Ctor();
}

const IS_LITTLE_ENDIAN =
  new Uint16Array(new Uint8Array([1, 0]).buffer)[0] === 1;

/**
 * Streams raw PCM chunks through a Web Audio `AudioContext`.
 *
 * Fed chunks become `AudioBuffer`s scheduled back-to-back on the context
 * timeline, which plays gaplessly. Each buffer carries the stream's sample
 * rate, so the browser resamples to the hardware rate. Pause and resume map
 * to suspending and resuming the context, which freezes the timeline —
 * scheduled buffers survive a pause untouched.
 *
 * Mirrors the event contract of the Android/iOS backends: `state`,
 * `underrun` (once per starvation gap) and `drained` events, and a
 * buffered-duration gauge counted in whole chunks.
 */
export class WebPcmPlayer {
  readonly sampleRate: number;
  readonly channels: number;
  readonly isFloat: boolean;

  private readonly emit: (event: WebPcmPlayerEvent) => void;
  private readonly ctx: AudioContextLike;
  private readonly gain: GainNodeLike;
  private readonly sources = new Set<AudioBufferSourceNodeLike>();

  private playing = false;
  private paused = false;
  private eosPending = false;
  private underrunReported = false;
  private closed = false;
  private framesScheduled = 0;
  private framesCompleted = 0;
  private buffersPending = 0;
  private nextTime = 0;
  // Bumped on stop/dispose so ended events from cleared sources are ignored.
  private generation = 0;

  constructor(options: WebPcmPlayerOptions) {
    this.sampleRate = options.sampleRate;
    this.channels = options.channels;
    this.isFloat = options.isFloat;
    this.emit = options.emit;

    const factory = options.createAudioContext ?? defaultCreateAudioContext;
    this.ctx = factory();

    // Probe the sample rate up front so create() fails fast instead of every
    // feed() failing later (the Web Audio spec only guarantees 8000-96000 Hz,
    // though most browsers accept a wider range).
    this.ctx.createBuffer(this.channels, 1, this.sampleRate);

    this.gain = this.ctx.createGain();
    this.gain.connect(this.ctx.destination);

    // A fresh context may already be running if the page has had a user
    // gesture; playback must not start before play().
    this.settle(this.ctx.suspend());
  }

  /** Converts a chunk to an `AudioBuffer` and schedules it after the last one. */
  feed(bytes: Uint8Array): void {
    if (this.closed) return;
    this.underrunReported = false;
    const bytesPerFrame = this.channels * (this.isFloat ? 4 : 2);
    const frames = Math.floor(bytes.byteLength / bytesPerFrame);
    if (frames === 0) return;

    const samples = this.toFloat32(bytes, frames * this.channels);
    const buffer = this.ctx.createBuffer(this.channels, frames, this.sampleRate);
    for (let ch = 0; ch < this.channels; ch++) {
      let channelData: Float32Array<ArrayBuffer>;
      if (this.channels === 1) {
        channelData = samples;
      } else {
        channelData = new Float32Array(frames);
        for (let f = 0; f < frames; f++) {
          channelData[f] = samples[f * this.channels + ch];
        }
      }
      buffer.copyToChannel(channelData, ch);
    }

    const source = this.ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(this.gain);

    const now = this.ctx.currentTime;
    const startTime = this.nextTime > now ? this.nextTime : now;
    this.nextTime = startTime + frames / this.sampleRate;

    this.buffersPending += 1;
    this.framesScheduled += frames;
    this.sources.add(source);

    const myGeneration = this.generation;
    source.addEventListener('ended', () => {
      this.sources.delete(source);
      source.disconnect();
      this.bufferPlayedBack(frames, myGeneration);
    });
    source.start(startTime);
  }

  /**
   * Starts or resumes the context clock.
   *
   * The browser may hold the returned resume promise until the page's first
   * user gesture; state is reported as playing immediately, matching the
   * native backends.
   */
  play(): void {
    if (this.closed || (this.playing && !this.paused)) return;
    this.playing = true;
    this.paused = false;
    this.settle(this.ctx.resume());
    this.emit({ event: 'state', state: 'playing' });
  }

  /** Suspends the context clock, freezing scheduled buffers in place. */
  pause(): void {
    if (this.closed || !this.playing || this.paused) return;
    this.paused = true;
    this.settle(this.ctx.suspend());
    this.emit({ event: 'state', state: 'paused' });
  }

  /** Stops playback and discards all scheduled buffers. */
  stop(): void {
    if (this.closed) return;
    const wasActive = this.playing;
    this.reset();
    if (wasActive) {
      this.emit({ event: 'state', state: 'idle' });
    }
  }

  /** Marks the stream complete; drains once the last buffer finishes. */
  endOfStream(): void {
    if (this.closed) return;
    this.eosPending = true;
    if (this.buffersPending === 0) {
      this.drain();
    }
  }

  /** Sets output gain, 0.0-1.0. */
  setVolume(volume: number): void {
    if (this.closed) return;
    this.gain.gain.value = volume;
  }

  /** Microseconds of fed audio not yet played. */
  bufferedDurationMicros(): number {
    // Whole-chunk based: overestimates by the not-yet-finished part of the
    // currently playing chunk, matching the native backends' gauges.
    const frames = this.framesScheduled - this.framesCompleted;
    return frames <= 0 ? 0 : Math.floor((frames * 1_000_000) / this.sampleRate);
  }

  /** Discards all state and closes the `AudioContext`. */
  release(): void {
    if (this.closed) return;
    this.closed = true;
    this.reset();
    this.settle(this.ctx.close());
  }

  private reset(): void {
    this.generation += 1;
    for (const source of this.sources) {
      try {
        source.stop();
      } catch {
        // stop() on an already-ended source throws on some browsers.
      }
      source.disconnect();
    }
    this.sources.clear();
    this.playing = false;
    this.paused = false;
    this.eosPending = false;
    this.underrunReported = false;
    this.framesScheduled = 0;
    this.framesCompleted = 0;
    this.buffersPending = 0;
    this.nextTime = 0;
    if (!this.closed) {
      this.settle(this.ctx.suspend());
    }
  }

  private bufferPlayedBack(frames: number, bufferGeneration: number): void {
    if (bufferGeneration !== this.generation) return;
    this.framesCompleted += frames;
    this.buffersPending -= 1;
    if (this.buffersPending > 0) return;
    if (this.eosPending) {
      this.drain();
    } else if (this.playing && !this.paused && !this.underrunReported) {
      this.underrunReported = true;
      this.emit({ event: 'underrun' });
    }
  }

  private drain(): void {
    const wasActive = this.playing;
    this.reset();
    if (wasActive) {
      this.emit({ event: 'state', state: 'idle' });
    }
    this.emit({ event: 'drained' });
  }

  /** Converts interleaved little-endian PCM bytes to normalized float32 samples. */
  private toFloat32(bytes: Uint8Array, count: number): Float32Array<ArrayBuffer> {
    const out = new Float32Array(count);
    if (this.isFloat) {
      if (IS_LITTLE_ENDIAN && bytes.byteOffset % 4 === 0) {
        const view = new Float32Array(bytes.buffer, bytes.byteOffset, count);
        out.set(view);
      } else {
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        for (let i = 0; i < count; i++) {
          out[i] = view.getFloat32(i * 4, true);
        }
      }
      return out;
    }

    if (IS_LITTLE_ENDIAN && bytes.byteOffset % 2 === 0) {
      const ints = new Int16Array(bytes.buffer, bytes.byteOffset, count);
      for (let i = 0; i < count; i++) {
        out[i] = ints[i] / 32768;
      }
    } else {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      for (let i = 0; i < count; i++) {
        out[i] = view.getInt16(i * 2, true) / 32768;
      }
    }
    return out;
  }

  /**
   * Detaches suspend/resume/close promises: results are irrelevant and
   * rejections (e.g. resume() before the first user gesture on Safari) must
   * not surface as unhandled rejections.
   */
  private settle(promise: Promise<void> | undefined): void {
    if (promise && typeof promise.then === 'function') {
      promise.then(
        () => {},
        () => {}
      );
    }
  }
}
