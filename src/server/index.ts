import { context, createServer, getServerPort, reddit, redis } from '@devvit/web/server';
import type { Request } from 'express';
import { createKarmaForgeApp } from './app.js';
import { resolveDevvitActor } from './devvitActor.js';
import type { KvStore, RequestActor, RuntimeBridge } from './storage.js';

/**
 * Production Devvit Redis adapter backed directly by `@devvit/web/server`'s `redis` client.
 */
const devvitRedisStore: KvStore = {
  async get(key) {
    return redis.get(key);
  },
  async set(key, value) {
    await redis.set(key, value);
  },
  async setIfAbsent(key, value, ttlSeconds) {
    const result = await redis.set(key, value, {
      nx: true,
      ...(ttlSeconds && ttlSeconds > 0
        ? { expiration: new Date(Date.now() + ttlSeconds * 1000) }
        : {}),
    });
    return result === 'OK';
  },
  async del(key) {
    await redis.del(key);
  },
  async hGetAll(key) {
    return redis.hGetAll(key);
  },
  async hSet(key, fieldValues) {
    await redis.hSet(key, fieldValues);
  },
  async hSetNX(key, field, value) {
    const inserted = await redis.hSetNX(key, field, value);
    return inserted === 1;
  },
  async hIncrBy(key, field, value) {
    return redis.hIncrBy(key, field, value);
  },
  async zAdd(key, member, score) {
    await redis.zAdd(key, { member, score });
  },
  async zRange(key, start, stop) {
    return redis.zRange(key, start, stop, { by: 'rank' });
  },
  async zCard(key) {
    return redis.zCard(key);
  },
};

const devvitBridge: RuntimeBridge = {
  runtimeMode: 'devvit',
  async getRequestActor(req: Request): Promise<RequestActor> {
    const fetchedUsername = context.userId
      ? await reddit.getCurrentUsername().catch(() => undefined)
      : undefined;
    return resolveDevvitActor(
      {
        userId: context.userId,
        loid: context.loid,
        username: context.username,
        subredditName: context.subredditName,
        postId: context.postId,
        postData: context.postData,
      },
      {
        fetchedUsername,
        guestHint: req.header('x-karmaforge-guest') ?? undefined,
      },
    );
  },
  async submitSpoilerFreeComment({ postId, text, isAuthenticated }) {
    if (isAuthenticated === false || !context.userId) {
      return {
        postedTo: 'clipboard-only',
        commentId: null,
        message: 'Sign in to Reddit to post directly — copied your spoiler-free grid to clipboard!',
      };
    }
    if (!postId || !postId.startsWith('t3_')) {
      return {
        postedTo: 'clipboard-only',
        commentId: null,
        message: 'Copied your spoiler-free grid — paste it into the daily post thread!',
      };
    }

    const comment = await reddit.submitComment({
      id: postId as `t3_${string}`,
      text,
      runAs: 'USER',
    });

    return {
      postedTo: 'reddit',
      commentId: comment.id,
      message: 'Posted your spoiler-free KarmaForge grid straight to this thread!',
    };
  },
  async createDailyPost({ subredditName, title, dateKey, puzzleId }) {
    const cleanSub = subredditName.replace(/^r\//, '');
    const post = await reddit.submitCustomPost({
      subredditName: cleanSub,
      title,
      postData: {
        dateKey,
        puzzleId,
      },
    });
    return {
      postId: post.id,
      url: `https://reddit.com/r/${cleanSub}/comments/${post.id.replace(/^t3_/, '')}`,
    };
  },
};

const app = createKarmaForgeApp({
  store: devvitRedisStore,
  bridge: devvitBridge,
});

const server = createServer(app);
const port = getServerPort();

server.on('error', (err) => {
  console.error('[KarmaForge Devvit Server] Error:', err);
});

server.listen(port, () => {
  console.log(`[KarmaForge Devvit Server] Listening on port ${port}`);
});
