import { deflateRawSync } from "node:zlib";

/**
 * The parts of a saved Plan that the Runner reads, for tests with a fake `tofu`:
 * a first State and a root without module calls. `label` tells two Plans apart.
 */
export function savedPlanFixture(label = "opaque native plan fixture"): Uint8Array<ArrayBuffer> {
  const encoder = new TextEncoder();
  const entries = [
    { name: "tfplan", text: label },
    { name: "tfstate", text: '{"lineage":"","serial":0}' },
    { name: "tfconfig/modules.json", text: '[{"Key":"","Source":"","Dir":"."}]' },
  ];
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = encoder.encode(entry.name);
    const body = encoder.encode(entry.text);
    const compressed = new Uint8Array(deflateRawSync(body));
    const checksum = crc32(body);
    const local = new Uint8Array(30 + name.length + compressed.length);
    const localView = new DataView(local.buffer);
    localView.setUint32(0, 0x04034b50, true);
    localView.setUint16(8, 8, true);
    localView.setUint32(14, checksum, true);
    localView.setUint32(18, compressed.length, true);
    localView.setUint32(22, body.length, true);
    localView.setUint16(26, name.length, true);
    local.set(name, 30);
    local.set(compressed, 30 + name.length);

    const central = new Uint8Array(46 + name.length);
    const centralView = new DataView(central.buffer);
    centralView.setUint32(0, 0x02014b50, true);
    centralView.setUint16(10, 8, true);
    centralView.setUint32(16, checksum, true);
    centralView.setUint32(20, compressed.length, true);
    centralView.setUint32(24, body.length, true);
    centralView.setUint16(28, name.length, true);
    centralView.setUint32(42, offset, true);
    central.set(name, 46);
    localParts.push(local);
    centralParts.push(central);
    offset += local.length;
  }

  const directoryLength = centralParts.reduce(
    (sum, part) => sum + part.length,
    0,
  );
  const end = new Uint8Array(22);
  const endView = new DataView(end.buffer);
  endView.setUint32(0, 0x06054b50, true);
  endView.setUint16(8, entries.length, true);
  endView.setUint16(10, entries.length, true);
  endView.setUint32(12, directoryLength, true);
  endView.setUint32(16, offset, true);

  const archive = new Uint8Array(offset + directoryLength + end.length);
  let cursor = 0;
  for (const part of [...localParts, ...centralParts, end]) {
    archive.set(part, cursor);
    cursor += part.length;
  }
  return archive;
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}
