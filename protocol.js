// Provisional framing. Replace with the verified V7 specification before hardware use.
export function fnv1a(bytes) {
  let hash = 2166136261;
  for (const byte of bytes) hash = Math.imul(hash ^ byte, 16777619) >>> 0;
  return hash;
}

export class PacketParser {
  constructor(onPacket, onError = () => {}) {
    this.buffer = Buffer.alloc(0);
    this.onPacket = onPacket;
    this.onError = onError;
  }
  push(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 8) {
      const pos = this.buffer.indexOf('ICUP');
      if (pos < 0) { this.buffer = this.buffer.subarray(-3); return; }
      if (pos) this.buffer = this.buffer.subarray(pos);
      if (this.buffer.length < 8) return;
      const size = this.buffer.readUInt32LE(4);
      // A zero-length JPEG is a prediction-only packet. Its checksum is FNV-1a of an empty byte array.
      if (size > 4_000_000) { this.buffer = this.buffer.subarray(1); continue; }
      if (this.buffer.length < 16 + size) return;
      const checksum = this.buffer.readUInt32LE(8 + size);
      const jsonSize = this.buffer.readUInt32LE(12 + size);
      if (jsonSize > 65536) { this.buffer = this.buffer.subarray(1); continue; }
      if (this.buffer.length < 16 + size + jsonSize) return;
      const jpeg = this.buffer.subarray(8, 8 + size);
      const json = this.buffer.subarray(16 + size, 16 + size + jsonSize);
      this.buffer = this.buffer.subarray(16 + size + jsonSize);
      if (fnv1a(jpeg) !== checksum || (size > 0 && (jpeg[0] !== 0xff || jpeg[1] !== 0xd8))) {
        this.onError('Invalid JPEG or checksum'); continue;
      }
      try {
        const prediction = JSON.parse(json.toString('utf8'));
        if (!prediction || typeof prediction !== 'object' || Array.isArray(prediction)) throw new Error();
        this.onPacket(size > 0 ? Buffer.from(jpeg) : null, prediction);
      } catch { this.onError('Invalid prediction packet'); }
    }
  }
}
