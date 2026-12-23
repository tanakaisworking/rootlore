// 公開する画像の写しから、撮影場所などの付加情報（EXIF・XMP・IPTC・コメント・サムネイルなど）を取り除く。
// 画像そのものは作り直さず、容器の中から、表示に要らない部分だけを外す。写真の向き（EXIF の Orientation）だけは、
// それだけを入れた小さな EXIF に作り直して残すので、取り除いても向きは変わらない。
// 形式が壊れていたり、安全に取り除けないとき（AVIF など）は null を返す。呼び出し側はその画像を公開しない。

const u8 = (...bytes: number[]) => new Uint8Array(bytes);

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

const ascii = (bytes: Uint8Array, at: number, text: string) => text.length + at <= bytes.length && [...text].every((ch, i) => bytes[at + i] === ch.charCodeAt(0));

/** EXIF（TIFF の形）から Orientation（1〜8）を読む。読めないとき・無いときは 1 */
export function exifOrientation(tiff: Uint8Array): number {
  if (tiff.length < 8) return 1;
  const little = tiff[0] === 0x49 && tiff[1] === 0x49;
  if (!little && !(tiff[0] === 0x4d && tiff[1] === 0x4d)) return 1;
  const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  const u16 = (at: number) => view.getUint16(at, little);
  if (u16(2) !== 42) return 1;
  const ifd = view.getUint32(4, little);
  if (ifd + 2 > tiff.length) return 1;
  const count = u16(ifd);
  for (let i = 0; i < count; i++) {
    const entry = ifd + 2 + i * 12;
    if (entry + 12 > tiff.length) return 1;
    if (u16(entry) === 0x0112 && u16(entry + 2) === 3 && view.getUint32(entry + 4, little) === 1) {
      const value = u16(entry + 8);
      return value >= 1 && value <= 8 ? value : 1;
    }
  }
  return 1;
}

/** Orientation だけを持つ EXIF（TIFF の形、26 バイト） */
function orientationTiff(orientation: number): Uint8Array {
  return u8(0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0);
}

// ---- JPEG ----

function cleanJpeg(b: Uint8Array): Uint8Array | null {
  if (b[0] !== 0xff || b[1] !== 0xd8) return null;
  const kept: Uint8Array[] = [];
  let orientation = 1;
  let i = 2;
  let ended = false;
  while (i < b.length && !ended) {
    if (b[i] !== 0xff) return null;
    while (b[i] === 0xff) i++;
    const marker = b[i++];
    if (marker === undefined || marker === 0x00) return null;
    if (marker === 0xd9) {
      kept.push(u8(0xff, 0xd9));
      ended = true;
      break;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      kept.push(u8(0xff, marker));
      continue;
    }
    if (i + 2 > b.length) return null;
    const length = (b[i]! << 8) | b[i + 1]!;
    if (length < 2 || i + length > b.length) return null;
    const segment = b.subarray(i, i + length);
    const body = segment.subarray(2);
    let keep = true;
    if (marker === 0xe1) {
      if (ascii(body, 0, "Exif\0\0")) orientation = exifOrientation(body.subarray(6));
      keep = false;
    } else if (marker === 0xe2) keep = ascii(body, 0, "ICC_PROFILE\0");
    else if (marker === 0xee) keep = ascii(body, 0, "Adobe");
    else if (marker === 0xe0) keep = ascii(body, 0, "JFIF\0");
    else if ((marker >= 0xe3 && marker <= 0xef) || marker === 0xfe) keep = false;
    if (keep) kept.push(concat([u8(0xff, marker), segment]));
    i += length;
    if (marker === 0xda) {
      // 圧縮された画像のデータ。次の印（00 と RST 以外の FF xx）まで写す
      let j = i;
      while (j < b.length) {
        if (b[j] === 0xff) {
          const next = b[j + 1];
          if (next === 0x00 || (next !== undefined && next >= 0xd0 && next <= 0xd7)) {
            j += 2;
            continue;
          }
          if (next === 0xff) {
            j++;
            continue;
          }
          break;
        }
        j++;
      }
      if (j >= b.length) return null;
      kept.push(b.subarray(i, j));
      i = j;
    }
  }
  if (!ended) return null;
  if (orientation > 1) {
    const tiff = orientationTiff(orientation);
    const exif = concat([u8(0xff, 0xe1, 0, 2 + 6 + tiff.length), new TextEncoder().encode("Exif\0\0"), tiff]);
    // JFIF は先頭に置く決まりなので、その後ろに入れる
    const first = kept[0];
    kept.splice(first && first[1] === 0xe0 ? 1 : 0, 0, exif);
  }
  return concat([u8(0xff, 0xd8), ...kept]);
}

// ---- PNG ----

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const body = concat([new TextEncoder().encode(type), data]);
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(body, 4);
  view.setUint32(8 + data.length, crc32(body));
  return out;
}

/** 表示に要る PNG の部分だけ。文字（tEXt など）、時刻、EXIF は入れない */
const PNG_KEEP = new Set(["IHDR", "PLTE", "IDAT", "IEND", "tRNS", "gAMA", "cHRM", "sRGB", "iCCP", "sBIT", "bKGD", "hIST", "pHYs", "acTL", "fcTL", "fdAT", "cICP", "mDCV", "cLLI"]);

