import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../AudioStreamPlayerModule', () => ({
  default: {},
}));

import { AudioStreamPlayer } from '../AudioStreamPlayer';
import {
  AudioStreamPlayerError,
  type AudioSessionConfig,
  type AudioStreamPlayerBackend,
  type EventSubscription,
  type NativePlayerEventPayload,
  type PcmFormat,
  type PlayerState,
} from '../types';

interface RecordedCall {
  method: string;
  args: unknown[];
}

class MockBackend implements AudioStreamPlayerBackend {
  readonly calls: RecordedCall[] = [];
  bufferedMicros = 1_500_000;
  playError: Error | null = null;
  private readonly listeners = new Set<
    (payload: NativePlayerEventPayload) => void
  >();

  emitEvent(payload: NativePlayerEventPayload): void {
    for (const listener of [...this.listeners]) {
      listener(payload);
    }
  }

  async create(
    playerId: number,
    sampleRate: number,
    channels: number,
    format: PcmFormat,
    audioSession: AudioSessionConfig
  ): Promise<void> {
    this.calls.push({
      method: 'create',
      args: [playerId, sampleRate, channels, format, audioSession],
    });
  }

  async feed(playerId: number, data: Uint8Array): Promise<void> {
    this.calls.push({ method: 'feed', args: [playerId, new Uint8Array(data)] });
  }

  async play(playerId: number): Promise<void> {
    this.calls.push({ method: 'play', args: [playerId] });
    if (this.playError) {
      throw this.playError;
    }
  }

  async pause(playerId: number): Promise<void> {
    this.calls.push({ method: 'pause', args: [playerId] });
  }

  async stop(playerId: number): Promise<void> {
    this.calls.push({ method: 'stop', args: [playerId] });
  }

  async endOfStream(playerId: number): Promise<void> {
    this.calls.push({ method: 'endOfStream', args: [playerId] });
  }

  async setVolume(playerId: number, volume: number): Promise<void> {
    this.calls.push({ method: 'setVolume', args: [playerId, volume] });
  }

  async bufferedDurationMicros(playerId: number): Promise<number> {
    this.calls.push({ method: 'bufferedDurationMicros', args: [playerId] });
    return this.bufferedMicros;
  }

  async dispose(playerId: number): Promise<void> {
    this.calls.push({ method: 'dispose', args: [playerId] });
  }

  addListener(
    _eventName: 'onPlayerEvent',
    listener: (payload: NativePlayerEventPayload) => void
  ): EventSubscription {
    this.listeners.add(listener);
    return {
      remove: () => {
        this.listeners.delete(listener);
      },
    };
  }
}

