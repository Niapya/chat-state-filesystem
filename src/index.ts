import type { Lock, QueueEntry, StateAdapter } from "chat";

export interface FileSystem {
  mkdir(path: string, options?: { recursive?: boolean }): Promise<unknown>;
  readFile(path: string, encoding: "utf8"): Promise<string>;
  rm?(path: string, options?: { force?: boolean }): Promise<unknown>;
  unlink?(path: string): Promise<unknown>;
  writeFile(path: string, data: string, encoding: "utf8"): Promise<unknown>;
}

export interface FileSystemStateAdapterOptions {
  /** Filesystem implementation used to persist the state directory. */
  fs: FileSystem;
  /** Override lock token generation. */
  generateToken?: () => string;
  /** Root directory for persisted state. Defaults to ".chat-state". */
  path?: string;
}

interface CacheFile {
  expiresAt: number | null;
  value: unknown;
}

interface ListFile {
  expiresAt: number | null;
  items: unknown[];
}

type FileMutation<TValue, TResult> = (
  value: TValue | null
) => { delete?: boolean; result: TResult; value?: TValue } | Promise<{
  delete?: boolean;
  result: TResult;
  value?: TValue;
}>;

const fileLocks = new Map<string, Promise<unknown>>();

export class FileSystemStateAdapter implements StateAdapter {
  private readonly fs: FileSystem;
  private readonly generateToken: () => string;
  private readonly rootPath: string;
  private connected = false;
  private connectPromise: Promise<void> | null = null;

  constructor(options: FileSystemStateAdapterOptions) {
    this.fs = options.fs;
    this.generateToken = options.generateToken ?? defaultGenerateToken;
    this.rootPath = trimTrailingSlash(options.path ?? ".chat-state");
  }

  async connect(): Promise<void> {
    if (this.connected) {
      return;
    }

    if (!this.connectPromise) {
      this.connectPromise = (async () => {
        await this.ensureDirectories();
        await this.withFileLock(this.subscriptionsPath(), async () => {
          const subscriptions = await this.readJson<string[]>(
            this.subscriptionsPath(),
            []
          );
          await this.writeJson(this.subscriptionsPath(), subscriptions);
        });
        this.connected = true;
      })().finally(() => {
        this.connectPromise = null;
      });
    }

    await this.connectPromise;
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    this.connectPromise = null;
  }

  async subscribe(threadId: string): Promise<void> {
    await this.mutateFile<string[], void>(
      this.subscriptionsPath(),
      [],
      (subscriptions) => {
        const next = subscriptions ?? [];
        if (!next.includes(threadId)) {
          next.push(threadId);
        }
        return { result: undefined, value: next };
      }
    );
  }

  async unsubscribe(threadId: string): Promise<void> {
    await this.mutateFile<string[], void>(
      this.subscriptionsPath(),
      [],
      (subscriptions) => ({
        result: undefined,
        value: (subscriptions ?? []).filter(
          (subscription) => subscription !== threadId
        ),
      })
    );
  }

  async isSubscribed(threadId: string): Promise<boolean> {
    this.ensureConnected();
    return await this.withFileLock(this.subscriptionsPath(), async () => {
      const subscriptions = await this.readJson<string[]>(
        this.subscriptionsPath(),
        []
      );
      return (subscriptions ?? []).includes(threadId);
    });
  }

  async acquireLock(threadId: string, ttlMs: number): Promise<Lock | null> {
    const lockPath = this.lockPath(threadId);
    return await this.mutateFile<Lock, Lock | null>(
      lockPath,
      null,
      (existingLock) => {
        if (existingLock && existingLock.expiresAt > Date.now()) {
          return { result: null, value: existingLock };
        }

        const lock: Lock = {
          expiresAt: Date.now() + ttlMs,
          threadId,
          token: this.generateToken(),
        };

        return { result: lock, value: lock };
      }
    );
  }

  async forceReleaseLock(threadId: string): Promise<void> {
    await this.deleteFile(this.lockPath(threadId));
  }

  async releaseLock(lock: Lock): Promise<void> {
    await this.mutateFile<Lock, void>(this.lockPath(lock.threadId), null, (
      existingLock
    ) => {
      if (existingLock?.token === lock.token) {
        return { delete: true, result: undefined };
      }

      return { result: undefined, value: existingLock ?? undefined };
    });
  }

