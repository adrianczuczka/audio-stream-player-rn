import { describe, expect, it } from 'vitest';

import {
  WebPcmPlayer,
  type AudioBufferLike,
  type AudioBufferSourceNodeLike,
  type AudioContextLike,
  type GainNodeLike,
  type WebPcmPlayerEvent,
} from '../WebPcmPlayer';

class FakeAudioBuffer implements AudioBufferLike {
  readonly channels: Float32Array[];

  constructor(numberOfChannels: number, length: number) {
    this.channels = Array.from(
      { length: numberOfChannels },
      () => new Float32Array(length)
    );
  }

  copyToChannel(source: Float32Array<ArrayBuffer>, channelNumber: number): void {
    this.channels[channelNumber].set(source);
  }
}

class FakeSourceNode implements AudioBufferSourceNodeLike {
  buffer: AudioBufferLike | null = null;
  startedAt: number | null = null;
  stopped = false;
  disconnected = false;
  private endedListeners: Array<() => void> = [];

  connect(_destination: GainNodeLike): void {}

  disconnect(): void {
    this.disconnected = true;
  }

  start(when = 0): void {
    this.startedAt = when;
  }

  stop(): void {
    this.stopped = true;
  }

  addEventListener(_type: 'ended', listener: () => void): void {
    this.endedListeners.push(listener);
  }

  fireEnded(): void {
    for (const listener of [...this.endedListeners]) {
      listener();
    }
  }
}

class FakeAudioContext implements AudioContextLike {
  currentTime = 0;
  readonly destination = {};
  readonly gainNode: GainNodeLike = {
    gain: { value: 1 },
    connect: () => {},
  };
  readonly sources: FakeSourceNode[] = [];
  resumes = 0;
  suspends = 0;
  closed = false;

  createBuffer(
    numberOfChannels: number,
    length: number,
    sampleRate: number
  ): FakeAudioBuffer {
    if (sampleRate < 8000 || sampleRate > 96000) {
      throw new RangeError(`Unsupported sampleRate ${sampleRate}`);
    }
    return new FakeAudioBuffer(numberOfChannels, length);
  }

  createBufferSource(): FakeSourceNode {
    const source = new FakeSourceNode();
    this.sources.push(source);
    return source;
  }

  createGain(): GainNodeLike {
    return this.gainNode;
  }

  async resume(): Promise<void> {
    this.resumes += 1;
  }

