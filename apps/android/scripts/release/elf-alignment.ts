// Pure Node ZIP and ELF alignment auditor for Android APKs, AABs and bundle-generated splits.
// Verifies both 4 KB and 16 KB page-size alignment on ELF PT_LOAD segments and uncompressed ZIP data offsets.
import { readFileSync } from "node:fs";
import { inflateRawSync } from "node:zlib";

export const PAGE_SIZE_4K = 4096;
export const PAGE_SIZE_16K = 16384;

const ZIP_EOCD_SIG = 0x06054b50;
const ZIP64_EOCD_LOCATOR_SIG = 0x07064b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const ZIP_CD_SIG = 0x02014b50;
const ZIP_LFH_SIG = 0x04034b50;

const ELF_MAGIC_0 = 0x7f;
const ELF_MAGIC_1 = 0x45; // E
const ELF_MAGIC_2 = 0x4c; // L
const ELF_MAGIC_3 = 0x46; // F
const PT_LOAD = 1;

export interface ZipEntry {
  readonly name: string;
  readonly compressionMethod: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
  readonly dataOffset: number;
}

export interface ElfLoadSegment {
  readonly offset: number;
  readonly vaddr: number;
  readonly align: number;
  readonly aligned4k: boolean;
  readonly aligned16k: boolean;
}

export interface ElfAudit {
  readonly elfClass: 32 | 64;
  readonly endian: "little" | "big";
  readonly machine: string;
  readonly loadSegments: readonly ElfLoadSegment[];
  readonly minLoadAlign: number;
  readonly aligned4k: boolean;
  readonly aligned16k: boolean;
}

export interface NativeLibraryAudit {
  readonly entryPath: string;
  readonly abi: string;
  readonly is64BitAbi: boolean;
  readonly bytes: number;
  readonly compressed: boolean;
  readonly dataOffset: number;
  readonly zipAligned4k: boolean;
  readonly zipAligned16k: boolean;
  readonly elf: ElfAudit | null;
  readonly passed4k: boolean;
  readonly passed16k: boolean;
  readonly issues: readonly string[];
}

export interface ArchiveAlignmentAudit {
  readonly archiveKind: "apk" | "aab" | "split-apk";
  readonly abis: readonly string[];
  readonly libraries: readonly NativeLibraryAudit[];
  readonly passed4k: boolean;
  readonly passed16k: boolean;
  readonly issues: readonly string[];
}

const SIXTY_FOUR_BIT_ABIS = new Set(["arm64-v8a", "x86_64", "riscv64"]);

function machineName(code: number): string {
  switch (code) {
    case 3:
      return "EM_386";
    case 40:
      return "EM_ARM";
    case 62:
      return "EM_X86_64";
    case 183:
      return "EM_AARCH64";
    case 243:
      return "EM_RISCV";
    default:
      return `EM_${code}`;
  }
}

function readU64AsSafeNumber(buffer: Buffer, offset: number): number {
  const value = buffer.readBigUInt64LE(offset);

  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`ZIP64 field exceeds safe integer range at offset ${offset}.`);
  }

  return Number(value);
}

