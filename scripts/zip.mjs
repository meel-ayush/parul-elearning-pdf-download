import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { TARGETS } from "./config.mjs";
import { assertValidSemVer, stampManifestJson } from "./version.mjs";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const DOS_TIME = 0x0000;
const DOS_DATE = 0x0021;

export function createDeterministicZip(entries) {
  const normalized = entries.map(entry => ({
    name: entry.name.replace(/\\/g, "/"),
    data: entry.data,
  }));
  const sorted = normalized.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  if (sorted.length > 0xffff) {
    throw new Error(`Archive entry count exceeds ZIP limit: ${sorted.length}`);
  }
  const seen = new Set();
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of sorted) {
    const segments = entry.name.split("/");
    if (
      !entry.name ||
      entry.name.startsWith("/") ||
      /^[A-Za-z]:/.test(entry.name) ||
      segments.some(seg => seg === "" || seg === "." || seg === "..")
    ) {
      throw new Error(`Invalid archive entry name: ${entry.name}`);
    }
    if (seen.has(entry.name)) {
      throw new Error(`Duplicate archive entry: ${entry.name}`);
    }
    seen.add(entry.name);

    const nameBuf = Buffer.from(entry.name, "utf8");
    const raw = entry.data;
    if (raw.length > 0xffffffff) {
      throw new Error(`Archive entry exceeds 4GB ZIP limit: ${entry.name}`);
    }
    const crc = crc32(raw);
    const compressed = zlib.deflateRawSync(raw, { level: 9 });
    const useStore = compressed.length >= raw.length;
    const method = useStore ? 0 : 8;
    const payload = useStore ? raw : compressed;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    localParts.push(local, nameBuf, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);

    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + payload.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(sorted.length, 8);
  eocd.writeUInt16LE(sorted.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

export function readAndVerifyZip(zipBuf) {
  if (!Buffer.isBuffer(zipBuf) || zipBuf.length < 22) {
    throw new Error("Invalid ZIP: buffer too short");
  }
  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBuf.length - 65557);
  for (let i = zipBuf.length - 22; i >= minOffset; i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error("Invalid ZIP: missing EOCD signature");
  }

  const diskNo = zipBuf.readUInt16LE(eocdOffset + 4);
  const cdDiskNo = zipBuf.readUInt16LE(eocdOffset + 6);
  const diskEntries = zipBuf.readUInt16LE(eocdOffset + 8);
  const entryCount = zipBuf.readUInt16LE(eocdOffset + 10);
  const centralSize = zipBuf.readUInt32LE(eocdOffset + 12);
  const centralOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  const eocdCommentLen = zipBuf.readUInt16LE(eocdOffset + 20);

  if (diskNo !== 0 || cdDiskNo !== 0 || diskEntries !== entryCount) {
    throw new Error("Invalid ZIP: multi-disk archives are not supported");
  }
  if (eocdOffset + 22 + eocdCommentLen !== zipBuf.length) {
    throw new Error("Invalid ZIP: trailing bytes after EOCD");
  }
  if (centralOffset + centralSize !== eocdOffset) {
    throw new Error("Invalid ZIP: central directory size mismatch");
  }

  const files = new Map();
  let ptr = centralOffset;
  for (let i = 0; i < entryCount; i++) {
    if (ptr + 46 > centralOffset + centralSize || zipBuf.readUInt32LE(ptr) !== 0x02014b50) {
      throw new Error(`Invalid central directory header at ${ptr}`);
    }
    const gpFlag = zipBuf.readUInt16LE(ptr + 8);
    const method = zipBuf.readUInt16LE(ptr + 10);
    const expectedCrc = zipBuf.readUInt32LE(ptr + 16);
    const compressedSize = zipBuf.readUInt32LE(ptr + 20);
    const uncompressedSize = zipBuf.readUInt32LE(ptr + 24);
    const nameLen = zipBuf.readUInt16LE(ptr + 28);
    const extraLen = zipBuf.readUInt16LE(ptr + 30);
    const commentLen = zipBuf.readUInt16LE(ptr + 32);
    const localOffset = zipBuf.readUInt32LE(ptr + 42);
    if (gpFlag & 0x0009) {
      throw new Error(`Unsupported ZIP general purpose flags ${gpFlag}`);
    }
    if (ptr + 46 + nameLen + extraLen + commentLen > centralOffset + centralSize) {
      throw new Error(`Central directory entry truncated at ${ptr}`);
    }
    const name = zipBuf.subarray(ptr + 46, ptr + 46 + nameLen).toString("utf8");
    ptr += 46 + nameLen + extraLen + commentLen;

    const segments = name.split("/");
    if (
      !name ||
      name.startsWith("/") ||
      /^[A-Za-z]:/.test(name) ||
      /[\x00-\x1f]/.test(name) ||
      name.includes("\\") ||
      segments.some(seg => seg === "" || seg === "." || seg === "..")
    ) {
      throw new Error(`Unsafe ZIP entry path: ${name}`);
    }
    if (files.has(name)) {
      throw new Error(`Duplicate ZIP entry: ${name}`);
    }
    if (localOffset + 30 > centralOffset || zipBuf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`Invalid local header for ${name}`);
    }
    const localMethod = zipBuf.readUInt16LE(localOffset + 8);
    const localCrc = zipBuf.readUInt32LE(localOffset + 14);
    const localCompressedSize = zipBuf.readUInt32LE(localOffset + 18);
    const localUncompressedSize = zipBuf.readUInt32LE(localOffset + 22);
    const localNameLen = zipBuf.readUInt16LE(localOffset + 26);
    const localExtraLen = zipBuf.readUInt16LE(localOffset + 28);
    if (localNameLen !== nameLen || localOffset + 30 + localNameLen > centralOffset) {
      throw new Error(`Local filename length mismatch for ${name}`);
    }
    const localName = zipBuf.subarray(localOffset + 30, localOffset + 30 + localNameLen).toString("utf8");
    if (localName !== name) {
      throw new Error(`Local filename mismatch for ${name}: ${localName}`);
    }
    if (
      localMethod !== method ||
      localCrc !== expectedCrc ||
      localCompressedSize !== compressedSize ||
      localUncompressedSize !== uncompressedSize
    ) {
      throw new Error(`Local header metadata mismatch for ${name}`);
    }
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compressedSize > centralOffset) {
      throw new Error(`Compressed payload out of bounds for ${name}`);
    }
    const payload = zipBuf.subarray(dataStart, dataStart + compressedSize);

    let data;
    if (method === 0) data = Buffer.from(payload);
    else if (method === 8) data = zlib.inflateRawSync(payload);
    else throw new Error(`Unsupported compression method ${method} for ${name}`);

    if (data.length !== uncompressedSize) {
      throw new Error(`Size mismatch for ${name}: expected ${uncompressedSize}, got ${data.length}`);
    }
    const actualCrc = crc32(data);
    if (actualCrc !== expectedCrc) {
      throw new Error(`CRC mismatch for ${name}: expected ${expectedCrc}, got ${actualCrc}`);
    }
    files.set(name, data);
  }

  if (ptr !== centralOffset + centralSize) {
    throw new Error("Invalid ZIP: central directory size did not match entries");
  }

  return files;
}

