import { describe, expect, it } from 'vitest';

import { FrameAligner } from '../FrameAligner';

describe('FrameAligner', () => {
  it('passes aligned chunks through unchanged', () => {
    const aligner = new FrameAligner(2);
    const input = new Uint8Array([1, 2, 3, 4]);
    const out = aligner.align(input);
    expect(Array.from(out)).toEqual([1, 2, 3, 4]);
    expect(out.byteOffset).toBe(0);
    expect(out.byteLength).toBe(out.buffer.byteLength);
  });

  it('carries partial frames across chunk boundaries', () => {
    const aligner = new FrameAligner(2);
    expect(Array.from(aligner.align(new Uint8Array([1, 2, 3])))).toEqual([1, 2]);
    expect(Array.from(aligner.align(new Uint8Array([4, 5, 6])))).toEqual([
      3, 4, 5, 6,
    ]);
  });

  it('holds chunks smaller than one frame until enough bytes arrive', () => {
    const aligner = new FrameAligner(8); // f32le stereo
    expect(aligner.align(new Uint8Array([1, 2, 3])).byteLength).toBe(0);
    expect(aligner.align(new Uint8Array([4, 5])).byteLength).toBe(0);
    expect(
      Array.from(aligner.align(new Uint8Array([6, 7, 8, 9])))
    ).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(
      Array.from(aligner.align(new Uint8Array([10, 11, 12, 13, 14, 15, 16])))
    ).toEqual([9, 10, 11, 12, 13, 14, 15, 16]);
  });

  it('isolates carried bytes from later mutations of the input buffer', () => {
    const aligner = new FrameAligner(4);
    const input = new Uint8Array([10, 20, 30, 40, 50, 60]);
    expect(Array.from(aligner.align(input))).toEqual([10, 20, 30, 40]);
    input.fill(0);
    expect(Array.from(aligner.align(new Uint8Array([70, 80])))).toEqual([
      50, 60, 70, 80,
    ]);
  });

  it('returns a compact Uint8Array for subarray inputs with non-zero byteOffset', () => {
    const aligner = new FrameAligner(2);
    const backing = new Uint8Array([99, 1, 2, 3, 4, 88]);
    const view = backing.subarray(1, 5);
    const out = aligner.align(view);
    expect(Array.from(out)).toEqual([1, 2, 3, 4]);
    expect(out.byteOffset).toBe(0);
    expect(out.byteLength).toBe(out.buffer.byteLength);
  });

  it('discards carried bytes on reset()', () => {
    const aligner = new FrameAligner(4);
    expect(aligner.align(new Uint8Array([1, 2])).byteLength).toBe(0);
    aligner.reset();
    expect(Array.from(aligner.align(new Uint8Array([3, 4, 5, 6])))).toEqual([
      3, 4, 5, 6,
    ]);
  });

  it('rejects non-positive frame sizes', () => {
    expect(() => new FrameAligner(0)).toThrow(RangeError);
    expect(() => new FrameAligner(-2)).toThrow(RangeError);
  });
});
