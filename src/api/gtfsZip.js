// -----------------------------------------------------------------------------
// A static GTFS archive, read without any dependency: a minimal ZIP reader
// (central directory + raw inflate, both in node:zlib's reach) and a CSV
// parser that handles the quoted fields of GTFS.
//
// Used by `npm run update-stops` (the stop table shipped with the image) and
// at run time by src/api/routeTable.js, which reads routes.txt and trips.txt
// of the HSR archive (the HSR numbers its route_ids and trip_ids anew at
// every service change). At run time the archive comes from the network: every
// offset is checked against the buffer and every inflated file is bounded, so
// a broken or hostile archive is refused, never read out of bounds.
// -----------------------------------------------------------------------------

import { inflateRawSync } from 'node:zlib';

/** No GTFS file the integration reads is near this once inflated. */
export const MAX_INFLATED_BYTES = 32 * 1024 * 1024;

/** The central directory of a GTFS archive lists a few dozen files. */
const MAX_ENTRIES = 1024;

export class ZipError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ZipError';
  }
}

/**
 * The files of a ZIP archive, by name, read on demand.
 * @param {Buffer} zip
 * @param {{ maxInflatedBytes?: number }} [options]
 * @returns {Map<string, () => Buffer>}
 */
export function zipEntries(zip, { maxInflatedBytes = MAX_INFLATED_BYTES } = {}) {
  const need = (pos, length) => {
    if (!Number.isInteger(pos) || pos < 0 || pos + length > zip.length) {
      throw new ZipError('Corrupt ZIP archive (offset out of bounds)');
    }
  };
  // The End Of Central Directory record closes the archive; a comment (up to
  // 64 KB) may follow it, hence the backward scan.
  let eocd = -1;
  for (let pos = zip.length - 22; pos >= Math.max(0, zip.length - 22 - 65_535); pos -= 1) {
    if (zip.readUInt32LE(pos) === 0x06054b50) {
      eocd = pos;
      break;
    }
  }
  if (eocd === -1) throw new ZipError('Not a ZIP archive (no end of central directory)');
  const count = zip.readUInt16LE(eocd + 10);
  if (count > MAX_ENTRIES) throw new ZipError(`Too many files in the archive (${count})`);
  let pos = zip.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let index = 0; index < count; index += 1) {
    need(pos, 46);
    if (zip.readUInt32LE(pos) !== 0x02014b50) throw new ZipError('Corrupt central directory');
    const method = zip.readUInt16LE(pos + 10);
    const compressedSize = zip.readUInt32LE(pos + 20);
    const nameLength = zip.readUInt16LE(pos + 28);
    const extraLength = zip.readUInt16LE(pos + 30);
    const commentLength = zip.readUInt16LE(pos + 32);
    const localOffset = zip.readUInt32LE(pos + 42);
    need(pos + 46, nameLength);
    const name = zip.toString('utf8', pos + 46, pos + 46 + nameLength);
    entries.set(name, () => {
      need(localOffset, 30);
      if (zip.readUInt32LE(localOffset) !== 0x04034b50) throw new ZipError(`${name}: bad header`);
      const dataStart =
        localOffset + 30 + zip.readUInt16LE(localOffset + 26) + zip.readUInt16LE(localOffset + 28);
      need(dataStart, compressedSize);
      const data = zip.subarray(dataStart, dataStart + compressedSize);
      if (method === 0) {
        if (data.length > maxInflatedBytes) throw new ZipError(`${name}: too large`);
        return data;
      }
      if (method === 8) {
        try {
          return inflateRawSync(data, { maxOutputLength: maxInflatedBytes });
        } catch (err) {
          throw new ZipError(`${name}: ${err.code ?? err.message}`);
        }
      }
      throw new ZipError(`${name}: unsupported ZIP compression method ${method}`);
    });
    pos += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

/**
 * Rows of a CSV file as objects keyed by the header. Handles quoted fields,
 * doubled quotes and a UTF-8 byte order mark. Linear in the text.
 * @param {string} text
 * @returns {Record<string, string>[]}
 */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  const source = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (quoted) {
      if (char === '"' && source[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        field += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      row.push(field);
      field = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && source[i + 1] === '\n') i += 1;
      row.push(field);
      field = '';
      if (row.some((value) => value !== '')) rows.push(row);
      row = [];
    } else {
      field += char;
    }
  }
  row.push(field);
  if (row.some((value) => value !== '')) rows.push(row);
  const [header = [], ...data] = rows;
  const keys = header.map((key) => key.trim());
  // Plain objects without a prototype: a column named "__proto__" stays data.
  return data.map((values) => {
    const out = Object.create(null);
    keys.forEach((key, index) => {
      out[key] = (values[index] ?? '').trim();
    });
    return out;
  });
}
