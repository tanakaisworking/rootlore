import { describe, expect, test } from "vitest";
import { cleanImage, exifOrientation } from "./share_image";

const enc = new TextEncoder();
const bytes = (...parts: (number[] | Uint8Array | string)[]) => {
  const arrays = parts.map((p) => (typeof p === "string" ? enc.encode(p) : Uint8Array.from(p)));
  const out = new Uint8Array(arrays.reduce((n, a) => n + a.length, 0));
  let at = 0;
  for (const a of arrays) {
    out.set(a, at);
    at += a.length;
  }
  return out;
};
const text = (b: Uint8Array) => new TextDecoder("latin1").decode(b);
const seg = (marker: number, body: Uint8Array | number[] | string) => {
  const data = bytes(body as never);
  return bytes([0xff, marker, (data.length + 2) >> 8, (data.length + 2) & 0xff], data);
};

/** GPS と機種名と向きを持つ EXIF（TIFF）。orientation は 1〜8 */
const tiff = (orientation: number, little = false) => {
  const u16 = (n: number) => (little ? [n & 255, n >> 8] : [n >> 8, n & 255]);
  const u32 = (n: number) => (little ? [n & 255, (n >> 8) & 255, (n >> 16) & 255, n >> 24] : [n >> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255]);
  return bytes(little ? "II" : "MM", u16(42), u32(8), u16(2), u16(0x0112), u16(3), u32(1), u16(orientation), [0, 0], u16(0x8825), u16(4), u32(1), u32(0), u32(0), "GPS-SECRET Camera-SECRET");
};

const jpeg = (orientation: number) =>
  bytes(
    [0xff, 0xd8],
    seg(0xe0, "JFIF\0\x01\x01\0\0\x01\0\x01\0\0"),
    seg(0xe1, bytes("Exif\0\0", tiff(orientation))),
    seg(0xe1, "http://ns.adobe.com/xap/1.0/\0<x:xmpmeta>XMP-SECRET</x:xmpmeta>"),
    seg(0xed, "Photoshop 3.0\0IPTC-SECRET"),
    seg(0xfe, "COMMENT-SECRET"),
    seg(0xe2, "ICC_PROFILE\0\x01\x01profile-bytes"),
    seg(0xdb, [0, 1, 2, 3]),
    seg(0xc0, [8, 0, 1, 0, 2, 1, 1, 0x11, 0]),
    seg(0xda, [1, 1, 0]),
    [0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56],
    [0xff, 0xd9],
    "TRAILING-SECRET",
  );

describe("JPEG", () => {
  test("EXIF・XMP・IPTC・コメント・末尾のデータを取り除く。画像のデータと色の情報は残す", () => {
    const out = cleanImage(jpeg(1), "image/jpeg")!;
    expect(out).not.toBeNull();
    const t = text(out);
    for (const secret of ["SECRET", "Exif", "GPS", "xmpmeta"]) expect(t).not.toContain(secret);
    expect(t).toContain("JFIF");
    expect(t).toContain("ICC_PROFILE");
    expect([...out.subarray(0, 2)]).toEqual([0xff, 0xd8]);
    expect([...out.subarray(-2)]).toEqual([0xff, 0xd9]);
    // 圧縮データ（00 のつめもの、RST）がそのまま残る
    expect(t).toContain("\x12\xff\x00\x34\xff\xd0\x56");
  });

  test("写真の向きは、向きだけを持つ小さな EXIF にして残す（1 なら入れない）", () => {
    for (const orientation of [2, 3, 6, 8]) {
      const out = cleanImage(jpeg(orientation), "image/jpeg")!;
      const at = text(out).indexOf("Exif\0\0");
      expect(at).toBeGreaterThan(0);
      expect(exifOrientation(out.subarray(at + 6, at + 6 + 26))).toBe(orientation);
      expect(text(out)).not.toContain("SECRET");
      // JFIF のあとに入る
      expect(text(out.subarray(0, 8))).toContain("\xff\xe0");
    }
    expect(text(cleanImage(jpeg(1), "image/jpeg")!)).not.toContain("Exif");
  });

  test("向きは、バイトの並びがどちらの EXIF からも読める", () => {
    expect(exifOrientation(tiff(6, true))).toBe(6);
    expect(exifOrientation(tiff(6, false))).toBe(6);
    expect(exifOrientation(tiff(9))).toBe(1);
    expect(exifOrientation(bytes([1, 2, 3]))).toBe(1);
  });

  test("壊れた JPEG は null（公開しない）", () => {
    expect(cleanImage(bytes([0xff, 0xd8, 0xff, 0xe1, 0xff, 0xff]), "image/jpeg")).toBeNull();
    expect(cleanImage(jpeg(1).subarray(0, 40), "image/jpeg")).toBeNull();
    expect(cleanImage(bytes([0x00, 0x01]), "image/jpeg")).toBeNull();
  });
});

