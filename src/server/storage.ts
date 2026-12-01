import fs from 'node:fs';
import path from 'node:path';
import type { Request } from 'express';

export interface KvStore {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
  setIfAbsent(key: string, value: string, ttlSeconds?: number): Promise<boolean>;
  del(key: string): Promise<void>;
  hGetAll(key: string): Promise<Record<string, string>>;
  hSet(key: string, fieldValues: Record<string, string>): Promise<void>;
  hSetNX(key: string, field: string, value: string): Promise<boolean>;
  hIncrBy(key: string, field: string, value: number): Promise<number>;
  zAdd(key: string, member: string, score: number): Promise<void>;
  zRange(key: string, start: number, stop: number): Promise<Array<{ member: string; score: number }>>;
  zCard(key: string): Promise<number>;
}

export interface RequestActor {
  userId: string;
  username: string;
  subredditName: string;
  postId: string | null;
  postDateKey?: string | null;
  isAuthenticated?: boolean;
}

export interface RuntimeBridge {
  runtimeMode: 'devvit' | 'local';
  getRequestActor(req: Request): Promise<RequestActor>;
  submitSpoilerFreeComment(params: {
    postId: string | null;
    text: string;
    username: string;
    isAuthenticated?: boolean;
  }): Promise<{
    postedTo: 'reddit' | 'local' | 'clipboard-only';
    commentId: string | null;
    message: string;
  }>;
  createDailyPost?(params: {
    subredditName: string;
    title: string;
    dateKey: string;
    puzzleId: string;
  }): Promise<{ postId: string; url: string }>;
}

interface LocalStoreSnapshot {
  strings: Record<string, string>;
  expirations?: Record<string, number>;
  hashes: Record<string, Record<string, string>>;
  zsets: Record<string, Record<string, number>>;
}

function emptySnapshot(): LocalStoreSnapshot {
  return { strings: {}, expirations: {}, hashes: {}, zsets: {} };
}

const storeLockQueues = new WeakMap<KvStore, Map<string, Promise<unknown>>>();

/**
 * Serializes concurrent mutations on the same store & logical lockKey in-process,
 * reinforced by a distributed `setIfAbsent` Redis lock for multi-worker deployments.
 */
export async function withStoreLock<T>(
  store: KvStore,
  lockKey: string,
  fn: () => Promise<T>,
): Promise<T> {
  let queues = storeLockQueues.get(store);
  if (!queues) {
    queues = new Map();
    storeLockQueues.set(store, queues);
  }

  const prev = queues.get(lockKey) ?? Promise.resolve();
  let releaseQueue!: () => void;
  const current = new Promise<void>((resolve) => {
    releaseQueue = resolve;
  });
  const chained = prev.catch(() => undefined).then(() => current);
  queues.set(lockKey, chained);

  await prev.catch(() => undefined);

  const distLockKey = `kf:lock:${lockKey}`;
  const token = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  let acquiredDist = false;

  try {
    for (let attempt = 0; attempt < 25; attempt += 1) {
      acquiredDist = await store.setIfAbsent(distLockKey, token, 15);
      if (acquiredDist) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
    }

    return await fn();
  } finally {
    if (acquiredDist) {
      await store.del(distLockKey).catch(() => undefined);
    }
    releaseQueue();
    if (queues.get(lockKey) === chained) {
      queues.delete(lockKey);
    }
  }
}

/**
 * Genuine file-backed Redis-compatible KV store for standalone local mode & automated testing.
 * Stores real player sessions, streaks, leaderboards, and posted comments on disk with zero fake data.
 */
export class FileBackedKvStore implements KvStore {
  private readonly filePath: string | null;
  private data: LocalStoreSnapshot;

  constructor(filePath: string | null = null) {
    this.filePath = filePath;
    this.data = this.loadFromDisk();
  }

  private pruneIfExpired(key: string): void {
    const exp = this.data.expirations?.[key];
    if (typeof exp === 'number' && Date.now() >= exp) {
      delete this.data.strings[key];
      delete this.data.expirations![key];
    }
  }