  async extendLock(lock: Lock, ttlMs: number): Promise<boolean> {
    return await this.mutateFile<Lock, boolean>(
      this.lockPath(lock.threadId),
      null,
      (existingLock) => {
        if (!existingLock || existingLock.token !== lock.token) {
          return { result: false, value: existingLock ?? undefined };
        }

        if (existingLock.expiresAt <= Date.now()) {
          return { delete: true, result: false };
        }

        const extendedLock = {
          ...existingLock,
          expiresAt: Date.now() + ttlMs,
        };
        return { result: true, value: extendedLock };
      }
    );
  }

  async get<T = unknown>(key: string): Promise<T | null> {
    return await this.mutateFile<CacheFile, T | null>(
      this.cachePath(key),
      null,
      (cached) => {
        if (!cached) {
          return { result: null };
        }

        if (isExpired(cached.expiresAt)) {
          return { delete: true, result: null };
        }

        return { result: cached.value as T, value: cached };
      }
    );
  }

  async set<T = unknown>(key: string, value: T, ttlMs?: number): Promise<void> {
    await this.mutateFile<CacheFile, void>(this.cachePath(key), null, () => ({
      result: undefined,
      value: {
        expiresAt: ttlMs ? Date.now() + ttlMs : null,
        value,
      },
    }));
  }

  async setIfNotExists(
    key: string,
    value: unknown,
    ttlMs?: number
  ): Promise<boolean> {
    return await this.mutateFile<CacheFile, boolean>(
      this.cachePath(key),
      null,
      (existing) => {
        if (existing && !isExpired(existing.expiresAt)) {
          return { result: false, value: existing };
        }

        return {
          result: true,
          value: {
            expiresAt: ttlMs ? Date.now() + ttlMs : null,
            value,
          },
        };
      }
    );
  }

  async delete(key: string): Promise<void> {
    await this.deleteFile(this.cachePath(key));
  }

  async appendToList(
    key: string,
    value: unknown,
    options?: { maxLength?: number; ttlMs?: number }
  ): Promise<void> {
    await this.mutateFile<ListFile, void>(
      this.listPath(key),
      null,
      (existing) => {
        const items =
          existing && !isExpired(existing.expiresAt) ? existing.items : [];
        items.push(value);

        const maxLength = options?.maxLength;
        const trimmedItems =
          maxLength && items.length > maxLength
            ? items.slice(items.length - maxLength)
            : items;

        return {
          result: undefined,
          value: {
            expiresAt: options?.ttlMs ? Date.now() + options.ttlMs : null,
            items: trimmedItems,
          },
        };
      }
    );
  }

  async getList<T = unknown>(key: string): Promise<T[]> {
    return await this.mutateFile<ListFile, T[]>(
      this.listPath(key),
      null,
      (list) => {
        if (!list) {
          return { result: [] };
        }

        if (isExpired(list.expiresAt)) {
          return { delete: true, result: [] };
        }

        return { result: list.items as T[], value: list };
      }
    );
  }

  async enqueue(
    threadId: string,
    entry: QueueEntry,
    maxSize: number
  ): Promise<number> {
    return await this.mutateFile<QueueEntry[], number>(
      this.queuePath(threadId),
      [],
      (existingQueue) => {
        const queue = (existingQueue ?? []).filter(
          (queuedEntry) => queuedEntry.expiresAt > Date.now()
        );
        queue.push(entry);

        const trimmedQueue =
          maxSize > 0 && queue.length > maxSize
            ? queue.slice(queue.length - maxSize)
            : queue;

        return {
          result: trimmedQueue.length,
          value: trimmedQueue,
        };
      }
    );
  }

  async dequeue(threadId: string): Promise<QueueEntry | null> {
    return await this.mutateFile<QueueEntry[], QueueEntry | null>(
      this.queuePath(threadId),
      [],
      (existingQueue) => {
        const queue = (existingQueue ?? []).filter(
          (entry) => entry.expiresAt > Date.now()
        );
        const entry = queue.shift() ?? null;

        if (queue.length === 0) {
          return { delete: true, result: entry };
        }

        return { result: entry, value: queue };
      }
    );
  }