const crc = (b: Uint8Array) => {
  let c = 0xffffffff;
  for (const x of b) {
    c ^= x;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return [(c ^ 0xffffffff) >>> 24, ((c ^ 0xffffffff) >>> 16) & 255, ((c ^ 0xffffffff) >>> 8) & 255, (c ^ 0xffffffff) & 255];
};
const chunk = (type: string, data: Uint8Array | string | number[] = new Uint8Array(0)) => {
  const d = bytes(data as never);
  const body = bytes(type, d);
  return bytes([d.length >>> 24, (d.length >> 16) & 255, (d.length >> 8) & 255, d.length & 255], body, crc(body));
};
const png = (orientation: number, trailing = true) =>
  bytes(
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    chunk("IHDR", [0, 0, 0, 1, 0, 0, 0, 2, 8, 6, 0, 0, 0]),
    chunk("sRGB", [0]),
    chunk("tEXt", "Comment\0TEXT-SECRET"),
    chunk("iTXt", "XML:com.adobe.xmp\0\0\0\0\0XMP-SECRET"),
    chunk("eXIf", tiff(orientation)),
    chunk("tIME", [7, 0xe9, 1, 1, 0, 0, 0]),
    chunk("IDAT", [1, 2, 3, 4]),
    chunk("IEND"),
    trailing ? "TRAILING-SECRET" : "",
  );

describe("PNG", () => {
  test("文字・時刻・EXIF・末尾のデータを取り除く。表示に要る部分は残す", () => {
    const out = cleanImage(png(1), "image/png")!;
    const t = text(out);
    for (const secret of ["SECRET", "tEXt", "iTXt", "eXIf", "tIME"]) expect(t).not.toContain(secret);
    for (const keep of ["IHDR", "sRGB", "IDAT", "IEND"]) expect(t).toContain(keep);
  });

  test("向きは、向きだけの eXIf にして残す。作った chunk の CRC は合っている", () => {
    const out = cleanImage(png(6), "image/png")!;
    const t = text(out);
    expect(t).not.toContain("SECRET");
    const at = t.indexOf("eXIf");
    expect(at).toBeGreaterThan(0);
    const data = out.subarray(at + 4, at + 4 + 26);
    expect(exifOrientation(data)).toBe(6);
    expect([...out.subarray(at + 4 + 26, at + 4 + 30)]).toEqual(crc(out.subarray(at, at + 4 + 26)));
    // IHDR のすぐあと
    expect(t.indexOf("IHDR")).toBeLessThan(at);
    expect(at).toBeLessThan(t.indexOf("IDAT"));
  });

  test("IEND が無い・長さが合わない PNG は null", () => {
    expect(cleanImage(png(1).subarray(0, 60), "image/png")).toBeNull();
    expect(cleanImage(bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xff, 0xff, 0xff, 0x49, 0x48, 0x44, 0x52]), "image/png")).toBeNull();
  });
});