/** Parses ZIP32/ZIP64 central directory and local file headers to obtain exact data offsets. */
export function readZipEntries(buffer: Buffer): ZipEntry[] {
  const minEocd = 22;

  if (buffer.length < minEocd) {
    throw new Error("Archive is too small to be a valid ZIP file.");
  }

  const maxSearch = Math.min(buffer.length, 65535 + minEocd);
  let eocdOffset = -1;

  for (let pos = buffer.length - minEocd; pos >= buffer.length - maxSearch; pos--) {
    if (buffer.readUInt32LE(pos) === ZIP_EOCD_SIG) {
      const commentLen = buffer.readUInt16LE(pos + 20);

      if (pos + minEocd + commentLen === buffer.length) {
        eocdOffset = pos;
        break;
      }
    }
  }

  if (eocdOffset === -1) {
    throw new Error("ZIP End of Central Directory record not found.");
  }

  let totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  let cdOffset = buffer.readUInt32LE(eocdOffset + 16);

  if (
    (totalEntries === 0xffff || cdOffset === 0xffffffff) &&
    eocdOffset >= 20 &&
    buffer.readUInt32LE(eocdOffset - 20) === ZIP64_EOCD_LOCATOR_SIG
  ) {
    const zip64EocdOffset = readU64AsSafeNumber(buffer, eocdOffset - 12);

    if (
      zip64EocdOffset + 56 > buffer.length ||
      buffer.readUInt32LE(zip64EocdOffset) !== ZIP64_EOCD_SIG
    ) {
      throw new Error("Invalid ZIP64 End of Central Directory record.");
    }

    totalEntries = readU64AsSafeNumber(buffer, zip64EocdOffset + 32);
    cdOffset = readU64AsSafeNumber(buffer, zip64EocdOffset + 48);
  }

  const entries: ZipEntry[] = [];
  let cursor = cdOffset;

  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== ZIP_CD_SIG) {
      throw new Error(`Invalid ZIP central directory header at entry ${i}.`);
    }

    const compressionMethod = buffer.readUInt16LE(cursor + 10);
    let compressedSize = buffer.readUInt32LE(cursor + 20);
    let uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    let localHeaderOffset = buffer.readUInt32LE(cursor + 42);

    const nameStart = cursor + 46;
    const name = buffer.subarray(nameStart, nameStart + nameLen).toString("utf8");
    const extraStart = nameStart + nameLen;
    const extraEnd = extraStart + extraLen;

    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      let extraPos = extraStart;

      while (extraPos + 4 <= extraEnd) {
        const headerId = buffer.readUInt16LE(extraPos);
        const dataSize = buffer.readUInt16LE(extraPos + 2);
        extraPos += 4;

        if (headerId === 0x0001) {
          let fieldPos = extraPos;

          if (uncompressedSize === 0xffffffff) {
            uncompressedSize = readU64AsSafeNumber(buffer, fieldPos);
            fieldPos += 8;
          }

          if (compressedSize === 0xffffffff) {
            compressedSize = readU64AsSafeNumber(buffer, fieldPos);
            fieldPos += 8;
          }

          if (localHeaderOffset === 0xffffffff) {
            localHeaderOffset = readU64AsSafeNumber(buffer, fieldPos);
          }

          break;
        }

        extraPos += dataSize;
      }
    }

    if (
      localHeaderOffset + 30 > buffer.length ||
      buffer.readUInt32LE(localHeaderOffset) !== ZIP_LFH_SIG
    ) {
      throw new Error(`Invalid ZIP local file header for ${name}.`);
    }

    const lfhNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const lfhExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataOffset = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;

    if (dataOffset + compressedSize > buffer.length) {
      throw new Error(`Truncated ZIP entry data for ${name}.`);
    }

    entries.push({
      name,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      dataOffset,
    });

    cursor = extraEnd + commentLen;
  }

  return entries;
}

/** Extracts raw uncompressed bytes for a ZIP entry (method 0 STORED or method 8 DEFLATE). */
export function extractZipEntry(buffer: Buffer, entry: ZipEntry): Buffer {
  const raw = buffer.subarray(entry.dataOffset, entry.dataOffset + entry.compressedSize);

  if (entry.compressionMethod === 0) {
    return Buffer.from(raw);
  }

  if (entry.compressionMethod === 8) {
    return inflateRawSync(raw);
  }

  throw new Error(
    `Unsupported ZIP compression method ${entry.compressionMethod} for ${entry.name}.`,
  );
}

