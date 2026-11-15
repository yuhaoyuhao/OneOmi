import { api } from "./api";

/** Runs operations one at a time in call order. A rejected operation never blocks the next. */
export type SerialQueue = <T>(operation: () => Promise<T>) => Promise<T>;

export function createSerialQueue(): SerialQueue {
  let tail: Promise<void> = Promise.resolve();
  return (operation) => {
    const result = tail.then(operation, operation);
    tail = result.then(() => undefined, () => undefined);
    return result;
  };
}

export interface JsonStoreOptions<Doc> {
  /** App-data file name. */
  file: string;
  /** Builds the module's own error class; used for failures the store itself detects. */
  createError: (message: string) => Error;
  /** Document for a missing or blank file. */
  empty: () => Doc;
  /** Validate parsed JSON into the current document type. Throw the module's own error on bad input. */
  parse: (value: unknown) => Doc;
  /**
   * Message to throw when the file exists but is blank. Leave it out to treat a
   * blank file like a missing one. Set it where a blank file must never be
   * replaced by an empty document.
   */
  emptyFileError?: string;
  /**
   * Upgrade hook for older formats. When the stored `version` is a number below
   * `version`, `run` receives the raw object and returns one that `parse`
   * accepts. Nothing is written back until the next ordinary write. No format
   * has ever shipped before version 1, so no module sets this yet.
   */
  migrate?: { version: number; run: (legacy: Record<string, unknown>, fromVersion: number) => unknown };
  /** Called after each successful write with the document that was written. */
  afterWrite?: (document: Doc) => void;
  /** Share a queue between stores whose writes must not interleave. Default: a queue of its own. */
  queue?: SerialQueue;
}

/** A document read for modification, plus the right to write it back. */
export interface OpenDocument<Doc> {
  readonly document: Doc;
  /**
   * Compare-and-swap write: the backend refuses it if the file changed since
   * it was read, and the refusal reaches the caller unchanged (no retry, no
   * merge). A successful write moves the baseline forward, so a second write
   * through the same handle, such as a rollback, is checked against the first.
   */
  write(next: Doc): Promise<void>;
}

export interface JsonStore<Doc> {
  /** Read and validate. Safe to call at any time; it does not wait for writers. */
  read(): Promise<Doc>;
  /** Read and validate, keeping the file fingerprint. Call it only inside `queue`. */
  open(): Promise<OpenDocument<Doc>>;
  /** Serializes read-modify-write cycles. Do not call `queue` from inside a queued operation. */
  queue: SerialQueue;
}

export function createJsonStore<Doc>(options: JsonStoreOptions<Doc>): JsonStore<Doc> {
  const { file, createError, empty, parse, emptyFileError, migrate, afterWrite } = options;

  function decode(content: string | null | undefined): Doc {
    if (content === null || content === undefined || content.trim() === "") return empty();
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      throw createError(`${file} 不是有效 JSON`);
    }
    if (migrate && typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const legacy = parsed as Record<string, unknown>;
      if (typeof legacy.version === "number" && legacy.version < migrate.version) {
        parsed = migrate.run(legacy, legacy.version);
      }
    }
    return parse(parsed);
  }

  async function load(): Promise<{ document: Doc; fingerprint: string }> {
    const result = await api.readAppData(file);
    if (emptyFileError !== undefined && result.exists && (!result.content || result.content.trim() === "")) {
      throw createError(emptyFileError);
    }
    return { document: decode(result.content), fingerprint: result.fingerprint ?? "" };
  }

  return {
    read: async () => (await load()).document,
    open: async () => {
      const loaded = await load();
      let fingerprint = loaded.fingerprint;
      return {
        document: loaded.document,
        write: async (next) => {
          const result = await api.writeAppData(file, JSON.stringify(next, null, 2), fingerprint);
          fingerprint = result.fingerprint;
          afterWrite?.(next);
        },
      };
    },
    queue: options.queue ?? createSerialQueue(),
  };
}

/**
 * Write `first`, then run `second` (normally a write to another file). If
 * `second` fails, put `first` back to what was read and rethrow its error. If
 * the put-back also fails, throw what `rollbackFailed` builds from both errors.
 * Use it where the first file holds a recoverable copy: a failure leaves either
 * both files changed or neither, never only the copy.
 */
export async function writeWithRollback<Doc>(
  first: OpenDocument<Doc>,
  next: Doc,
  second: () => Promise<void>,
  rollbackFailed: (rollbackError: unknown, error: unknown) => Error,
): Promise<void> {
  await first.write(next);
  try {
    await second();
  } catch (error) {
    try {
      await first.write(first.document);
    } catch (rollbackError) {
      throw rollbackFailed(rollbackError, error);
    }
    throw error;
  }
}
