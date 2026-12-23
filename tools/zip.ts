/** Writes a .zip: enough of the format for packing a release. */
import { deflateRawSync } from 'node:zlib';
import { ByteWriter, crc32 } from '../src/core/binary.ts';

export interface ZipEntry {
  /** Path inside the archive, with "/" between folders. */
  name: string;
  data: Uint8Array;
  executable?: boolean;
}

export const zip = (entries: readonly ZipEntry[], when = new Date()): Uint8Array => {
  const time = (when.getHours() << 11) | (when.getMinutes() << 5) | (when.getSeconds() >> 1);
  const date = ((when.getFullYear() - 1980) << 9) | ((when.getMonth() + 1) << 5) | when.getDate();
  const out = new ByteWriter(1 << 20);
  const directory = new ByteWriter(1 << 12);
  let offset = 0;
  for (const e of entries) {
    const name = new TextEncoder().encode(e.name);
    const packed = deflateRawSync(e.data);
    // The part both headers share: version, UTF-8 names, deflate, time, checksum, sizes, name length, no extras.
    const common = (w: ByteWriter): ByteWriter => w.u16(20).u16(0x800).u16(8).u16(time).u16(date).u32(crc32(e.data)).u32(packed.length).u32(e.data.length).u16(name.length).u16(0);
    common(out.u32(0x04034b50)).bytes(name).bytes(packed);
    // Made on Unix, so that the permissions count.
    common(directory.u32(0x02014b50).u16(0x0314)).u16(0).u16(0).u16(0).u32(((e.executable ? 0o100755 : 0o100644) << 16) >>> 0).u32(offset).bytes(name);
    offset += 30 + name.length + packed.length;
  }
  const index = directory.finish();
  out.bytes(index).u32(0x06054b50).u16(0).u16(0).u16(entries.length).u16(entries.length).u32(index.length).u32(offset).u16(0);
  return out.finish();
};
