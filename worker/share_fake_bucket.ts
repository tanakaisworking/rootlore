// テスト用の R2 の代わり（メモリ）。条件付き書き込み（If-None-Match: * と etagMatches）、一覧、customMetadata を、本物の R2 と同じ形で扱う。
// 本物の R2 との違いは、etag の作り方と、beforePut で「書き込みの直前に別の操作を差し込める」こと（競合のテスト用）
import type { ShareBucket } from "./share_store";

type Stored = { body: Uint8Array; etag: string; customMetadata: Record<string, string>; contentType?: string };

async function etagOf(body: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", body));
  return [...digest.slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export class FakeBucket implements ShareBucket {
  readonly objects = new Map<string, Stored>();
  /** put の直前に呼ばれる（条件を確かめる前）。競合を起こすために使う */
  beforePut?: (key: string) => Promise<void>;
  puts: string[] = [];
  lists = 0;

  private toObject(key: string, s: Stored) {
    return {
      key,
      etag: s.etag,
      size: s.body.length,
      customMetadata: s.customMetadata,
      httpMetadata: { contentType: s.contentType },
      body: new Response(s.body).body!,
      text: async () => new TextDecoder().decode(s.body),
      json: async () => JSON.parse(new TextDecoder().decode(s.body)),
      arrayBuffer: async () => s.body.slice().buffer,
    };
  }

  async get(key: string): Promise<any> {
    const s = this.objects.get(key);
    return s ? this.toObject(key, s) : null;
  }

  /** head の直前に呼ばれる。一覧と削除のあいだの入れ替わりを起こすために使う */
  beforeHead?: (key: string) => Promise<void>;

  async head(key: string): Promise<any> {
    await this.beforeHead?.(key);
    const s = this.objects.get(key);
    return s ? this.toObject(key, s) : null;
  }

  async put(key: string, value: any, options: any = {}): Promise<any> {
    await this.beforePut?.(key);
    const current = this.objects.get(key);
    const only = options.onlyIf;
    if (only instanceof Headers) {
      if (only.get("If-None-Match") === "*" && current) return null;
    } else if (only) {
      if (only.etagMatches !== undefined && current?.etag !== only.etagMatches) return null;
      if (only.etagDoesNotMatch !== undefined && current?.etag === only.etagDoesNotMatch) return null;
    }
    const body =
      typeof value === "string" ? new TextEncoder().encode(value) : value instanceof ArrayBuffer ? new Uint8Array(value) : (value as Uint8Array);
    const stored: Stored = {
      body: new Uint8Array(body),
      // 本物の R2 と同じく、etag は本文から決まる（同じ本文なら同じ etag）。ただし本文が違えば必ず違う
      etag: await etagOf(new Uint8Array(body)),
      customMetadata: options.customMetadata ?? {},
      contentType: options.httpMetadata?.contentType,
    };
    this.objects.set(key, stored);
    this.puts.push(key);
    return this.toObject(key, stored);
  }

  async delete(keys: string | string[]): Promise<void> {
    for (const key of Array.isArray(keys) ? keys : [keys]) this.objects.delete(key);
  }

  async list(options: any = {}): Promise<any> {
    this.lists++;
    const prefix = options.prefix ?? "";
    const keys = [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
    const start = options.cursor ? keys.findIndex((k) => k > options.cursor) : 0;
    const limit = options.limit ?? 1000;
    const slice = start < 0 ? [] : keys.slice(start, start + limit);
    const truncated = start >= 0 && start + limit < keys.length;
    return {
      objects: slice.map((k) => this.toObject(k, this.objects.get(k)!)),
      truncated,
      cursor: truncated ? slice[slice.length - 1] : undefined,
    };
  }

  /** 公開側から見える（meta が公開中）キーの一覧ではなく、置いてあるキーすべて */
  keys(prefix = ""): string[] {
    return [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
  }

  /** ノートの索引のうち、公開を指しているもの（手放したあとの、空の置き物は数えない） */
  noteIndexes(): string[] {
    return this.keys("x/").filter((k) => this.objects.get(k)!.customMetadata.id);
  }

  /** 保存してあるすべての本文を、ひとつの文字列にする（漏れの確認用） */
  dump(): string {
    return [...this.objects.entries()]
      .map(([k, v]) => k + "\n" + JSON.stringify(v.customMetadata) + "\n" + new TextDecoder().decode(v.body))
      .join("\n---\n");
  }
}