const sub = (s: string | number[]) => bytes([bytes(s as never).length], bytes(s as never), [0]);
const gif = () =>
  bytes(
    "GIF89a",
    [1, 0, 1, 0, 0x80, 0, 0],
    [0, 0, 0, 255, 255, 255],
    [0x21, 0xff, 11], "XMP DataXMP", sub("<x>XMP-SECRET"),
    [0x21, 0xff, 11], "NETSCAPE2.0", [3, 1, 0, 0, 0],
    [0x21, 0xfe], sub("COMMENT-SECRET"),
    [0x21, 0xf9, 4, 0, 0, 0, 0, 0],
    [0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2], sub([1, 2, 3]),
    [0x3b],
    "TRAILING-SECRET",
  );

describe("GIF", () => {
  test("コメント・XMP・末尾のデータを取り除く。動きの印と、画像は残す", () => {
    const out = cleanImage(gif(), "image/gif")!;
    expect(out).not.toBeNull();
    const t = text(out);
    expect(t).not.toContain("SECRET");
    expect(t).not.toContain("XMP Data");
    expect(t).toContain("NETSCAPE2.0");
    expect(out[out.length - 1]).toBe(0x3b);
  });

  test("途中で切れた GIF は null", () => {
    expect(cleanImage(gif().subarray(0, 50), "image/gif")).toBeNull();
  });
});

const riff = (...chunks: Uint8Array[]) => {
  const body = bytes("WEBP", ...chunks);
  const size = body.length;
  return bytes("RIFF", [size & 255, (size >> 8) & 255, (size >> 16) & 255, size >>> 24], body);
};
const wchunk = (type: string, data: Uint8Array | string | number[]) => {
  const d = bytes(data as never);
  return bytes(type, [d.length & 255, (d.length >> 8) & 255, (d.length >> 16) & 255, d.length >>> 24], d, d.length & 1 ? [0] : []);
};
const webp = (orientation: number) =>
  riff(
    wchunk("VP8X", [0x2c, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
    wchunk("ICCP", "icc-data!"),
    wchunk("VP8 ", [1, 2, 3, 4, 5]),
    wchunk("EXIF", tiff(orientation)),
    wchunk("XMP ", "<x:xmpmeta>XMP-SECRET</x:xmpmeta>"),
  );

describe("WebP", () => {
  test("EXIF と XMP を取り除き、VP8X の印と RIFF の大きさを直す", () => {
    const out = cleanImage(webp(1), "image/webp")!;
    expect(out).not.toBeNull();
    const t = text(out);
    for (const secret of ["SECRET", "EXIF", "XMP "]) expect(t).not.toContain(secret);
    expect(t).toContain("ICCP");
    expect(t).toContain("VP8 ");
    const x = t.indexOf("VP8X");
    expect(out[x + 8]! & 0x0c).toBe(0);
    expect(out[x + 8]! & 0x20).toBe(0x20);
    expect(out[4]! | (out[5]! << 8) | (out[6]! << 16)).toBe(out.length - 8);
  });

  test("向きは、向きだけの EXIF にして残し、印を付ける", () => {
    const out = cleanImage(webp(8), "image/webp")!;
    const t = text(out);
    expect(t).not.toContain("SECRET");
    const at = t.indexOf("EXIF");
    expect(exifOrientation(out.subarray(at + 8, at + 8 + 26))).toBe(8);
    expect(out[t.indexOf("VP8X") + 8]! & 0x08).toBe(0x08);
    expect(out[4]! | (out[5]! << 8) | (out[6]! << 16)).toBe(out.length - 8);
  });

  test("壊れた WebP は null", () => {
    expect(cleanImage(webp(1).subarray(0, 30), "image/webp")).toBeNull();
  });
});

describe("そのほか", () => {
  test("AVIF は安全に取り除けないので null（公開しない）", () => {
    expect(cleanImage(bytes([0, 0, 0, 24], "ftypavif", [0, 0, 0, 0], "avifmif1"), "image/avif")).toBeNull();
  });
  test("知らない種類は null", () => {
    expect(cleanImage(bytes("abc"), "image/svg+xml")).toBeNull();
  });
});

