import { NativeModule, registerWebModule } from 'expo-modules-core';

import {
  AudioStreamPlayerError,
  type AudioSessionConfig,
  type AudioStreamPlayerBackend,
  type AudioStreamPlayerModuleEvents,
  type PcmFormat,
} from './types';
import { WebPcmPlayer, type AudioContextLike } from './WebPcmPlayer';

/**
 * Web implementation of the AudioStreamPlayer Expo module, backed by the
 * browser Web Audio API.
 */
export class AudioStreamPlayerWebModule
  extends NativeModule<AudioStreamPlayerModuleEvents>
  implements AudioStreamPlayerBackend
{
  private readonly players = new Map<number, WebPcmPlayer>();
  private createAudioContext?: () => AudioContextLike;

  /** @internal Overrides AudioContext creation in tests. */
  setAudioContextFactoryForTesting(factory?: () => AudioContextLike): void {
    this.createAudioContext = factory;
  }

  async create(
    playerId: number,
    sampleRate: number,
    channels: number,
    format: PcmFormat,
    _audioSession: AudioSessionConfig
  ): Promise<void> {
    const existing = this.players.get(playerId);
    if (existing) {
      existing.release();
      this.players.delete(playerId);
    }

    try {
      const player = new WebPcmPlayer({
        sampleRate,
        channels,
        isFloat: format === 'f32le',
        createAudioContext: this.createAudioContext,
        emit: (event) => {
          this.emit('onPlayerEvent', { playerId, ...event });
        },
      });
      this.players.set(playerId, player);
    } catch (error) {
      throw new AudioStreamPlayerError(
        'audio_stream_player',
        error instanceof Error ? error.message : String(error)
      );
    }
  }

  async feed(playerId: number, data: Uint8Array): Promise<void> {
    this.requirePlayer(playerId).feed(data);
  }

  async play(playerId: number): Promise<void> {
    this.requirePlayer(playerId).play();
  }

  async pause(playerId: number): Promise<void> {
    this.requirePlayer(playerId).pause();
  }

  async stop(playerId: number): Promise<void> {
    this.requirePlayer(playerId).stop();
  }

  async endOfStream(playerId: number): Promise<void> {
    this.requirePlayer(playerId).endOfStream();
  }

  async setVolume(playerId: number, volume: number): Promise<void> {
    this.requirePlayer(playerId).setVolume(volume);
  }

  async bufferedDurationMicros(playerId: number): Promise<number> {
    return this.requirePlayer(playerId).bufferedDurationMicros();
  }

  async dispose(playerId: number): Promise<void> {
    const player = this.players.get(playerId);
    if (!player) return;
    this.players.delete(playerId);
    player.release();
  }

  private requirePlayer(playerId: number): WebPcmPlayer {
    const player = this.players.get(playerId);
    if (!player) {
      throw new AudioStreamPlayerError(
        'not_found',
        `No player with id ${playerId}`
      );
    }
    return player;
  }
}

export default registerWebModule(
  AudioStreamPlayerWebModule,
  'AudioStreamPlayer'
);
