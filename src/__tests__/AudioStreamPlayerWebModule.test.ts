import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('expo-modules-core', () => {
  class MockNativeModule<_TEvents extends Record<string, (...args: never[]) => void>> {
    private readonly listeners = new Map<string, Set<(...args: unknown[]) => void>>();

    addListener(eventName: string, listener: (...args: unknown[]) => void) {
      let set = this.listeners.get(eventName);
      if (!set) {
        set = new Set();
        this.listeners.set(eventName, set);
      }
      set.add(listener);
      return {
        remove: () => {
          set?.delete(listener);
        },
      };
    }

    emit(eventName: string, ...args: unknown[]) {
      const set = this.listeners.get(eventName);
      if (!set) return;
      for (const listener of [...set]) {
        listener(...args);
      }
    }
  }

  return {
    NativeModule: MockNativeModule,
    registerWebModule: <T extends new () => unknown>(Ctor: T) => new Ctor(),
    requireNativeModule: () => {
      throw new Error('requireNativeModule should not be called in web module test');
    },
  };
});

vi.mock('../AudioStreamPlayerModule', () => ({
  default: {},
}));

import { AudioStreamPlayer } from '../AudioStreamPlayer';
import webModule from '../AudioStreamPlayerModule.web';
import type {
  AudioBufferLike,
  AudioBufferSourceNodeLike,
  AudioContextLike,
  GainNodeLike,
} from '../WebPcmPlayer';

class TestSourceNode implements AudioBufferSourceNodeLike {
  buffer: AudioBufferLike | null = null;
  private ended: Array<() => void> = [];
  connect(): void {}
  disconnect(): void {}
  start(): void {}
  stop(): void {}
  addEventListener(_type: 'ended', listener: () => void): void {
    this.ended.push(listener);
  }
  finish(): void {
    for (const fn of [...this.ended]) fn();
  }
}

class TestAudioContext implements AudioContextLike {
  currentTime = 0;
  readonly destination = {};
  readonly sources: TestSourceNode[] = [];
  readonly gain: GainNodeLike = { gain: { value: 1 }, connect: () => {} };
  createBuffer(): AudioBufferLike {
    return { copyToChannel: () => {} };
  }
  createBufferSource(): TestSourceNode {
    const src = new TestSourceNode();
    this.sources.push(src);
    return src;
  }
  createGain(): GainNodeLike {
    return this.gain;
  }
  async resume(): Promise<void> {}
  async suspend(): Promise<void> {}
  async close(): Promise<void> {}
}

describe('AudioStreamPlayer + AudioStreamPlayerWebModule end-to-end', () => {
  afterEach(() => {
    AudioStreamPlayer.setBackendForTesting(null);
    webModule.setAudioContextFactoryForTesting(undefined);
  });

  it('streams chunks across unaligned boundaries, reports underrun, and drains', async () => {
    const ctx = new TestAudioContext();
    webModule.setAudioContextFactoryForTesting(() => ctx);
    AudioStreamPlayer.setBackendForTesting(webModule);

    const player = await AudioStreamPlayer.create({ sampleRate: 24000 });
    const states: string[] = [];
    let underruns = 0;
    player.onStateChanged((s) => states.push(s));
    player.onUnderrun(() => {
      underruns += 1;
    });

    await player.play();
    expect(player.state).toBe('playing');

    // Feed 5 bytes (2 frames + 1 carry byte), then 3 bytes (completes 2 more frames)
    await player.feed(new Uint8Array(5));
    await player.feed(new Uint8Array(3));
    expect(ctx.sources).toHaveLength(2);

    ctx.sources[0].finish();
    ctx.sources[1].finish();
    expect(underruns).toBe(1);

    // Feed final chunk and wait for endOfStream drain
    await player.feed(new Uint8Array(4800)); // 2400 frames = 100ms
    expect(await player.bufferedDurationMs()).toBe(100);

    let drained = false;
    const drainPromise = player.endOfStream().then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);

    ctx.sources[2].finish();
    await drainPromise;
    expect(drained).toBe(true);
    expect(player.state).toBe('idle');
    expect(states).toEqual(['playing', 'idle']);

    await player.dispose();
  });

  it('handles pause, stop, setVolume, duplicate player ids, and not_found errors', async () => {
    const ctx = new TestAudioContext();
    webModule.setAudioContextFactoryForTesting(() => ctx);
    AudioStreamPlayer.setBackendForTesting(webModule);

    const player = await AudioStreamPlayer.create({ sampleRate: 24000 });
    await player.play();
    await player.pause();
    expect(player.state).toBe('paused');

    await player.setVolume(0.5);
    expect(ctx.gain.gain.value).toBe(0.5);

    await player.stop();
    expect(player.state).toBe('idle');
    await player.dispose();

    // Direct module calls for unknown playerId reject with 'not_found'
    await expect(webModule.play(99999)).rejects.toMatchObject({
      code: 'not_found',
    });
    // Disposing an unknown playerId is a no-op
    await webModule.dispose(99999);

    // Reusing an existing playerId releases the prior instance cleanly
    await webModule.create(777, 24000, 1, 's16le', 'playback');
    await webModule.create(777, 24000, 1, 's16le', 'playback');
    await webModule.dispose(777);

    // Context creation failure surfaces as AudioStreamPlayerError
    webModule.setAudioContextFactoryForTesting(() => {
      throw new Error('no audio context');
    });
    await expect(
      webModule.create(778, 24000, 1, 's16le', 'playback')
    ).rejects.toMatchObject({
      code: 'audio_stream_player',
      message: 'no audio context',
    });
  });
});