  async queueDepth(threadId: string): Promise<number> {
    return await this.mutateFile<QueueEntry[], number>(
      this.queuePath(threadId),
      [],
      (existingQueue) => {
        const queue = (existingQueue ?? []).filter(
          (entry) => entry.expiresAt > Date.now()
        );

        if (queue.length === 0) {
          return { delete: true, result: 0 };
        }

        return { result: queue.length, value: queue };
      }
    );
  }

  getPath(): string {
    return this.rootPath;
  }

  private async mutateFile<TValue, TResult>(
    path: string,
    fallback: TValue | null,
    mutation: FileMutation<TValue, TResult>
  ): Promise<TResult> {
    this.ensureConnected();
    return await this.withFileLock(path, async () => {
      const value = await this.readJson<TValue>(path, fallback);
      const next = await mutation(value);

      if (next.delete) {
        await this.deleteFileUnlocked(path);
      } else if (next.value !== undefined) {
        await this.writeJson(path, next.value);
      }

      return next.result;
    });
  }

  private async readJson<TValue>(
    path: string,
    fallback: TValue | null
  ): Promise<TValue | null> {
    try {
      return JSON.parse(await this.fs.readFile(path, "utf8")) as TValue;
    } catch (error) {
      if (isNotFoundError(error)) {
        return fallback;
      }
      throw error;
    }
  }

  private async writeJson(path: string, value: unknown): Promise<void> {
    await this.fs.writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  }

  private async deleteFile(path: string): Promise<void> {
    this.ensureConnected();
    await this.withFileLock(path, async () => {
      await this.deleteFileUnlocked(path);
    });
  }

  private async deleteFileUnlocked(path: string): Promise<void> {
    if (this.fs.rm) {
      await this.fs.rm(path, { force: true });
      return;
    }

    if (this.fs.unlink) {
      try {
        await this.fs.unlink(path);
      } catch (error) {
        if (!isNotFoundError(error)) {
          throw error;
        }
      }
      return;
    }

    await this.fs.writeFile(path, "", "utf8");
  }

  private async ensureDirectories(): Promise<void> {
    await this.fs.mkdir(this.rootPath, { recursive: true });
    await Promise.all([
      this.fs.mkdir(this.join("locks"), { recursive: true }),
      this.fs.mkdir(this.join("cache"), { recursive: true }),
      this.fs.mkdir(this.join("lists"), { recursive: true }),
      this.fs.mkdir(this.join("queues"), { recursive: true }),
    ]);
  }

  private async withFileLock<T>(
    path: string,
    task: () => Promise<T>
  ): Promise<T> {
    const previous = fileLocks.get(path) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(task);
    const tail = next.catch(() => undefined);
    fileLocks.set(path, tail);

    try {
      return await next;
    } finally {
      if (fileLocks.get(path) === tail) {
        fileLocks.delete(path);
      }
    }
  }

  private subscriptionsPath(): string {
    return this.join("subscriptions.json");
  }

  private lockPath(threadId: string): string {
    return this.join("locks", `${encodeKey(threadId)}.json`);
  }

  private cachePath(key: string): string {
    return this.join("cache", `${encodeKey(key)}.json`);
  }

  private listPath(key: string): string {
    return this.join("lists", `${encodeKey(key)}.json`);
  }

  private queuePath(threadId: string): string {
    return this.join("queues", `${encodeKey(threadId)}.json`);
  }

  private join(...parts: string[]): string {
    return [this.rootPath, ...parts].join("/");
  }

  private ensureConnected(): void {
    if (!this.connected) {
      throw new Error(
        "FileSystemStateAdapter is not connected. Call connect() first."
      );
    }
  }
}

export function createFileSystemState(
  options: FileSystemStateAdapterOptions
): FileSystemStateAdapter {
  return new FileSystemStateAdapter(options);
}

function encodeKey(key: string): string {
  return encodeURIComponent(key).replaceAll(".", "%2E");
}

function isExpired(expiresAt: number | null): boolean {
  return expiresAt !== null && expiresAt <= Date.now();
}

function isNotFoundError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

function trimTrailingSlash(path: string): string {
  return path.replace(/\/+$/, "") || ".";
}

function defaultGenerateToken(): string {
  return `fs_${Date.now()}_${Math.random().toString(36).slice(2, 15)}`;
}
