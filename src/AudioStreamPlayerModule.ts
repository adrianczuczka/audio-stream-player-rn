import { NativeModule, requireNativeModule } from 'expo-modules-core';

import type {
  AudioSessionConfig,
  AudioStreamPlayerBackend,
  AudioStreamPlayerModuleEvents,
  PcmFormat,
} from './types';

declare class AudioStreamPlayerNativeModule
  extends NativeModule<AudioStreamPlayerModuleEvents>
  implements AudioStreamPlayerBackend
{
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
}

export default requireNativeModule<AudioStreamPlayerNativeModule>(
  'AudioStreamPlayer'
);