/** Parses an ELF32 or ELF64 binary and audits every PT_LOAD segment for 4 KB and 16 KB alignment. */
export function auditElfBytes(bytes: Buffer): ElfAudit {
  if (
    bytes.length < 52 ||
    bytes[0] !== ELF_MAGIC_0 ||
    bytes[1] !== ELF_MAGIC_1 ||
    bytes[2] !== ELF_MAGIC_2 ||
    bytes[3] !== ELF_MAGIC_3
  ) {
    throw new Error("Binary is not a valid ELF file.");
  }

  const elfClassByte = bytes[4];
  const dataByte = bytes[5];

  if (elfClassByte !== 1 && elfClassByte !== 2) {
    throw new Error(`Unsupported ELF class: ${elfClassByte}.`);
  }

  if (dataByte !== 1 && dataByte !== 2) {
    throw new Error(`Unsupported ELF endianness: ${dataByte}.`);
  }

  const elfClass: 32 | 64 = elfClassByte === 2 ? 64 : 32;
  const little = dataByte === 1;
  const readU16 = (off: number) => (little ? bytes.readUInt16LE(off) : bytes.readUInt16BE(off));
  const readU32 = (off: number) => (little ? bytes.readUInt32LE(off) : bytes.readUInt32BE(off));

  const readU64 = (off: number) => {
    const val = little ? bytes.readBigUInt64LE(off) : bytes.readBigUInt64BE(off);

    if (val > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error(`ELF 64-bit value exceeds safe integer range at offset ${off}.`);
    }

    return Number(val);
  };

  const machine = machineName(readU16(18));
  const phoff = elfClass === 64 ? readU64(32) : readU32(28);
  const phentsize = elfClass === 64 ? readU16(54) : readU16(42);
  const phnum = elfClass === 64 ? readU16(56) : readU16(44);
  const minPhentsize = elfClass === 64 ? 56 : 32;

  if (phentsize < minPhentsize) {
    throw new Error(`Invalid ELF program header entry size: ${phentsize}.`);
  }

  const loadSegments: ElfLoadSegment[] = [];

  for (let i = 0; i < phnum; i++) {
    const base = phoff + i * phentsize;

    if (base + minPhentsize > bytes.length) {
      throw new Error(`ELF program header ${i} extends past end of file.`);
    }

    const pType = readU32(base);

    if (pType !== PT_LOAD) continue;

    const offset = elfClass === 64 ? readU64(base + 8) : readU32(base + 4);
    const vaddr = elfClass === 64 ? readU64(base + 16) : readU32(base + 8);
    const align = elfClass === 64 ? readU64(base + 48) : readU32(base + 28);

    const aligned4k =
      align >= PAGE_SIZE_4K &&
      align % PAGE_SIZE_4K === 0 &&
      offset % PAGE_SIZE_4K === vaddr % PAGE_SIZE_4K;

    const aligned16k =
      align >= PAGE_SIZE_16K &&
      align % PAGE_SIZE_16K === 0 &&
      offset % PAGE_SIZE_16K === vaddr % PAGE_SIZE_16K;

    loadSegments.push({ offset, vaddr, align, aligned4k, aligned16k });
  }

  if (loadSegments.length === 0) {
    throw new Error("ELF file contains no PT_LOAD segments.");
  }

  const minLoadAlign = Math.min(...loadSegments.map((segment) => segment.align));
  const aligned4k = loadSegments.every((segment) => segment.aligned4k);
  const aligned16k = loadSegments.every((segment) => segment.aligned16k);

  return {
    elfClass,
    endian: little ? "little" : "big",
    machine,
    loadSegments,
    minLoadAlign,
    aligned4k,
    aligned16k,
  };
}

function abiFromEntryPath(entryPath: string, kind: "apk" | "aab" | "split-apk"): string | null {
  if (kind === "aab") {
    const match = /^[^/]+\/lib\/([^/]+)\/[^/]+\.so$/.exec(entryPath);

    return match ? (match[1] ?? null) : null;
  }

  const match = /^lib\/([^/]+)\/[^/]+\.so$/.exec(entryPath);

  return match ? (match[1] ?? null) : null;
}

