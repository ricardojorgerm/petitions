// SPDX-License-Identifier: EUPL-1.2
// SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

/** One journal block: a header (marker, ordinal, payload length), the records, random filler up to the fixed size, a CRC-32. */
import { randomFillSync } from "node:crypto";
import { crc32 } from "node:zlib";

/** The smallest block that one signature fits in, so a second with one signature or none looks like any other. */
export const BLOCK_BYTES = 4096;
const MARKER = Buffer.from("PTJ1");
const ORDINAL_AT = MARKER.length;
const PAYLOAD_LENGTH_AT = ORDINAL_AT + 8;
const HEADER_BYTES = PAYLOAD_LENGTH_AT + 4;
const RECORD_LENGTH_BYTES = 4;
const CHECKSUM_BYTES = 4;

/** The block numbered `ordinal` holding `records`: `BLOCK_BYTES` long, or longer when the records need it. */
export function encodeBlock(ordinal: bigint, records: readonly Uint8Array[]): Buffer {
  const payloadBytes = records.reduce((bytes, record) => bytes + RECORD_LENGTH_BYTES + record.length, 0);
  const block = Buffer.allocUnsafe(Math.max(BLOCK_BYTES, HEADER_BYTES + payloadBytes + CHECKSUM_BYTES));
  MARKER.copy(block);
  block.writeBigUInt64BE(ordinal, ORDINAL_AT);
  block.writeUInt32BE(payloadBytes, PAYLOAD_LENGTH_AT);
  let offset = HEADER_BYTES;
  for (const record of records) {
    offset = block.writeUInt32BE(record.length, offset);
    block.set(record, offset);
    offset += record.length;
  }
  // Random rather than zeros: a compressing filesystem would otherwise store a quiet block smaller than a busy one.
  const checksumAt = block.length - CHECKSUM_BYTES;
  randomFillSync(block, offset, checksumAt - offset);
  block.writeUInt32BE(crc32(block.subarray(0, checksumAt)), checksumAt);
  return block;
}

/** The ordinal and records of a block. Throws for a block that is not whole as written: damage is never read as data. */
export function decodeBlock(block: Buffer): { ordinal: bigint; records: Buffer[] } {
  const checksumAt = block.length - CHECKSUM_BYTES;
  const whole =
    checksumAt >= HEADER_BYTES &&
    block.subarray(0, MARKER.length).equals(MARKER) &&
    HEADER_BYTES + block.readUInt32BE(PAYLOAD_LENGTH_AT) <= checksumAt &&
    crc32(block.subarray(0, checksumAt)) === block.readUInt32BE(checksumAt);
  if (!whole) throw new Error("a block of the scratch journal is damaged");
  const payloadEnd = HEADER_BYTES + block.readUInt32BE(PAYLOAD_LENGTH_AT);
  const records: Buffer[] = [];
  for (let offset = HEADER_BYTES; offset < payloadEnd;) {
    const length = block.readUInt32BE(offset);
    offset += RECORD_LENGTH_BYTES;
    records.push(block.subarray(offset, offset + length));
    offset += length;
  }
  return { ordinal: block.readBigUInt64BE(ORDINAL_AT), records };
}