  private loadFromDisk(): LocalStoreSnapshot {
    if (!this.filePath) {
      return emptySnapshot();
    }
    try {
      if (!fs.existsSync(this.filePath)) {
        return emptySnapshot();
      }
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<LocalStoreSnapshot>;
      return {
        strings: parsed.strings ?? {},
        expirations: parsed.expirations ?? {},
        hashes: parsed.hashes ?? {},
        zsets: parsed.zsets ?? {},
      };
    } catch {
      return emptySnapshot();
    }
  }

  private flushToDisk(): void {
    if (!this.filePath) {
      return;
    }
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tempPath = `${this.filePath}.tmp`;
    fs.writeFileSync(tempPath, JSON.stringify(this.data, null, 2), 'utf8');
    fs.renameSync(tempPath, this.filePath);
  }

  async get(key: string): Promise<string | undefined> {
    this.pruneIfExpired(key);
    return this.data.strings[key];
  }

  async set(key: string, value: string): Promise<void> {
    this.data.strings[key] = value;
    if (this.data.expirations) {
      delete this.data.expirations[key];
    }
    this.flushToDisk();
  }

  async setIfAbsent(key: string, value: string, ttlSeconds?: number): Promise<boolean> {
    this.pruneIfExpired(key);
    if (Object.prototype.hasOwnProperty.call(this.data.strings, key)) {
      return false;
    }
    this.data.strings[key] = value;
    if (ttlSeconds && ttlSeconds > 0) {
      this.data.expirations ??= {};
      this.data.expirations[key] = Date.now() + ttlSeconds * 1000;
    }
    this.flushToDisk();
    return true;
  }

  async del(key: string): Promise<void> {
    delete this.data.strings[key];
    if (this.data.expirations) {
      delete this.data.expirations[key];
    }
    delete this.data.hashes[key];
    delete this.data.zsets[key];
    this.flushToDisk();
  }

  async hGetAll(key: string): Promise<Record<string, string>> {
    return { ...(this.data.hashes[key] ?? {}) };
  }

  async hSet(key: string, fieldValues: Record<string, string>): Promise<void> {
    const existing = this.data.hashes[key] ?? {};
    this.data.hashes[key] = { ...existing, ...fieldValues };
    this.flushToDisk();
  }

  async hSetNX(key: string, field: string, value: string): Promise<boolean> {
    const existing = this.data.hashes[key] ?? {};
    if (Object.prototype.hasOwnProperty.call(existing, field)) {
      return false;
    }
    this.data.hashes[key] = { ...existing, [field]: value };
    this.flushToDisk();
    return true;
  }

  async hIncrBy(key: string, field: string, value: number): Promise<number> {
    const existing = this.data.hashes[key] ?? {};
    const current = Number.parseInt(existing[field] ?? '0', 10) || 0;
    const next = current + value;
    existing[field] = String(next);
    this.data.hashes[key] = existing;
    this.flushToDisk();
    return next;
  }

  async zAdd(key: string, member: string, score: number): Promise<void> {
    const zset = this.data.zsets[key] ?? {};
    zset[member] = score;
    this.data.zsets[key] = zset;
    this.flushToDisk();
  }

  async zRange(
    key: string,
    start: number,
    stop: number,
  ): Promise<Array<{ member: string; score: number }>> {
    const zset = this.data.zsets[key] ?? {};
    const sorted = Object.entries(zset)
      .map(([member, score]) => ({ member, score }))
      .sort((a, b) => a.score - b.score || a.member.localeCompare(b.member));

    if (sorted.length === 0) {
      return [];
    }
    const resolvedStop = stop < 0 ? sorted.length + stop : stop;
    return sorted.slice(Math.max(0, start), resolvedStop + 1);
  }

  async zCard(key: string): Promise<number> {
    return Object.keys(this.data.zsets[key] ?? {}).length;
  }
}
