# audio-stream-player-rn

[![npm version](https://img.shields.io/npm/v/audio-stream-player-rn.svg)](https://www.npmjs.com/package/audio-stream-player-rn)
[![CI](https://github.com/adrianczuczka/audio-stream-player-rn/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/adrianczuczka/audio-stream-player-rn/actions/workflows/ci.yml)
![License](https://img.shields.io/badge/License-MIT-blue.svg)
![Platforms](https://img.shields.io/badge/Platforms-iOS_%7C_Android_%7C_Web-0d9488)

Low-latency raw PCM streaming audio player for React Native and Expo (iOS, Android, Web).
Feed audio byte chunks from a TTS or realtime voice API (OpenAI, ElevenLabs, Cartesia, Google, ...) and hear them as they arrive — no files, no URLs, no waiting for the full response.

```ts
import { AudioStreamPlayer } from 'audio-stream-player-rn';

const player = await AudioStreamPlayer.create({ sampleRate: 24000 });
await player.play();

for await (const chunk of ttsApi.streamAudio(text)) {
  await player.feed(chunk); // Uint8Array or ArrayBuffer of s16le PCM
}

await player.endOfStream(); // resolves when the last sample has played
await player.dispose();
```

<div align="center">

<img src="https://raw.githubusercontent.com/adrianczuczka/audio-stream-player-rn/main/doc/demo.gif" width="320" alt="Example app streaming a jittery TTS-style byte stream, showing the animated buffer wave gauge and underrun recovery">

_The [example app](#example-app) streaming a jittery TTS-style byte stream with live buffered duration, animated wave gauge, and underrun recovery._

</div>

Built with the **Expo Modules API** so raw `Uint8Array` PCM chunks cross directly to Kotlin (`ByteArray`) and Swift (`Data`) without base64 encoding. Works in both **Expo** (dev builds / prebuild) and **bare React Native** apps with `expo-modules-core`.

Sibling packages in the same family sharing the same native engines and lifecycle contract:

- Flutter: [`audio_stream_player`](https://github.com/adrianczuczka/audio_stream_player)
- Kotlin Multiplatform: [`audio-stream-player-kmp`](https://github.com/adrianczuczka/audio-stream-player-kmp)

## Features

- **Any stream rate** — feed 22.05 / 24 / 44.1 / 48 kHz mono or stereo straight from the API; resampling to the hardware rate is native.
- **Chunk-boundary safe** — chunks can split a sample frame anywhere; trailing partial frames are carried automatically.
- **`endOfStream()` promise** — know exactly when the utterance finished playing (for speaking indicators, turn-taking, barge-in).
- **Underrun events + buffered duration** — show buffering UI, tune chunk delivery, or apply backpressure.
- **Pause / resume / stop-and-flush** — interrupt an utterance cleanly (`stop()` is your barge-in primitive).
- **Audio session, focus, interruptions & route changes** — handles iOS `AVAudioSession` (`playback`, `voiceChat`, `manual`), iOS interruptions & AirPods/Bluetooth route changes, and Android `AudioManager` transient audio focus.
- **Multiple concurrent players** — TTS voice and sound effects side by side.

| Platform | Backend                                   | Minimum              |
| -------- | ----------------------------------------- | -------------------- |
| iOS      | `AVAudioEngine` + `AVAudioPlayerNode`     | iOS 15.1             |
| Android  | `AudioTrack` (`MODE_STREAM`, low-latency) | API 24 (Android 7.0) |
| Web      | Web Audio API (`AudioContext`)            | Any modern browser   |

## Installation

### Expo projects

```sh
npx expo install audio-stream-player-rn
```

Because this package includes native iOS and Android audio engines, use a [development build](https://docs.expo.dev/develop/development-builds/introduction/) (`npx expo run:ios` / `npx expo run:android` or EAS Build) rather than Expo Go.

### Bare React Native projects

Install `expo-modules-core` if your project does not already have it (`npx install-expo-modules@latest`), then install this package and run `pod install` in `ios/`:

```sh
npm install audio-stream-player-rn
cd ios && pod install
```

## Usage

### Create a player

```ts
const player = await AudioStreamPlayer.create({
  sampleRate: 24000, // rate of the bytes you feed (4000..384000)
  channels: 1, // 1 (mono) or 2 (stereo), interleaved
  format: 's16le', // 's16le' or 'f32le'
  audioSession: 'playback', // 'playback' | 'voiceChat' | 'manual'
});
```

Pick the `audioSession` configuration that matches your app:

```ts
// TTS playback (default): interrupts/ducks other apps' audio while speaking.
await AudioStreamPlayer.create({ sampleRate: 24000 });

// Realtime voice: plays while a recorder captures the microphone on iOS.
await AudioStreamPlayer.create({
  sampleRate: 24000,
  audioSession: 'voiceChat',
});

// Manual: you manage the iOS audio session and Android audio focus yourself.
await AudioStreamPlayer.create({
  sampleRate: 24000,
  audioSession: 'manual',
});
```

On iOS, the default `'playback'` category stops microphone capture, so a realtime voice app that records while the assistant speaks must use `'voiceChat'` or `'manual'`. With `'voiceChat'`, the player activates the iOS session but never deactivates it on idle (because deactivating would also stop your recorder).

### Stream an utterance

```ts
await player.play(); // safe before any data arrives
for await (const chunk of source) {
  await player.feed(chunk);
}
await player.endOfStream(); // resolves after the last sample plays
```

After the drain the player returns to `'idle'` and can be fed the next utterance.

### Observe playback

```ts
const stateSub = player.onStateChanged((state) => {
  // 'idle' | 'playing' | 'paused'
});

const underrunSub = player.onUnderrun(() => {
  // buffer starved mid-stream; resumes automatically when more chunks arrive
});

const errorSub = player.onError((error) => {
  // native playback errors (e.g. AudioTrack write error, failed route-change restart)
});

const bufferedMs = await player.bufferedDurationMs();

// Clean up listeners when done:
stateSub.remove();
underrunSub.remove();
errorSub.remove();
```

### Interrupt & clean up

```ts
await player.pause(); // keeps buffered audio; resume with play()
await player.stop(); // discards buffered audio, resolves endOfStream(), returns to 'idle'
await player.dispose(); // releases native resources
```

## Notes

- **Unbounded buffering**: If your source outruns playback for minutes, poll `bufferedDurationMs()` and throttle reads.
- **Audio focus & other apps' audio**: `play()` activates the iOS audio session or requests transient Android audio focus (`AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK`), pausing/ducking other apps' audio. About 1 second after every player is idle, Android focus is abandoned and (in `'playback'` mode) the iOS session is deactivated so other apps resume. `play()` rejects with `AudioStreamPlayerError` (`code === 'audio_focus_denied'` on Android) if the system refuses (e.g. during a phone call).
- **Interruptions**: Phone calls, Siri, or another app taking focus move a playing player to `'paused'`. When a transient interruption ends and the system indicates playback may resume (iOS `.shouldResume` / Android `AUDIOFOCUS_GAIN`), the player resumes automatically. Permanent losses stay paused until you call `play()`.
- **Route changes**: Connecting or disconnecting headphones, AirPods, or a Bluetooth speaker mid-utterance restarts `AVAudioEngine` automatically on iOS. If restarting fails, the player moves to `'paused'` and reports the error via `onError`.
- **Raw PCM only**: Bytes must be interleaved little-endian PCM (`s16le` or `f32le`). MP3, AAC, Opus, and WAV headers cannot be fed directly.
- **Web autoplay policy**: Browsers block audio until the page has had a user gesture; make the first `play()` call from an input handler. Sample rates of 8000–96000 Hz are guaranteed by the Web Audio spec.

## Example app

The [`example/`](example/) Expo app streams a synthesized jittery TTS-style utterance end-to-end with a live buffer gauge, underrun counter, jitter toggle, volume selector, and audio session switcher:

```sh
npm run build
cd example
npm install
npx expo start --web   # Web (Web Audio API)
npx expo run:android   # Android (AudioTrack)
npx expo run:ios       # iOS (AVAudioEngine)
```

## License

[MIT](LICENSE)