  async suspend(): Promise<void> {
    this.suspends += 1;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

function silence(frames: number, channels = 1, bytesPerSample = 2): Uint8Array {
  return new Uint8Array(frames * channels * bytesPerSample);
}

describe('WebPcmPlayer', () => {
  it('tracks buffered duration in whole fed chunks', () => {
    const ctx = new FakeAudioContext();
    const player = new WebPcmPlayer({
      sampleRate: 24000,
      channels: 1,
      isFloat: false,
      emit: () => {},
      createAudioContext: () => ctx,
    });
    player.feed(silence(2400));
    player.feed(silence(1200));
    expect(player.bufferedDurationMicros()).toBe(150_000);
    player.release();
    expect(ctx.closed).toBe(true);
  });

  it('counts frames, not bytes, for f32 stereo and deinterleaves accurately', () => {
    const ctx = new FakeAudioContext();
    const player = new WebPcmPlayer({
      sampleRate: 48000,
      channels: 2,
      isFloat: true,
      emit: () => {},
      createAudioContext: () => ctx,
    });

    // 2 stereo f32le frames: L=[0.25, -0.5], R=[0.75, -1.0]
    const bytes = new Uint8Array(2 * 2 * 4);
    const view = new DataView(bytes.buffer);
    view.setFloat32(0, 0.25, true);
    view.setFloat32(4, 0.75, true);
    view.setFloat32(8, -0.5, true);
    view.setFloat32(12, -1.0, true);

    // Feed through an unaligned subarray view (byteOffset = 1) to verify misaligned decoding
    const padded = new Uint8Array(bytes.byteLength + 1);
    padded.set(bytes, 1);
    player.feed(padded.subarray(1));

    expect(player.bufferedDurationMicros()).toBe(41); // floor(2 * 1_000_000 / 48000)
    const buf = ctx.sources[0].buffer as FakeAudioBuffer;
    expect(Array.from(buf.channels[0])).toEqual([0.25, -0.5]);
    expect(Array.from(buf.channels[1])).toEqual([0.75, -1.0]);
    player.release();
  });

  it('decodes s16le little-endian samples including misaligned views', () => {
    const ctx = new FakeAudioContext();
    const player = new WebPcmPlayer({
      sampleRate: 24000,
      channels: 1,
      isFloat: false,
      emit: () => {},
      createAudioContext: () => ctx,
    });
    const padded = new Uint8Array(5); // 1 byte padding + 2 s16le samples
    const view = new DataView(padded.buffer, 1, 4);
    view.setInt16(0, 16384, true); // +0.5
    view.setInt16(2, -32768, true); // -1.0
    player.feed(padded.subarray(1));

    const buf = ctx.sources[0].buffer as FakeAudioBuffer;
    expect(buf.channels[0][0]).toBeCloseTo(0.5, 5);
    expect(buf.channels[0][1]).toBeCloseTo(-1.0, 5);
    player.release();
  });

  it('schedules chunks gaplessly back-to-back on the context timeline', () => {
    const ctx = new FakeAudioContext();
    ctx.currentTime = 1.0;
    const player = new WebPcmPlayer({
      sampleRate: 24000,
      channels: 1,
      isFloat: false,
      emit: () => {},
      createAudioContext: () => ctx,
    });
    player.feed(silence(2400)); // 0.1s
    player.feed(silence(4800)); // 0.2s

    expect(ctx.sources[0].startedAt).toBeCloseTo(1.0, 6);
    expect(ctx.sources[1].startedAt).toBeCloseTo(1.1, 6);

    // If playback advances past the end of queued audio, next chunk starts at currentTime
    ctx.currentTime = 5.0;
    player.feed(silence(2400));
    expect(ctx.sources[2].startedAt).toBeCloseTo(5.0, 6);
    player.release();
  });

  it('emits state, underrun, and drained events cleanly', () => {
    const ctx = new FakeAudioContext();
    const events: WebPcmPlayerEvent[] = [];
    const player = new WebPcmPlayer({
      sampleRate: 24000,
      channels: 1,
      isFloat: false,
      emit: (e) => events.push(e),
      createAudioContext: () => ctx,
    });

    player.play();
    player.feed(silence(2400));
    // Chunk finishes without endOfStream -> underrun
    ctx.sources[0].fireEnded();
    expect(player.bufferedDurationMicros()).toBe(0);
    expect(events).toEqual([
      { event: 'state', state: 'playing' },
      { event: 'underrun' },
    ]);

    // Feeding again clears underrun flag; endOfStream drains after chunk finishes
    events.length = 0;
    player.feed(silence(2400));
    player.endOfStream();
    expect(events).toEqual([]);
    ctx.sources[1].fireEnded();
    expect(events).toEqual([
      { event: 'state', state: 'idle' },
      { event: 'drained' },
    ]);

    // Empty-buffer endOfStream drains immediately
    events.length = 0;
    player.play();
    player.endOfStream();
    expect(events).toEqual([
      { event: 'state', state: 'playing' },
      { event: 'state', state: 'idle' },
      { event: 'drained' },
    ]);

    player.release();
  });

  it('ignores stale ended callbacks after stop()', () => {
    const ctx = new FakeAudioContext();
    const events: WebPcmPlayerEvent[] = [];
    const player = new WebPcmPlayer({
      sampleRate: 24000,
      channels: 1,
      isFloat: false,
      emit: (e) => events.push(e),
      createAudioContext: () => ctx,
    });

    player.play();
    player.feed(silence(2400));
    const firstSource = ctx.sources[0];
    player.stop();
    expect(firstSource.stopped).toBe(true);
    expect(firstSource.disconnected).toBe(true);

    events.length = 0;
    // Late ended callback from cleared source must be ignored
    firstSource.fireEnded();
    expect(events).toEqual([]);
    expect(player.bufferedDurationMicros()).toBe(0);
    player.release();
  });

  it('handles pause, resume, and volume updates', () => {
    const ctx = new FakeAudioContext();
    const events: WebPcmPlayerEvent[] = [];
    const player = new WebPcmPlayer({
      sampleRate: 24000,
      channels: 1,
      isFloat: false,
      emit: (e) => events.push(e),
      createAudioContext: () => ctx,
    });

    const initialSuspends = ctx.suspends;
    player.play();
    player.pause();
    player.play();
    player.setVolume(0.4);

    expect(ctx.gainNode.gain.value).toBe(0.4);
    expect(ctx.resumes).toBe(2);
    expect(ctx.suspends).toBe(initialSuspends + 1);
    expect(events).toEqual([
      { event: 'state', state: 'playing' },
      { event: 'state', state: 'paused' },
      { event: 'state', state: 'playing' },
    ]);
    player.release();
  });
});
