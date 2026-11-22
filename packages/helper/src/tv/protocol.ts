/**
 * Minimal Cast v2 wire protocol: a 4-byte big-endian length followed by a protobuf CastMessage.
 * Only the fields Subtitly uses are implemented (string payloads), by hand, so no dependency is needed.
 *
 *   message CastMessage {
 *     required ProtocolVersion protocol_version = 1;   // 0 = CASTV2_1_0
 *     required string source_id = 2;
 *     required string destination_id = 3;
 *     required string namespace = 4;
 *     required PayloadType payload_type = 5;           // 0 = STRING
 *     optional string payload_utf8 = 6;
 *     optional bytes payload_binary = 7;
 *   }
 */

export interface CastMessage {
  sourceId: string;
  destinationId: string;
  namespace: string;
  /** JSON text for STRING messages. */
  payloadUtf8?: string;
  payloadBinary?: Buffer;
}

function varint(n: number): Buffer {
  const out: number[] = [];
  let v = n >>> 0;
  while (v > 0x7f) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
  return Buffer.from(out);
}

function lenDelimited(tag: number, data: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), varint(data.length), data]);
}

export function encodeCastMessage(m: CastMessage): Buffer {
  const parts: Buffer[] = [
    Buffer.from([0x08, 0x00]), // protocol_version = CASTV2_1_0
    lenDelimited(0x12, Buffer.from(m.sourceId, "utf8")),
    lenDelimited(0x1a, Buffer.from(m.destinationId, "utf8")),
    lenDelimited(0x22, Buffer.from(m.namespace, "utf8")),
    Buffer.from([0x28, m.payloadBinary ? 0x01 : 0x00]), // payload_type
  ];
  if (m.payloadUtf8 !== undefined) parts.push(lenDelimited(0x32, Buffer.from(m.payloadUtf8, "utf8")));
  if (m.payloadBinary) parts.push(lenDelimited(0x3a, m.payloadBinary));
  const body = Buffer.concat(parts);
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length, 0);
  return Buffer.concat([header, body]);
}

function readVarint(buf: Buffer, pos: number): { value: number; next: number } {
  let result = 0;
  let shift = 0;
  let p = pos;
  for (;;) {
    const b = buf[p++];
    if (b === undefined) throw new Error("truncated varint");
    result += (b & 0x7f) * 2 ** shift;
    if ((b & 0x80) === 0) break;
    shift += 7;
  }
  return { value: result, next: p };
}

/** Decode one message body (without the 4-byte length). */
export function decodeCastMessage(body: Buffer): CastMessage {
  const m: CastMessage = { sourceId: "", destinationId: "", namespace: "" };
  let pos = 0;
  while (pos < body.length) {
    const tag = readVarint(body, pos);
    pos = tag.next;
    const field = tag.value >>> 3;
    const wire = tag.value & 7;
    if (wire === 0) {
      pos = readVarint(body, pos).next;
    } else if (wire === 2) {
      const len = readVarint(body, pos);
      const data = body.subarray(len.next, len.next + len.value);
      pos = len.next + len.value;
      if (field === 2) m.sourceId = data.toString("utf8");
      else if (field === 3) m.destinationId = data.toString("utf8");
      else if (field === 4) m.namespace = data.toString("utf8");
      else if (field === 6) m.payloadUtf8 = data.toString("utf8");
      else if (field === 7) m.payloadBinary = Buffer.from(data);
    } else {
      throw new Error(`unsupported wire type ${wire}`);
    }
  }
  return m;
}

/** Splits a byte stream into messages; handles messages split across chunks and several messages in one chunk. */
export class CastFramer {
  private buf: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): CastMessage[] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const out: CastMessage[] = [];
    while (this.buf.length >= 4) {
      const len = this.buf.readUInt32BE(0);
      if (len > 16 * 1024 * 1024) throw new Error("cast message too large");
      if (this.buf.length < 4 + len) break;
      out.push(decodeCastMessage(this.buf.subarray(4, 4 + len)));
      this.buf = this.buf.subarray(4 + len);
    }
    return out;
  }
}