describe('AudioStreamPlayer', () => {
  let backend: MockBackend;

  beforeEach(() => {
    backend = new MockBackend();
    AudioStreamPlayer.setBackendForTesting(backend);
  });

  afterEach(() => {
    AudioStreamPlayer.setBackendForTesting(null);
  });

  function lastPlayerId(): number {
    const createCall = [...backend.calls]
      .reverse()
      .find((c) => c.method === 'create');
    if (!createCall) throw new Error('No create call recorded');
    return createCall.args[0] as number;
  }

  it('passes stream configuration to the backend', async () => {
    const player = await AudioStreamPlayer.create({
      sampleRate: 44100,
      channels: 2,
      format: 'f32le',
    });
    expect(backend.calls).toHaveLength(1);
    expect(backend.calls[0].method).toBe('create');
    expect(backend.calls[0].args.slice(1)).toEqual([
      44100,
      2,
      'f32le',
      'playback',
    ]);
    await player.dispose();
  });

  it('passes audioSession configuration to the backend', async () => {
    const p1 = await AudioStreamPlayer.create({
      sampleRate: 24000,
      audioSession: 'voiceChat',
    });
    expect(backend.calls.at(-1)?.args[4]).toBe('voiceChat');

    const p2 = await AudioStreamPlayer.create({
      sampleRate: 24000,
      audioSession: 'manual',
    });
    expect(backend.calls.at(-1)?.args[4]).toBe('manual');

    await p1.dispose();
    await p2.dispose();
  });

  it('assigns unique player ids across creates', async () => {
    const p1 = await AudioStreamPlayer.create({ sampleRate: 24000 });
    const id1 = lastPlayerId();
    const p2 = await AudioStreamPlayer.create({ sampleRate: 24000 });
    const id2 = lastPlayerId();
    expect(id2).not.toBe(id1);
    await p1.dispose();
    await p2.dispose();
  });

  it('rejects invalid configurations', async () => {
    await expect(
      AudioStreamPlayer.create({ sampleRate: 100 })
    ).rejects.toThrow(RangeError);
    await expect(
      AudioStreamPlayer.create({ sampleRate: 24000, channels: 3 })
    ).rejects.toThrow(RangeError);
  });

  it('carries partial frames across chunk boundaries and accepts ArrayBuffer', async () => {
    const player = await AudioStreamPlayer.create({ sampleRate: 24000 });
    await player.feed(new Uint8Array([1, 2, 3]));
    await player.feed(new Uint8Array([4, 5, 6]).buffer);

    const feeds = backend.calls.filter((c) => c.method === 'feed');
    expect(feeds).toHaveLength(2);
    expect(Array.from(feeds[0].args[1] as Uint8Array)).toEqual([1, 2]);
    expect(Array.from(feeds[1].args[1] as Uint8Array)).toEqual([3, 4, 5, 6]);
    await player.dispose();
  });

  it('skips backend feed when nothing is aligned', async () => {
    const player = await AudioStreamPlayer.create({ sampleRate: 24000 });
    await player.feed(new Uint8Array([1]));
    expect(backend.calls.filter((c) => c.method === 'feed')).toHaveLength(0);
    await player.dispose();
  });

  it('resolves endOfStream when the backend reports drained', async () => {
    const player = await AudioStreamPlayer.create({ sampleRate: 24000 });
    const playerId = lastPlayerId();
    let drained = false;
    const promise = player.endOfStream().then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);

    backend.emitEvent({ playerId, event: 'drained' });
    await promise;
    expect(drained).toBe(true);
    await player.dispose();
  });

  it('rejects feed between endOfStream and drain, then allows feed again', async () => {
    const player = await AudioStreamPlayer.create({ sampleRate: 24000 });
    const playerId = lastPlayerId();
    const eos = player.endOfStream();

    await expect(player.feed(new Uint8Array([1, 2]))).rejects.toThrow(
      /endOfStream/
    );

    backend.emitEvent({ playerId, event: 'drained' });
    await eos;

    await player.feed(new Uint8Array([3, 4]));
    expect(backend.calls.filter((c) => c.method === 'feed')).toHaveLength(1);
    await player.dispose();
  });

  it('resolves pending endOfStream on stop()', async () => {
    const player = await AudioStreamPlayer.create({ sampleRate: 24000 });
    const eos = player.endOfStream();
    await player.stop();
    await eos; // must not hang
    await player.dispose();
  });

  it('updates state and notifies listeners while ignoring other players', async () => {
    const player = await AudioStreamPlayer.create({ sampleRate: 24000 });
    const playerId = lastPlayerId();
    expect(player.state).toBe('idle');

    const states: PlayerState[] = [];
    const sub = player.onStateChanged((s) => states.push(s));

    backend.emitEvent({ playerId: playerId + 999, event: 'state', state: 'playing' });
    backend.emitEvent({ playerId, event: 'state', state: 'playing' });
    backend.emitEvent({ playerId, event: 'state', state: 'paused' });
    backend.emitEvent({ playerId, event: 'state', state: 'playing' });

    expect(states).toEqual(['playing', 'paused', 'playing']);
    expect(player.state).toBe('playing');

    sub.remove();
    backend.emitEvent({ playerId, event: 'state', state: 'idle' });
    expect(states).toEqual(['playing', 'paused', 'playing']);
    expect(player.state).toBe('idle');

    await player.dispose();
  });

  it('delivers native error events to onError listeners', async () => {
    const player = await AudioStreamPlayer.create({ sampleRate: 24000 });
    const playerId = lastPlayerId();
    const errors: AudioStreamPlayerError[] = [];
    player.onError((err) => errors.push(err));

    backend.emitEvent({
      playerId,
      event: 'error',
      message: 'route change failed',
    });

    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(AudioStreamPlayerError);
    expect(errors[0].code).toBe('audio_stream_player');
    expect(errors[0].message).toBe('route change failed');
    await player.dispose();
  });

  it('surfaces audio_focus_denied from play()', async () => {
    const player = await AudioStreamPlayer.create({ sampleRate: 24000 });
    const err = new Error('focus denied') as Error & { code?: string };
    err.code = 'audio_focus_denied';
    backend.playError = err;

    await expect(player.play()).rejects.toMatchObject({
      name: 'AudioStreamPlayerError',
      code: 'audio_focus_denied',
    });
    await player.dispose();
  });

  it('delivers underrun events to onUnderrun listeners', async () => {
    const player = await AudioStreamPlayer.create({ sampleRate: 24000 });
    const playerId = lastPlayerId();
    let underruns = 0;
    player.onUnderrun(() => {
      underruns += 1;
    });

    backend.emitEvent({ playerId, event: 'underrun' });
    expect(underruns).toBe(1);
    await player.dispose();
  });

  it('reports buffered duration in microseconds and milliseconds', async () => {
    const player = await AudioStreamPlayer.create({ sampleRate: 24000 });
    expect(await player.bufferedDurationMicros()).toBe(1_500_000);
    expect(await player.bufferedDurationMs()).toBe(1500);
    await player.dispose();
  });

  it('clamps volume to 0..1 and rejects NaN', async () => {
    const player = await AudioStreamPlayer.create({ sampleRate: 24000 });
    await player.setVolume(1.7);
    expect(backend.calls.at(-1)?.args[1]).toBe(1);
    await player.setVolume(-0.4);
    expect(backend.calls.at(-1)?.args[1]).toBe(0);
    await expect(player.setVolume(Number.NaN)).rejects.toThrow(RangeError);
    await player.dispose();
  });

  it('rejects further use after dispose() and makes second dispose a no-op', async () => {
    const player = await AudioStreamPlayer.create({ sampleRate: 24000 });
    await player.dispose();
    await expect(player.feed(new Uint8Array([1, 2]))).rejects.toThrow(
      /disposed/
    );
    await expect(player.play()).rejects.toThrow(/disposed/);
    await player.dispose(); // idempotent
    expect(backend.calls.filter((c) => c.method === 'dispose')).toHaveLength(1);
  });
});
