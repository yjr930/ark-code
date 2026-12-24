import { Buffer } from "node:buffer";

/** Absolute offsets and ring positions count UTF-16 code units, as in String.slice. */
export class TerminalHistory {
  private readonly capacity: number;
  private buffer: Buffer | undefined;
  private end = 0;

  constructor(capacity = 1024 * 1024) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) {
      throw new RangeError("Terminal history capacity must be a positive safe integer");
    }
    this.capacity = capacity;
  }

  get offset(): number {
    return this.end;
  }

  get allocatedBytes(): number {
    return this.buffer?.byteLength ?? 0;
  }

  append(data: string): void {
    if (!data.length) return;
    const end = this.end + data.length;
    const suffix = data.length > this.capacity ? data.slice(-this.capacity) : data;
    const buffer = this.ensureBuffer(Math.min(end, this.capacity));
    const position = (end - suffix.length) % this.capacity;
    const first = Math.min(suffix.length, this.capacity - position);
    buffer.write(suffix, position * 2, first * 2, "utf16le");
    if (first < suffix.length) {
      buffer.write(suffix.slice(first), 0, "utf16le");
    }
    this.end = end;
  }

  replay(requested: number): { data: string; offset: number; historyStart?: number } {
    const offset = this.end;
    if (!Number.isSafeInteger(requested) || requested < 0 || requested > offset) {
      throw new RangeError("Terminal offset must be a non-negative integer within the output history");
    }
    if (!this.buffer || requested === offset) return { data: "", offset };

    const oldest = Math.max(0, offset - this.capacity);
    let start = Math.max(requested, oldest);
    if (requested < oldest) {
      // Only a truncated replay may discard a leading low surrogate.
      const unit = this.buffer.readUInt16LE((start % this.capacity) * 2);
      if (unit >= 0xdc00 && unit <= 0xdfff) start++;
    }

    const position = start % this.capacity;
    const length = offset - start;
    const first = Math.min(length, this.capacity - position);
    let data = this.buffer.toString("utf16le", position * 2, (position + first) * 2);
    if (first < length) {
      data += this.buffer.toString("utf16le", 0, (length - first) * 2);
    }
    return requested < oldest ? { data, offset, historyStart: start } : { data, offset };
  }

  clear(): void {
    this.buffer = undefined;
    this.end = 0;
  }

  private ensureBuffer(required: number): Buffer {
    let size = this.buffer ? this.buffer.length / 2 : 0;
    if (this.buffer && size >= required) return this.buffer;
    size = size || Math.min(1024, this.capacity);
    while (size < required) size = Math.min(size * 2, this.capacity);
    const next = Buffer.allocUnsafe(size * 2);
    // Wrapping starts only at full capacity, so the written prefix is still contiguous.
    this.buffer?.copy(next, 0, 0, this.end * 2);
    this.buffer = next;
    return next;
  }
}