export function parsePackagerArgs(argv) {
  let targets = [...TARGETS];
  let versionOverride = null;

  for (const arg of argv) {
    if (arg.startsWith("--targets=")) {
      const requested = arg
        .slice("--targets=".length)
        .split(",")
        .map(s => s.trim())
        .filter(Boolean);
      if (requested.length === 0) {
        throw new Error("No valid targets specified");
      }
      for (const t of requested) {
        if (!TARGETS.includes(t)) {
          throw new Error(`Invalid target: ${t}`);
        }
      }
      targets = [...new Set(requested)];
    } else if (arg.startsWith("--version=")) {
      versionOverride = assertValidSemVer(arg.slice("--version=".length));
    } else {
      throw new Error(`Unknown CLI argument(s): ${arg}`);
    }
  }

  return { targets, versionOverride };
}

export function collectExtensionEntries(dir, versionOverride = null) {
  const entries = collectDirectoryEntries(dir);
  if (!versionOverride) return entries;
  return entries.map(entry =>
    entry.name === "manifest.json"
      ? { name: entry.name, data: Buffer.from(stampManifestJson(entry.data.toString("utf8"), versionOverride), "utf8") }
      : entry
  );
}

const IGNORED_FILES = new Set([".ds_store", "thumbs.db", "desktop.ini", ".env"]);

export function collectDirectoryEntries(dir, prefix = "") {
  const entries = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_FILES.has(entry.name.toLowerCase())) continue;
    if (entry.isSymbolicLink()) {
      throw new Error(`Refusing to package symlink: ${path.join(dir, entry.name)}`);
    }
    const full = path.join(dir, entry.name);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      entries.push(...collectDirectoryEntries(full, rel));
    } else if (entry.isFile()) {
      entries.push({ name: rel, data: fs.readFileSync(full) });
    }
  }
  return entries;
}
