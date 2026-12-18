# Changelog

## 0.1.0

Initial React Native / Expo Modules port of `audio_stream_player` (feature parity with Flutter `v1.2.0`):

- Low-latency raw PCM streaming (`s16le` and `f32le`, mono or stereo, any sample rate) across iOS (`AVAudioEngine`), Android (`AudioTrack`), and Web (`AudioContext`).
- Direct `Uint8Array` / `ArrayBuffer` transfer via Expo Modules API (Kotlin `ByteArray`, Swift `Data`, zero base64 encoding).
- `FrameAligner` for chunk-boundary-safe partial frame carrying.
- `endOfStream()` drain promise, `bufferedDurationMs()` / `bufferedDurationMicros()`, `pause()`, `stop()`, `setVolume()`, `dispose()`, and `onStateChanged` / `onUnderrun` / `onError` subscriptions.
- Full `audioSession` support (`'playback'`, `'voiceChat'`, `'manual'`), iOS interruption & route-change recovery, delayed idle engine/session teardown, and Android transient audio focus management.
