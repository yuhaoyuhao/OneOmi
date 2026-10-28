import { unzipSync, Unzip, UnzipInflate, strFromU8 } from "fflate";

const MAX_ENTRIES = 20_000;
const MAX_EXPANDED = 64 * 1024 * 1024;
const MAX_PART = 32 * 1024 * 1024;
const INFLATE_CHUNK = 64 * 1024;
const YIELD_BYTES = 1024 * 1024;

function list(bytes: Uint8Array): Array<{ name: string; size: number }> {
  if (bytes.byteLength === 0) throw new Error("归档内容为空");
  const entries: Array<{ name: string; size: number }> = [];
  unzipSync(bytes, { filter(entry) {
    if (entries.length >= MAX_ENTRIES) throw new Error("归档条目超过 20000 个上限");
    entries.push({ name: entry.name, size: entry.originalSize });
    return false;
  } });
  return entries;
}

export const fflate = {
  list,
  async unzip(bytes: Uint8Array, names?: string[]): Promise<Record<string, Uint8Array>> {
    const entries = list(bytes);
    const selected = new Set(names ?? entries.map((entry) => entry.name));
    let declared = 0;
    for (const entry of entries) {
      if (!selected.has(entry.name)) continue;
      declared += entry.size;
      if (entry.size > MAX_PART || declared > MAX_EXPANDED) throw new Error("归档解压内容超过大小上限");
    }
    const result: Record<string, Uint8Array> = Object.create(null);
    let total = 0;
    let count = 0;
    const unzip = new Unzip((entry) => {
      if (++count > MAX_ENTRIES) throw new Error("归档条目超过 20000 个上限");
      if (!selected.has(entry.name)) return;
      let size = 0;
      const chunks: Uint8Array[] = [];
      entry.ondata = (error, chunk, final) => {
        if (error) throw error;
        size += chunk.length;
        total += chunk.length;
        if (size > MAX_PART || total > MAX_EXPANDED) {
          entry.terminate();
          throw new Error("归档实际解压内容超过大小上限");
        }
        chunks.push(chunk);
        if (final) {
          const content = new Uint8Array(size);
          let offset = 0;
          for (const part of chunks) { content.set(part, offset); offset += part.length; }
          result[entry.name] = content;
        }
      };
      entry.start();
    });
    unzip.register(UnzipInflate);
    // Bound each inflate step as well as retained output, even for forged size headers.
    // Yield between chunks so a large but valid archive does not monopolize the
    // WebView event loop while this async API is inflating it.
    let nextYield = YIELD_BYTES;
    for (let offset = 0; offset < bytes.length; offset += INFLATE_CHUNK) {
      const end = Math.min(bytes.length, offset + INFLATE_CHUNK);
      unzip.push(bytes.subarray(offset, end), end >= bytes.length);
      if (end >= nextYield && end < bytes.length) {
        nextYield += YIELD_BYTES;
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
    }
    return result;
  },
  async readText(bytes: Uint8Array): Promise<string> {
    return strFromU8(bytes);
  },
};
