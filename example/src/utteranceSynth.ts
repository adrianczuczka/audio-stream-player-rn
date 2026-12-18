export const SAMPLE_RATE = 24_000;

/**
 * Robot-speech synthesis: pitched tone bursts with speech-like cadence,
 * enveloped to avoid clicks, chunked into ~100ms s16le mono buffers —
 * matching the shape and pacing of audio coming out of a streaming TTS API.
 */
export function synthesizeUtterance(): Uint8Array[] {
  const chunkFrames = Math.floor(SAMPLE_RATE / 10);
  const pentatonic = [220.0, 247.5, 277.2, 330.0, 370.0];
  const syllables = 6 + Math.floor(Math.random() * 6);
  const samples: number[] = [];

  for (let s = 0; s < syllables; s++) {
    const f = pentatonic[Math.floor(Math.random() * pentatonic.length)];
    const durMs = 120 + Math.floor(Math.random() * 180);
    const n = Math.floor((SAMPLE_RATE * durMs) / 1000);
    for (let i = 0; i < n; i++) {
      const t = i / SAMPLE_RATE;
      const envelope = Math.sin((Math.PI * i) / n); // smooth attack/decay
      const vibrato = 1 + 0.01 * Math.sin(2 * Math.PI * 6 * t);
      samples.push(
        0.5 *
          envelope *
          (Math.sin(2 * Math.PI * f * vibrato * t) +
            0.4 * Math.sin(2 * Math.PI * 2 * f * t) +
            0.15 * Math.sin(2 * Math.PI * 3 * f * t))
      );
    }
    // Inter-syllable gap.
    const gapFrames = Math.floor(
      (SAMPLE_RATE * (30 + Math.floor(Math.random() * 70))) / 1000
    );
    for (let g = 0; g < gapFrames; g++) {
      samples.push(0);
    }
  }

  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < samples.length; offset += chunkFrames) {
    const end = Math.min(offset + chunkFrames, samples.length);
    const frameCount = end - offset;
    const buffer = new ArrayBuffer(frameCount * 2);
    const view = new DataView(buffer);
    for (let i = 0; i < frameCount; i++) {
      const clamped = Math.max(-1, Math.min(1, samples[offset + i]));
      view.setInt16(i * 2, Math.round(clamped * 32767), true);
    }
    chunks.push(new Uint8Array(buffer));
  }
  return chunks;
}
