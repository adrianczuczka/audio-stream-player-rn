/**
 * Buffers trailing partial PCM frames across arbitrary chunk boundaries so
 * downstream backends always receive whole interleaved frames.
 */
export class FrameAligner {
  private readonly frameBytes: number;
  private carry: Uint8Array = new Uint8Array(0);

  constructor(frameBytes: number) {
    if (!Number.isInteger(frameBytes) || frameBytes <= 0) {
      throw new RangeError(`frameBytes must be a positive integer: ${frameBytes}`);
    }
    this.frameBytes = frameBytes;
  }

  /**
   * Prepends any carried bytes to [chunk], holds back any trailing partial
   * frame, and returns a compact, frame-aligned Uint8Array (possibly empty).
   */
  align(chunk: Uint8Array): Uint8Array {
    if (chunk.byteLength === 0) {
      return new Uint8Array(0);
    }

    let combined: Uint8Array;
    if (this.carry.byteLength === 0) {
      combined = chunk;
    } else {
      combined = new Uint8Array(this.carry.byteLength + chunk.byteLength);
      combined.set(this.carry, 0);
      combined.set(chunk, this.carry.byteLength);
    }

    const remainder = combined.byteLength % this.frameBytes;
    const alignedLength = combined.byteLength - remainder;

    // Copy the remainder so mutating the caller's input buffer later cannot
    // corrupt carried bytes.
    this.carry =
      remainder === 0 ? new Uint8Array(0) : combined.slice(alignedLength);

    if (alignedLength === 0) {
      return new Uint8Array(0);
    }

    // Pass a compact Uint8Array whose byteOffset is 0 and byteLength equals
    // its backing buffer length, ensuring every JSI TypedArray bridge reads
    // only the aligned slice.
    if (
      combined.byteOffset === 0 &&
      alignedLength === combined.buffer.byteLength
    ) {
      return combined;
    }
    return combined.slice(0, alignedLength);
  }

  /** Discards any held-back partial frame. */
  reset(): void {
    this.carry = new Uint8Array(0);
  }
}