function cleanPng(b: Uint8Array): Uint8Array | null {
  if (b.length < 8 || b[0] !== 0x89 || !ascii(b, 1, "PNG\r\n")) return null;
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const kept: Uint8Array[] = [];
  let orientation = 1;
  let ended = false;
  let i = 8;
  while (i + 12 <= b.length) {
    const length = view.getUint32(i);
    const type = String.fromCharCode(b[i + 4]!, b[i + 5]!, b[i + 6]!, b[i + 7]!);
    if (!/^[A-Za-z]{4}$/.test(type) || i + 12 + length > b.length) return null;
    const data = b.subarray(i + 8, i + 8 + length);
    if (type === "eXIf") orientation = exifOrientation(data);
    if (PNG_KEEP.has(type)) kept.push(b.subarray(i, i + 12 + length));
    i += 12 + length;
    if (type === "IEND") {
      ended = true;
      break;
    }
  }
  if (!ended || kept[0] === undefined || !ascii(kept[0], 4, "IHDR")) return null;
  if (orientation > 1) kept.splice(1, 0, pngChunk("eXIf", orientationTiff(orientation)));
  return concat([b.subarray(0, 8), ...kept]);
}

// ---- GIF ----

function cleanGif(b: Uint8Array): Uint8Array | null {
  if (!ascii(b, 0, "GIF87a") && !ascii(b, 0, "GIF89a")) return null;
  if (b.length < 13) return null;
  let i = 13;
  if (b[10]! & 0x80) i += 3 * (1 << ((b[10]! & 7) + 1));
  if (i > b.length) return null;
  const kept: Uint8Array[] = [b.subarray(0, i)];
  const subBlocks = (from: number): number => {
    let at = from;
    for (;;) {
      if (at >= b.length) return -1;
      const size = b[at]!;
      at += 1 + size;
      if (size === 0) return at;
    }
  };
  while (i < b.length) {
    const code = b[i];
    if (code === 0x3b) {
      kept.push(u8(0x3b));
      return concat(kept);
    }
    if (code === 0x21) {
      const label = b[i + 1];
      if (label === undefined) return null;
      const end = subBlocks(i + 2);
      if (end < 0) return null;
      // 動きの印と、動きの間隔だけ残す。コメント・文字・XMP・ICC などの応用の拡張は捨てる
      const app = label === 0xff && b[i + 2] === 11 ? new TextDecoder("latin1").decode(b.subarray(i + 3, i + 14)) : "";
      if (label === 0xf9 || (label === 0xff && (app === "NETSCAPE2.0" || app === "ANIMEXTS1.0"))) kept.push(b.subarray(i, end));
      i = end;
    } else if (code === 0x2c) {
      if (i + 10 > b.length) return null;
      let at = i + 10;
      if (b[i + 9]! & 0x80) at += 3 * (1 << ((b[i + 9]! & 7) + 1));
      at += 1;
      if (at > b.length) return null;
      const end = subBlocks(at);
      if (end < 0) return null;
      kept.push(b.subarray(i, end));
      i = end;
    } else return null;
  }
  return null;
}

// ---- WebP ----

function cleanWebp(b: Uint8Array): Uint8Array | null {
  if (!ascii(b, 0, "RIFF") || !ascii(b, 8, "WEBP") || b.length < 20) return null;
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const declared = 8 + view.getUint32(4, true);
  if (declared > b.length) return null;
  const end = declared;
  const kept: Uint8Array[] = [];
  let flagsAt = -1;
  let orientation = 1;
  let i = 12;
  while (i + 8 <= end) {
    const type = String.fromCharCode(b[i]!, b[i + 1]!, b[i + 2]!, b[i + 3]!);
    const size = view.getUint32(i + 4, true);
    const next = i + 8 + size + (size & 1);
    if (i + 8 + size > end || next > b.length) return null;
    const chunk = b.slice(i, Math.min(next, end));
    if (type === "EXIF") {
      const body = b.subarray(i + 8, i + 8 + size);
      orientation = exifOrientation(ascii(body, 0, "Exif\0\0") ? body.subarray(6) : body);
    } else if (["VP8 ", "VP8L", "VP8X", "ANIM", "ANMF", "ALPH", "ICCP"].includes(type)) {
      if (type === "VP8X") flagsAt = kept.reduce((n, p) => n + p.length, 12);
      kept.push(chunk);
    }
    i = next;
  }
  // 画像のデータ（VP8・VP8L・ANMF）が無い、途中で切れたものは公開しない
  if (!kept.some((chunk) => ["VP8 ", "VP8L", "ANMF"].includes(String.fromCharCode(chunk[0]!, chunk[1]!, chunk[2]!, chunk[3]!)))) return null;
  if (orientation > 1 && flagsAt >= 0) {
    const tiff = orientationTiff(orientation);
    const header = new Uint8Array(8);
    new DataView(header.buffer).setUint32(4, tiff.length, true);
    header.set(new TextEncoder().encode("EXIF"));
    kept.push(concat([header, tiff]));
  }
  const body = concat(kept);
  if (flagsAt >= 0) {
    // VP8X の印から、EXIF と XMP を外す。向きを残したときだけ EXIF の印を付ける
    const at = flagsAt - 12 + 8;
    body[at] = (body[at]! & ~0x0c) | (orientation > 1 ? 0x08 : 0);
  }
  const out = new Uint8Array(12 + body.length);
  out.set(b.subarray(0, 12));
  out.set(body, 12);
  new DataView(out.buffer).setUint32(4, out.length - 8, true);
  return out;
}

/**
 * 画像から付加情報を取り除いた写しを返す。取り除けない（形式が壊れている、AVIF など）ときは null。
 * type は sniffImage が中身から決めた種類（image/png など）
 */
export function cleanImage(bytes: Uint8Array, type: string): Uint8Array | null {
  try {
    switch (type) {
      case "image/jpeg":
        return cleanJpeg(bytes);
      case "image/png":
        return cleanPng(bytes);
      case "image/gif":
        return cleanGif(bytes);
      case "image/webp":
        return cleanWebp(bytes);
      default:
        return null;
    }
  } catch {
    return null;
  }
}

