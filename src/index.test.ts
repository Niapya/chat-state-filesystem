/// <reference types="bun-types" />

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import {
  createFileSystemState,
  FileSystemStateAdapter,
} from "./index";

const tmpDir = join(import.meta.dir, "..", ".tmp");
const stateDir = join(tmpDir, ".chat-state");

describe("FileSystemStateAdapter", () => {
  let adapter: FileSystemStateAdapter;

  beforeEach(async () => {
    await fs.rm(tmpDir, { force: true, recursive: true });
    adapter = createFileSystemState({
      fs,
      generateToken: () => "token-1",
      path: stateDir,
    });
    await adapter.connect();
  });

  afterEach(async () => {
    await adapter.disconnect();
  });

  test("creates the expected state directory layout", async () => {
    expect(adapter).toBeInstanceOf(FileSystemStateAdapter);
    expect(adapter.getPath()).toBe(stateDir);

    expect(await readJson(join(stateDir, "subscriptions.json"))).toEqual([]);
    expect((await fs.stat(join(stateDir, "locks"))).isDirectory()).toBe(true);
    expect((await fs.stat(join(stateDir, "cache"))).isDirectory()).toBe(true);
    expect((await fs.stat(join(stateDir, "lists"))).isDirectory()).toBe(true);
    expect((await fs.stat(join(stateDir, "queues"))).isDirectory()).toBe(true);
  });

  test("persists subscriptions in subscriptions.json", async () => {
    await adapter.subscribe("slack:C123:1234.5678");
    expect(await readJson(join(stateDir, "subscriptions.json"))).toEqual([
      "slack:C123:1234.5678",
    ]);

    await adapter.disconnect();

    const restored = createFileSystemState({ fs, path: stateDir });
    await restored.connect();

    expect(await restored.isSubscribed("slack:C123:1234.5678")).toBe(true);

    await restored.unsubscribe("slack:C123:1234.5678");
    expect(await restored.isSubscribed("slack:C123:1234.5678")).toBe(false);
    await restored.disconnect();
  });

  test("supports get/set/delete round-trip via the cache", async () => {
    await adapter.set("k", { v: 1 });
    expect(await adapter.get<unknown>("k")).toEqual({ v: 1 });

    await adapter.delete("k");
    expect(await adapter.get("k")).toBeNull();
    expect(await Bun.file(join(stateDir, "cache", "k.json")).exists()).toBe(
      false
    );
  });

  test("isolates state between separate state directories", async () => {
    const otherStateDir = join(tmpDir, ".other-chat-state");
    const other = createFileSystemState({ fs, path: otherStateDir });
    await other.connect();

    await adapter.set("k", "from-a");
    expect(await other.get("k")).toBeNull();

    await other.disconnect();
  });

  test("stores locks per thread and uses injected token generation", async () => {
    const lock = await adapter.acquireLock("thread:1", 5_000);
    expect(lock).toEqual({
      expiresAt: expect.any(Number),
      threadId: "thread:1",
      token: "token-1",
    });
    expect(await adapter.acquireLock("thread:1", 5_000)).toBeNull();

    expect(
      await readJson(join(stateDir, "locks", "thread%3A1.json"))
    ).toEqual(lock);

    await adapter.releaseLock({
      expiresAt: Date.now() + 5_000,
      threadId: "thread:1",
      token: "wrong-token",
    });
    expect(await adapter.acquireLock("thread:1", 5_000)).toBeNull();

    await adapter.releaseLock(lock!);
    expect(await Bun.file(join(stateDir, "locks", "thread%3A1.json")).exists())
      .toBe(false);
  });

  test("force-releases and expires locks", async () => {
    await adapter.acquireLock("thread1", 5_000);
    await adapter.forceReleaseLock("thread1");
    expect(await adapter.acquireLock("thread1", 5_000)).not.toBeNull();

    await adapter.forceReleaseLock("thread1");
    const shortLock = await adapter.acquireLock("thread1", 10);
    expect(shortLock).not.toBeNull();
    await Bun.sleep(20);
    expect(await adapter.extendLock(shortLock!, 5_000)).toBe(false);
    expect(await adapter.acquireLock("thread1", 5_000)).not.toBeNull();
  });

  test("stores cache values one key per file with setIfNotExists and TTL", async () => {
    expect(await adapter.setIfNotExists("cache.key", "first")).toBe(true);
    expect(await adapter.setIfNotExists("cache.key", "second")).toBe(false);
    const cacheValue = await adapter.get<unknown>("cache.key");
    expect(cacheValue).toBe("first");

    expect(
      await readJson(join(stateDir, "cache", "cache%2Ekey.json"))
    ).toEqual({
      expiresAt: null,
      value: "first",
    });

    await adapter.set("ttl-key", { value: 1 }, 10);
    const ttlValue = await adapter.get<unknown>("ttl-key");
    expect(ttlValue).toEqual({ value: 1 });
    await Bun.sleep(20);
    const expiredValue = await adapter.get("ttl-key");
    expect(expiredValue).toBeNull();
    expect(await Bun.file(join(stateDir, "cache", "ttl-key.json")).exists())
      .toBe(false);
  });

  test("appends lists, trims newest items, and persists one list per file", async () => {
    for (let index = 1; index <= 5; index++) {
      await adapter.appendToList("list1", { id: index }, { maxLength: 3 });
    }

    expect(await adapter.getList("list1")).toEqual([
      { id: 3 },
      { id: 4 },
      { id: 5 },
    ]);
    expect(await readJson(join(stateDir, "lists", "list1.json"))).toEqual({
      expiresAt: null,
      items: [{ id: 3 }, { id: 4 }, { id: 5 }],
    });

    const restored = createFileSystemState({ fs, path: stateDir });
    await restored.connect();
    expect(await restored.getList("list1")).toEqual([
      { id: 3 },
      { id: 4 },
      { id: 5 },
    ]);
    await restored.disconnect();
  });

  test("expires lists and removes the file", async () => {
    await adapter.appendToList("list1", { id: 1 }, { ttlMs: 10 });
    await Bun.sleep(20);
    expect(await adapter.getList("list1")).toEqual([]);
    expect(await Bun.file(join(stateDir, "lists", "list1.json")).exists()).toBe(
      false
    );
  });

  test("enqueues, trims, dequeues, and expires one queue file per thread", async () => {
    const makeEntry = (id: string) => ({
      enqueuedAt: Date.now(),
      expiresAt: Date.now() + 90_000,
      message: { id },
    });

    await adapter.enqueue("thread1", makeEntry("m1") as never, 2);
    await adapter.enqueue("thread1", makeEntry("m2") as never, 2);
    expect(await adapter.enqueue("thread1", makeEntry("m3") as never, 2)).toBe(
      2
    );
    expect(await readJson(join(stateDir, "queues", "thread1.json"))).toHaveLength(
      2
    );

    expect(await adapter.queueDepth("thread1")).toBe(2);
    const dequeued1 = await adapter.dequeue("thread1");
    const dequeued2 = await adapter.dequeue("thread1");
    expect((dequeued1 as { message?: { id: string } } | null)?.message).toEqual(
      { id: "m2" }
    );
    expect((dequeued2 as { message?: { id: string } } | null)?.message).toEqual(
      { id: "m3" }
    );
    expect(await adapter.dequeue("thread1")).toBeNull();
    expect(await Bun.file(join(stateDir, "queues", "thread1.json")).exists())
      .toBe(false);

    await adapter.enqueue(
      "thread1",
      {
        enqueuedAt: Date.now(),
        expiresAt: Date.now() - 1,
        message: { id: "expired" },
      } as never,
      10
    );
    expect(await adapter.queueDepth("thread1")).toBe(0);
  });
});

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await fs.readFile(path, "utf8"));
}
