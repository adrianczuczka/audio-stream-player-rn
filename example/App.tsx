import { StatusBar } from 'expo-status-bar';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Platform,
  Pressable,
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
} from 'react-native';
import {
  AudioStreamPlayer,
  type AudioSessionConfig,
  type PlayerState,
} from 'audio-stream-player-rn';

import { SAMPLE_RATE, synthesizeUtterance } from './src/utteranceSynth';

const SESSION_MODES: AudioSessionConfig[] = ['playback', 'voiceChat', 'manual'];
const VOLUME_STEPS = [0, 0.25, 0.5, 0.75, 1.0];
const BAR_COUNT = 28;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export default function App() {
  const playerRef = useRef<AudioStreamPlayer | null>(null);
  const streamingRef = useRef(false);
  const jitterRef = useRef(true);

  const [ready, setReady] = useState(false);
  const [playerState, setPlayerState] = useState<PlayerState>('idle');
  const [bufferedMs, setBufferedMs] = useState(0);
  const [underruns, setUnderruns] = useState(0);
  const [volume, setVolume] = useState(1.0);
  const [streaming, setStreaming] = useState(false);
  const [simulateJitter, setSimulateJitter] = useState(true);
  const [audioSession, setAudioSession] =
    useState<AudioSessionConfig>('playback');
  const [log, setLog] = useState<string[]>([]);

  const addLog = useCallback((message: string) => {
    setLog((prev) => [message, ...prev].slice(0, 30));
  }, []);

  useEffect(() => {
    jitterRef.current = simulateJitter;
  }, [simulateJitter]);

  useEffect(() => {
    let cancelled = false;
    let stateSub: { remove(): void } | null = null;
    let underrunSub: { remove(): void } | null = null;
    let errorSub: { remove(): void } | null = null;
    let timer: ReturnType<typeof setInterval> | null = null;

    setReady(false);
    setPlayerState('idle');
    setBufferedMs(0);

    (async () => {
      try {
        const player = await AudioStreamPlayer.create({
          sampleRate: SAMPLE_RATE,
          audioSession,
        });
        if (cancelled) {
          await player.dispose();
          return;
        }
        playerRef.current = player;
        await player.setVolume(volume);

        stateSub = player.onStateChanged((next) => {
          setPlayerState(next);
          addLog(`state → ${next}`);
        });
        underrunSub = player.onUnderrun(() => {
          setUnderruns((n) => n + 1);
          addLog('underrun (buffer starved)');
        });
        errorSub = player.onError((err) => {
          addLog(`error [${err.code}]: ${err.message}`);
        });

        timer = setInterval(async () => {
          const p = playerRef.current;
          if (!p) return;
          try {
            const ms = await p.bufferedDurationMs();
            if (!cancelled) setBufferedMs(ms);
          } catch {
            // Player disposed during poll.
          }
        }, 100);

        addLog(`created (${SAMPLE_RATE}Hz s16le, session=${audioSession})`);
        setReady(true);
      } catch (err) {
        addLog(`create failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    })();

    return () => {
      cancelled = true;
      streamingRef.current = false;
      setStreaming(false);
      if (timer) clearInterval(timer);
      stateSub?.remove();
      underrunSub?.remove();
      errorSub?.remove();
      const old = playerRef.current;
      playerRef.current = null;
      old?.dispose().catch(() => {});
    };
  }, [audioSession, addLog]);

  const streamUtterance = useCallback(async () => {
    const player = playerRef.current;
    if (!player || streamingRef.current) return;
    streamingRef.current = true;
    setStreaming(true);
    addLog('streaming utterance...');
    try {
      await player.play();
      const chunks = synthesizeUtterance();
      for (const chunk of chunks) {
        if (!streamingRef.current) return;
        await player.feed(chunk);
        if (jitterRef.current) {
          // Chunks carry ~100ms of audio but arrive every 50-120ms, so the
          // buffer slowly builds; an occasional 400ms hiccup drains it and
          // demonstrates underrun recovery.
          const hiccup = Math.random() < 0.1;
          const delayMs = hiccup ? 400 : 50 + Math.floor(Math.random() * 70);
          await sleep(delayMs);
        }
        if (!streamingRef.current) return;
      }
      addLog('end of stream, awaiting drain...');
      await player.endOfStream();
      addLog('drained: utterance fully played');
    } catch (err) {
      addLog(`error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      streamingRef.current = false;
      setStreaming(false);
    }
  }, [addLog]);

  const handlePauseResume = useCallback(async () => {
    const player = playerRef.current;
    if (!player) return;
    try {
      if (playerState === 'playing') {
        await player.pause();
      } else if (playerState === 'paused') {
        await player.play();
      }
    } catch (err) {
      addLog(`error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [playerState, addLog]);

  const handleStop = useCallback(async () => {
    streamingRef.current = false;
    setStreaming(false);
    try {
      await playerRef.current?.stop();
    } catch (err) {
      addLog(`stop error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [addLog]);

  const handleVolumeChange = useCallback(async (next: number) => {
    setVolume(next);
    try {
      await playerRef.current?.setVolume(next);
    } catch {
      // Ignore if player is recreating.
    }
  }, []);

  const amplitude = Math.min(bufferedMs / 300, 1);

  return (
    <SafeAreaView style={styles.safe}>
      <StatusBar style="dark" />
      <View style={styles.container}>
        <Text style={styles.title}>audio-stream-player-rn</Text>

        {!ready ? (
          <View style={styles.loading}>
            <ActivityIndicator size="large" color="#0d9488" />
          </View>
        ) : (
          <>
            <View style={styles.metricsRow}>
              <View
                style={[
                  styles.chip,
                  playerState === 'playing'
                    ? styles.chipPlaying
                    : playerState === 'paused'
                      ? styles.chipPaused
                      : styles.chipIdle,
                ]}
              >
                <Text style={styles.chipText}>{playerState}</Text>
              </View>
              <Text style={styles.metric}>
                buffered: {(bufferedMs / 1000).toFixed(2)}s
              </Text>
              <Text style={styles.metric}>underruns: {underruns}</Text>
            </View>

            <BufferWave amplitude={amplitude} active={playerState === 'playing'} />

            <View style={styles.controlsRow}>
              <Pressable
                style={({ pressed }) => [
                  styles.primaryButton,
                  streaming && styles.buttonDisabled,
                  pressed && !streaming && styles.buttonPressed,
                ]}
                disabled={streaming}
                onPress={streamUtterance}
              >
                <Text style={styles.primaryButtonText}>
                  {streaming ? 'Streaming...' : 'Stream utterance'}
                </Text>
              </Pressable>

              <Pressable
                style={({ pressed }) => [
                  styles.secondaryButton,
                  playerState === 'idle' && styles.buttonDisabled,
                  pressed && playerState !== 'idle' && styles.buttonPressed,
                ]}
                disabled={playerState === 'idle'}
                onPress={handlePauseResume}
              >
                <Text style={styles.secondaryButtonText}>
                  {playerState === 'playing' ? 'Pause' : 'Resume'}
                </Text>
              </Pressable>

              <Pressable
                style={({ pressed }) => [
                  styles.secondaryButton,
                  playerState === 'idle' && styles.buttonDisabled,
                  pressed && playerState !== 'idle' && styles.buttonPressed,
                ]}
                disabled={playerState === 'idle'}
                onPress={handleStop}
              >
                <Text style={styles.secondaryButtonText}>Stop</Text>
              </Pressable>
            </View>

            <View style={styles.settingRow}>
              <Text style={styles.settingLabel}>Simulate network jitter</Text>
              <Switch
                value={simulateJitter}
                onValueChange={setSimulateJitter}
                trackColor={{ false: '#cbd5e1', true: '#5eead4' }}
                thumbColor={simulateJitter ? '#0d9488' : '#f8fafc'}
              />
            </View>

            <View style={styles.sectionBlock}>
              <Text style={styles.settingLabel}>
                Volume: {Math.round(volume * 100)}%
              </Text>
              <View style={styles.segmentedRow}>
                {VOLUME_STEPS.map((step) => {
                  const selected = Math.abs(volume - step) < 0.01;
                  return (
                    <Pressable
                      key={step}
                      style={[
                        styles.segmentButton,
                        selected && styles.segmentButtonSelected,
                      ]}
                      onPress={() => handleVolumeChange(step)}
                    >
                      <Text
                        style={[
                          styles.segmentText,
                          selected && styles.segmentTextSelected,
                        ]}
                      >
                        {Math.round(step * 100)}%
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            <View style={styles.sectionBlock}>
              <Text style={styles.settingLabel}>Audio session</Text>
              <View style={styles.segmentedRow}>
                {SESSION_MODES.map((mode) => {
                  const selected = audioSession === mode;
                  return (
                    <Pressable
                      key={mode}
                      style={[
                        styles.segmentButton,
                        selected && styles.segmentButtonSelected,
                      ]}
                      onPress={() => setAudioSession(mode)}
                    >
                      <Text
                        style={[
                          styles.segmentText,
                          selected && styles.segmentTextSelected,
                        ]}
                      >
                        {mode}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            <View style={styles.divider} />

            <ScrollView style={styles.logBox}>
              {log.map((entry, idx) => (
                <Text key={`${idx}-${entry}`} style={styles.logLine}>
                  {entry}
                </Text>
              ))}
            </ScrollView>
          </>
        )}
      </View>
    </SafeAreaView>
  );
}

function BufferWave({
  amplitude,
  active,
}: {
  amplitude: number;
  active: boolean;
}) {
  const [phase, setPhase] = useState(0);

  useEffect(() => {
    const id = setInterval(() => {
      setPhase((p) => (p + 0.18) % (Math.PI * 2));
    }, 50);
    return () => clearInterval(id);
  }, []);

  return (
    <View style={styles.waveBox}>
      {Array.from({ length: BAR_COUNT }, (_, idx) => {
        const t = idx / (BAR_COUNT - 1);
        const taper = Math.sin(Math.PI * t);
        const wave = Math.abs(Math.sin(2 * Math.PI * 2 * t - phase));
        const height = 4 + amplitude * 36 * taper * (0.35 + 0.65 * wave);
        return (
          <View
            key={idx}
            style={[
              styles.waveBar,
              {
                height,
                opacity: active || amplitude > 0.01 ? 0.35 + 0.65 * taper : 0.25,
              },
            ]}
          />
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  safe: {
    flex: 1,
    backgroundColor: '#f8fafc',
  },
  container: {
    flex: 1,
    paddingHorizontal: 16,
    paddingTop: Platform.OS === 'android' ? 40 : 12,
    paddingBottom: 16,
    maxWidth: 560,
    width: '100%',
    alignSelf: 'center',
  },
  title: {
    fontSize: 22,
    fontWeight: '700',
    color: '#0f172a',
    marginBottom: 16,
  },
  loading: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
  },
  metricsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 10,
  },
  chip: {
    paddingHorizontal: 12,
    paddingVertical: 5,
    borderRadius: 999,
  },
  chipIdle: { backgroundColor: '#e2e8f0' },
  chipPlaying: { backgroundColor: '#ccfbf1' },
  chipPaused: { backgroundColor: '#fef3c7' },
  chipText: {
    fontSize: 13,
    fontWeight: '600',
    color: '#0f172a',
  },
  metric: {
    fontSize: 14,
    color: '#334155',
    fontVariant: ['tabular-nums'],
  },
  waveBox: {
    height: 48,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 4,
    marginBottom: 16,
    backgroundColor: '#f1f5f9',
    borderRadius: 12,
  },
  waveBar: {
    width: 4,
    borderRadius: 2,
    backgroundColor: '#0d9488',
  },
  controlsRow: {
    flexDirection: 'row',
    gap: 8,
    marginBottom: 14,
  },
  primaryButton: {
    flex: 1,
    backgroundColor: '#0d9488',
    paddingVertical: 12,
    paddingHorizontal: 14,
    borderRadius: 10,
    alignItems: 'center',
  },
  primaryButtonText: {
    color: '#ffffff',
    fontWeight: '600',
    fontSize: 15,
  },
  secondaryButton: {
    backgroundColor: '#e2e8f0',
    paddingVertical: 12,
    paddingHorizontal: 14,
    borderRadius: 10,
    alignItems: 'center',
  },
  secondaryButtonText: {
    color: '#0f172a',
    fontWeight: '600',
    fontSize: 14,
  },
  buttonDisabled: {
    opacity: 0.45,
  },
  buttonPressed: {
    opacity: 0.8,
  },
  settingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 12,
  },
  sectionBlock: {
    marginBottom: 12,
    gap: 6,
  },
  settingLabel: {
    fontSize: 14,
    fontWeight: '500',
    color: '#1e293b',
  },
  segmentedRow: {
    flexDirection: 'row',
    gap: 6,
  },
  segmentButton: {
    flex: 1,
    paddingVertical: 7,
    borderRadius: 8,
    backgroundColor: '#e2e8f0',
    alignItems: 'center',
  },
  segmentButtonSelected: {
    backgroundColor: '#0d9488',
  },
  segmentText: {
    fontSize: 13,
    fontWeight: '600',
    color: '#334155',
  },
  segmentTextSelected: {
    color: '#ffffff',
  },
  divider: {
    height: 1,
    backgroundColor: '#cbd5e1',
    marginVertical: 10,
  },
  logBox: {
    flex: 1,
  },
  logLine: {
    fontFamily: Platform.select({
      ios: 'Menlo',
      android: 'monospace',
      default: 'monospace',
    }),
    fontSize: 12,
    color: '#334155',
    marginBottom: 3,
  },
});