/** Audits every native library in an APK, AAB or bundle-generated split APK for 4 KB and 16 KB support. */
export function auditArchiveBufferAlignment(
  buffer: Buffer,
  kind: "apk" | "aab" | "split-apk",
): ArchiveAlignmentAudit {
  const entries = readZipEntries(buffer);
  const libraries: NativeLibraryAudit[] = [];
  const abis = new Set<string>();
  const issues: string[] = [];

  for (const entry of entries) {
    const abi = abiFromEntryPath(entry.name, kind);

    if (!abi) continue;
    abis.add(abi);
    const is64BitAbi = SIXTY_FOUR_BIT_ABIS.has(abi);
    const compressed = entry.compressionMethod !== 0;
    const zipAligned4k = !compressed && entry.dataOffset % PAGE_SIZE_4K === 0;
    const zipAligned16k = !compressed && entry.dataOffset % PAGE_SIZE_16K === 0;
    const libIssues: string[] = [];
    let elf: ElfAudit | null = null;

    try {
      const content = extractZipEntry(buffer, entry);
      elf = auditElfBytes(content);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      libIssues.push(`ELF parse failed: ${message}`);
    }

    if (kind !== "aab") {
      if (compressed) {
        libIssues.push("Native library is compressed inside APK; expected uncompressed (STORED).");
      }

      if (!zipAligned4k) {
        libIssues.push(`ZIP data offset ${entry.dataOffset} is not 4 KB aligned.`);
      }

      if (is64BitAbi && !zipAligned16k) {
        libIssues.push(`ZIP data offset ${entry.dataOffset} is not 16 KB aligned for ${abi}.`);
      }
    }

    if (elf) {
      if (!elf.aligned4k) {
        libIssues.push(
          `ELF PT_LOAD segments fail 4 KB alignment (min p_align=${elf.minLoadAlign}).`,
        );
      }

      if (is64BitAbi && !elf.aligned16k) {
        libIssues.push(
          `ELF PT_LOAD segments fail 16 KB alignment for ${abi} (min p_align=${elf.minLoadAlign}).`,
        );
      }

      if (is64BitAbi && elf.elfClass !== 64) {
        libIssues.push(`Expected 64-bit ELF for ${abi}, found ${elf.elfClass}-bit.`);
      }
    }

    const abiClassValid = !is64BitAbi || elf?.elfClass === 64;

    const passed4k =
      elf !== null &&
      abiClassValid &&
      elf.aligned4k &&
      (kind === "aab" ? true : !compressed && zipAligned4k);

    const passed16k =
      libIssues.length === 0 &&
      elf !== null &&
      abiClassValid &&
      (is64BitAbi ? elf.aligned16k : elf.aligned4k) &&
      (kind === "aab" ? true : !compressed && (is64BitAbi ? zipAligned16k : zipAligned4k));

    for (const issue of libIssues) {
      issues.push(`${entry.name}: ${issue}`);
    }

    libraries.push({
      entryPath: entry.name,
      abi,
      is64BitAbi,
      bytes: entry.uncompressedSize,
      compressed,
      dataOffset: entry.dataOffset,
      zipAligned4k,
      zipAligned16k,
      elf,
      passed4k,
      passed16k,
      issues: libIssues,
    });
  }

  return {
    archiveKind: kind,
    abis: [...abis].sort(),
    libraries: libraries.sort((a, b) => a.entryPath.localeCompare(b.entryPath)),
    passed4k: libraries.every((lib) => lib.passed4k),
    passed16k: libraries.every((lib) => lib.passed16k),
    issues,
  };
}

export function auditArchiveAlignment(
  archivePath: string,
  kind: "apk" | "aab" | "split-apk",
): ArchiveAlignmentAudit {
  return auditArchiveBufferAlignment(readFileSync(archivePath), kind);
}
