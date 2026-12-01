import crypto from 'node:crypto';
import { isValidDateKey } from '../shared/index.js';
import type { RequestActor } from './storage.js';

export interface DevvitContextSnapshot {
  userId?: string;
  loid?: string;
  username?: string;
  subredditName?: string;
  postId?: string;
  postData?: unknown;
}

function sanitizeToken(raw: string | undefined, maxLen = 48): string {
  if (typeof raw !== 'string') {
    return '';
  }
  return raw.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, maxLen);
}

/**
 * Reads a validated YYYY-MM-DD edition date bound to a Reddit custom post's `postData`.
 */
export function extractPostDateKey(postData: unknown): string | null {
  if (!postData || typeof postData !== 'object' || Array.isArray(postData)) {
    return null;
  }
  const candidate = (postData as { dateKey?: unknown }).dateKey;
  if (typeof candidate !== 'string') {
    return null;
  }
  const trimmed = candidate.trim();
  return isValidDateKey(trimmed) ? trimmed : null;
}

/**
 * Resolves a collision-free RequestActor from Devvit's request context:
 * - Logged-in Redditors use their verified `t2_*` `context.userId`.
 * - Logged-out Reddit visitors are isolated per session via `context.loid` (never a shared ID).
 * - Requests missing both fall back to an isolated per-guest/ephemeral identifier.
 */
export function resolveDevvitActor(
  ctx: DevvitContextSnapshot,
  options?: {
    fetchedUsername?: string;
    guestHint?: string;
    ephemeralId?: string;
  },
): RequestActor {
  const subredditName =
    typeof ctx.subredditName === 'string' && ctx.subredditName.trim().length > 0
      ? ctx.subredditName.startsWith('r/')
        ? ctx.subredditName
        : `r/${ctx.subredditName}`
      : 'r/KarmaForgeDaily';

  const postId = typeof ctx.postId === 'string' && ctx.postId.trim().length > 0 ? ctx.postId : null;
  const postDateKey = extractPostDateKey(ctx.postData);

  if (typeof ctx.userId === 'string' && ctx.userId.trim().length > 0) {
    const rawHandle = (options?.fetchedUsername ?? ctx.username ?? '').replace(/^u\//i, '').trim();
    const safeHandle = rawHandle.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24);
    return {
      userId: ctx.userId.trim(),
      username: safeHandle ? `u/${safeHandle}` : 'u/Redditor',
      subredditName,
      postId,
      postDateKey,
      isAuthenticated: true,
    };
  }

  const cleanLoid = sanitizeToken(ctx.loid, 48);
  if (cleanLoid) {
    return {
      userId: `loid_${cleanLoid}`,
      username: `u/Guest_${cleanLoid.slice(-6)}`,
      subredditName,
      postId,
      postDateKey,
      isAuthenticated: false,
    };
  }

  const cleanGuest = sanitizeToken(options?.guestHint, 48);
  const isolatedId = cleanGuest || options?.ephemeralId || crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  return {
    userId: `anon_${isolatedId}`,
    username: `u/Guest_${isolatedId.slice(-6)}`,
    subredditName,
    postId,
    postDateKey,
    isAuthenticated: false,
  };
}
