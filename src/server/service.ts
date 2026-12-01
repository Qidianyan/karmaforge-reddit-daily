import {
  CREATOR_CLEAR_KARMA_BONUS,
  CREATOR_VOTE_KARMA_WEIGHT,
  MAX_ATTEMPTS,
  applyStreakWin,
  buildPlayerStreak,
  buildSeedCommunityNominees,
  communitySubmissionToPuzzleDefinition,
  computeCrowdConsensus,
  computeLeaderboardSortKey,
  computeSpeedCombo,
  containsExternalLink,
  generateSpoilerFreeShareMarkdown,
  getArchiveDateKeys,
  getEffectiveCurrentStreak,
  getIssueNumberForDate,
  getMaxAttempts,
  getPuzzleForDate,
  getTomorrowUtcDateKey,
  getUtcDateKey,
  gradeAttempt,
  isValidDateKey,
  padIssueNumber,
  sanitizeCommunityDraft,
  sortCommunitySubmissions,
  toPublicPuzzlePayload,
  validateCommunityPuzzleDraft,
  validateIronForgeConstraints,
  validateSubmissionCardIds,
  verifyPuzzleIntegrity,
} from '../shared/index.js';
import type {
  ArchiveEditionSummary,
  ArchiveResponse,
  AttemptRecord,
  CommunityForgeCreateResponse,
  CommunityForgeDraftInput,
  CommunityForgeListResponse,
  CommunityPlayMeta,
  CommunityPuzzleSubmission,
  CommunityVoteRequestBody,
  CommunityVoteResponse,
  CreatorLeaderboardEntry,
  DailyCommunityStats,
  GameStateResponse,
  GuessRequestBody,
  HintRequestBody,
  LeaderboardEntry,
  MoveDistribution,
  PlayerDailyProgress,
  PlayerStreak,
  PuzzleDefinition,
  PuzzleSolutionReveal,
  ShareCommentRequestBody,
  ShareCommentResponse,
  SharedCommentItem,
} from '../shared/index.js';
import { withStoreLock } from './storage.js';
import type { KvStore, RequestActor, RuntimeBridge } from './storage.js';

export const MIN_COMMUNITY_PROMOTION_VOTES = 2;
export const MAX_COMMUNITY_PUZZLES_PER_DAY = 3;

function streakKey(userId: string): string {
  return `kf:user:${userId}:streak`;
}

function userDayKey(userId: string, dateKey: string): string {
  return `kf:user:${userId}:day:${dateKey}`;
}

function dailyEditionKey(dateKey: string): string {
  return `kf:day:${dateKey}:edition`;
}

function dayStatsKey(dateKey: string): string {
  return `kf:day:${dateKey}:stats`;
}

function dayPlayersKey(dateKey: string): string {
  return `kf:day:${dateKey}:players`;
}

function daySolvedPlayersKey(dateKey: string): string {
  return `kf:day:${dateKey}:solved_players`;
}

function dayLostPlayersKey(dateKey: string): string {
  return `kf:day:${dateKey}:lost_players`;
}

function dayLeaderboardKey(dateKey: string): string {
  return `kf:day:${dateKey}:lb`;
}

function dayLeaderboardMetaKey(dateKey: string): string {
  return `kf:day:${dateKey}:lbmeta`;
}

function daySharesKey(dateKey: string): string {
  return `kf:day:${dateKey}:shares`;
}

function cronDailyPostKey(dateKey: string): string {
  return `kf:cron:daily-post:${dateKey}`;
}

export function resolveDateKey(requested: unknown, todayUtc: string): string {
  if (requested === undefined || requested === null || requested === '') {
    return todayUtc;
  }
  if (typeof requested !== 'string') {
    throw new Error('Invalid UTC date parameter. Expected a YYYY-MM-DD string.');
  }
  const trimmed = requested.trim();
  if (!trimmed) {
    return todayUtc;
  }
  if (!isValidDateKey(trimmed)) {
    throw new Error(`Invalid UTC date "${trimmed}". Expected YYYY-MM-DD.`);
  }
  if (trimmed > todayUtc) {
    throw new Error(`Future puzzle "${trimmed}" has not unlocked yet. Come back at 00:00 UTC!`);
  }
  return trimmed;
}

interface StoredOfficialEdition {
  source: 'community' | 'curated';
  issueNumber: number;
  puzzle: PuzzleDefinition;
  promotedBy: string | null;
}

function submissionHasExternalLinks(sub: CommunityPuzzleSubmission): boolean {
  if (
    containsExternalLink(sub.title) ||
    containsExternalLink(sub.hintText) ||
    containsExternalLink(sub.openingPost?.title) ||
    containsExternalLink(sub.openingPost?.excerpt) ||
    containsExternalLink(sub.finalePost?.title) ||
    containsExternalLink(sub.finalePost?.excerpt)
  ) {
    return true;
  }
  const cards = [...(sub.links ?? []), ...(sub.trolls ?? [])];
  return cards.some((card) => containsExternalLink(card?.title) || containsExternalLink(card?.summary));
}

/**
 * Resolves the authoritative official daily puzzle for `dateKey`:
 * 1) Returns locked edition in `kf:day:<dateKey>:edition` if already finalized.
 * 2) Otherwise checks `communityPuzzlesKey(dateKey)` + `communityVotesKey(dateKey)` and promotes
 *    the #1 community-voted submission when it passes minimum vote & compliance gates.
 * 3) Falls back cleanly to the deterministic 60-puzzle curated bank (`getPuzzleForDate`).
 */
export async function resolveOfficialPuzzleForDate(
  store: KvStore,
  dateKey: string,
  options?: { lock?: boolean; todayUtc?: string },
): Promise<StoredOfficialEdition> {
  const lockedRaw = await store.get(dailyEditionKey(dateKey));
  if (lockedRaw) {
    try {
      const parsed = JSON.parse(lockedRaw) as StoredOfficialEdition;
      if (parsed?.puzzle && verifyPuzzleIntegrity(parsed.puzzle).length === 0) {
        return {
          source: parsed.source === 'community' ? 'community' : 'curated',
          issueNumber: parsed.issueNumber || getIssueNumberForDate(dateKey),
          puzzle: parsed.puzzle,
          promotedBy: parsed.promotedBy ?? null,
        };
      }
    } catch {
      // Fall through to re-resolve if cached blob was corrupted.
    }
  }

  const [storedHash, votesHash] = await Promise.all([
    store.hGetAll(communityPuzzlesKey(dateKey)),
    store.hGetAll(communityVotesKey(dateKey)),
  ]);

  const qualifyingCandidates: CommunityPuzzleSubmission[] = [];
  for (const [id, raw] of Object.entries(storedHash)) {
    try {
      const parsed = JSON.parse(raw) as CommunityPuzzleSubmission;
      if (!parsed || !parsed.id || !parsed.title || parsed.isCuratedSeed) {
        continue;
      }
      const liveVotes = Number.parseInt(votesHash[id] ?? String(parsed.votes ?? 0), 10);
      const votes = Number.isFinite(liveVotes) ? Math.max(0, liveVotes) : 0;
      if (votes < MIN_COMMUNITY_PROMOTION_VOTES) {
        continue;
      }
      if (submissionHasExternalLinks(parsed)) {
        continue;
      }
      const candidatePuzzle = communitySubmissionToPuzzleDefinition(parsed);
      if (verifyPuzzleIntegrity(candidatePuzzle).length > 0) {
        continue;
      }
      qualifyingCandidates.push({
        ...parsed,
        votes,
      });
    } catch {
      // Skip malformed entry gracefully.
    }
  }

  let resolved: StoredOfficialEdition;
  if (qualifyingCandidates.length > 0) {
    const winner = sortCommunitySubmissions(qualifyingCandidates)[0]!;
    const winnerPuzzle = communitySubmissionToPuzzleDefinition(winner);
    resolved = {
      source: 'community',
      issueNumber: getIssueNumberForDate(dateKey),
      puzzle: {
        ...winnerPuzzle,
        number: getIssueNumberForDate(dateKey),
      },
      promotedBy: winner.authorUsername,
    };
  } else {
    const curated = getPuzzleForDate(dateKey);
    resolved = {
      source: 'curated',
      issueNumber: curated.issueNumber,
      puzzle: curated.puzzle,
      promotedBy: null,
    };
  }

  if (options?.lock && (!options.todayUtc || dateKey <= options.todayUtc)) {
    const inserted = await store.setIfAbsent(dailyEditionKey(dateKey), JSON.stringify(resolved));
    if (!inserted) {
      const winnerRaw = await store.get(dailyEditionKey(dateKey));
      if (winnerRaw) {
        try {
          const parsed = JSON.parse(winnerRaw) as StoredOfficialEdition;
          if (parsed?.puzzle && verifyPuzzleIntegrity(parsed.puzzle).length === 0) {
            return {
              source: parsed.source === 'community' ? 'community' : 'curated',
              issueNumber: parsed.issueNumber || getIssueNumberForDate(dateKey),
              puzzle: parsed.puzzle,
              promotedBy: parsed.promotedBy ?? null,
            };
          }
        } catch {
          // Keep resolved fallback.
        }
      }
    }
  }

  return resolved;
}

function computeServerElapsedSeconds(startedAt: string, now: Date): number {
  const startedMs = Date.parse(startedAt);
  if (!Number.isFinite(startedMs)) {
    return 1;
  }
  const diff = Math.round((now.getTime() - startedMs) / 1000);
  return Math.max(1, Math.min(3600, diff));
}

async function readStoredStreak(
  store: KvStore,
  userId: string,
  todayUtc: string,
): Promise<{
  rawCurrentStreak: number;
  bestStreak: number;
  totalSolved: number;
  lastSolvedDate: string | null;
  playerStreak: PlayerStreak;
}> {
  const hash = await store.hGetAll(streakKey(userId));
  const rawCurrentStreak = Number.parseInt(hash.currentStreak ?? '0', 10) || 0;
  const bestStreak = Number.parseInt(hash.bestStreak ?? '0', 10) || 0;
  const totalSolved = Number.parseInt(hash.totalSolved ?? '0', 10) || 0;
  const lastSolvedDate = hash.lastSolvedDate && hash.lastSolvedDate.length > 0 ? hash.lastSolvedDate : null;

  const effectiveStreak = getEffectiveCurrentStreak(rawCurrentStreak, lastSolvedDate, todayUtc);
  const playerStreak = buildPlayerStreak({
    currentStreak: effectiveStreak,
    bestStreak,
    totalSolved,
    lastSolvedDate,
  });

  return { rawCurrentStreak, bestStreak, totalSolved, lastSolvedDate, playerStreak };
}

async function readOrInitDailyProgress(
  store: KvStore,
  userId: string,
  dateKey: string,
  puzzleId: string,
  now: Date = new Date(),
): Promise<PlayerDailyProgress> {
  const key = userDayKey(userId, dateKey);
  const raw = await store.get(key);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as PlayerDailyProgress;
      if (parsed && parsed.puzzleId === puzzleId && Array.isArray(parsed.attempts)) {
        return parsed;
      }
    } catch {
      // Re-initialize cleanly if stored blob is malformed.
    }
  }
  const initial: PlayerDailyProgress = {
    dateKey,
    puzzleId,
    status: 'playing',
    hardMode: false,
    attempts: [],
    hintsUsed: 0,
    startedAt: now.toISOString(),
    completedAt: null,
    elapsedSeconds: null,
    score: null,
    sharedToThread: false,
  };
  if (!raw) {
    const inserted = await store.setIfAbsent(key, JSON.stringify(initial));
    if (!inserted) {
      const raceRaw = await store.get(key);
      if (raceRaw) {
        try {
          const parsed = JSON.parse(raceRaw) as PlayerDailyProgress;
          if (parsed && parsed.puzzleId === puzzleId && Array.isArray(parsed.attempts)) {
            return parsed;
          }
        } catch {
          // Fall through and overwrite malformed blob.
        }
      }
    }
  } else {
    await store.set(key, JSON.stringify(initial));
  }
  return initial;
}

function buildSolutionReveal(puzzle: PuzzleDefinition): PuzzleSolutionReveal {
  const debriefByCardId: Record<string, { isRedHerring: boolean; debrief: string }> = {};
  for (const card of puzzle.cards) {
    debriefByCardId[card.id] = {
      isRedHerring: card.isRedHerring,
      debrief: card.debrief,
    };
  }
  return {
    solutionIds: puzzle.solutionIds,
    debriefByCardId,
  };
}

export async function readDailyStats(store: KvStore, dateKey: string): Promise<DailyCommunityStats> {
  const stats = await store.hGetAll(dayStatsKey(dateKey));
  const totalPlayers = Number.parseInt(stats.totalPlayers ?? '0', 10) || 0;
  const totalSolves = Number.parseInt(stats.totalSolves ?? '0', 10) || 0;
  const totalMovesSum = Number.parseInt(stats.totalMovesSum ?? '0', 10) || 0;
  const totalSecondsSum = Number.parseInt(stats.totalSecondsSum ?? '0', 10) || 0;
  const ironForgeSolves = Number.parseInt(stats.ironSolves ?? '0', 10) || 0;
  const moveDistribution = {
    moves1: Number.parseInt(stats.moves_1 ?? '0', 10) || 0,
    moves2: Number.parseInt(stats.moves_2 ?? '0', 10) || 0,
    moves3: Number.parseInt(stats.moves_3 ?? '0', 10) || 0,
    moves4: Number.parseInt(stats.moves_4 ?? '0', 10) || 0,
    moves5: Number.parseInt(stats.moves_5 ?? '0', 10) || 0,
    losses: Number.parseInt(stats.losses ?? '0', 10) || 0,
  };

  return {
    totalPlayers,
    totalSolves,
    solveRatePct: totalPlayers > 0 ? Math.round((totalSolves / totalPlayers) * 100) : 0,
    avgMoves: totalSolves > 0 ? Number((totalMovesSum / totalSolves).toFixed(1)) : null,
    avgSeconds: totalSolves > 0 ? Math.round(totalSecondsSum / totalSolves) : null,
    ironForgeSolves,
    moveDistribution,
  };
}

interface StoredLbMeta {
  username: string;
  moves: number;
  elapsedSeconds: number;
  hintsUsed: number;
  score: number;
  flairTitle: string;
  streak: number;
  hardMode?: boolean;
  completedAt: string;
}

export async function readDailyLeaderboard(
  store: KvStore,
  dateKey: string,
  limit = 15,
): Promise<LeaderboardEntry[]> {
  const rows = await store.zRange(dayLeaderboardKey(dateKey), 0, limit - 1);
  if (rows.length === 0) {
    return [];
  }
  const metaMap = await store.hGetAll(dayLeaderboardMetaKey(dateKey));
  const entries: LeaderboardEntry[] = [];

  rows.forEach((row, index) => {
    const rawMeta = metaMap[row.member];
    if (!rawMeta) {
      return;
    }
    try {
      const meta = JSON.parse(rawMeta) as StoredLbMeta;
      entries.push({
        rank: index + 1,
        username: meta.username,
        moves: meta.moves,
        elapsedSeconds: meta.elapsedSeconds,
        hintsUsed: meta.hintsUsed,
        score: meta.score,
        flairTitle: meta.flairTitle,
        streak: meta.streak,
        hardMode: Boolean(meta.hardMode),
        completedAt: meta.completedAt,
      });
    } catch {
      // Skip malformed entry gracefully.
    }
  });

  return entries;
}

export function filterIronForgeLeaderboard(
  entries: readonly LeaderboardEntry[],
  limit = 15,
): LeaderboardEntry[] {
  return entries
    .filter((entry) => Boolean(entry.hardMode))
    .slice(0, limit)
    .map((entry, idx) => ({ ...entry, rank: idx + 1 }));
}

export async function readRecentShares(store: KvStore, dateKey: string): Promise<SharedCommentItem[]> {
  const raw = await store.get(daySharesKey(dateKey));
  if (!raw) {
    return [];
  }
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as SharedCommentItem[]) : [];
  } catch {
    return [];
  }
}

export async function buildGameState(
  store: KvStore,
  bridge: RuntimeBridge,
  actor: RequestActor,
  requestedDateKey?: string,
  now: Date = new Date(),
): Promise<GameStateResponse> {
  const todayUtc = getUtcDateKey(now);
  const activeDateKey = resolveDateKey(requestedDateKey, todayUtc);
  const { puzzle, issueNumber, promotedBy } = await resolveOfficialPuzzleForDate(store, activeDateKey, {
    lock: true,
    todayUtc,
  });
  const publicPuzzle = toPublicPuzzlePayload(puzzle, activeDateKey, issueNumber, promotedBy);

  const [progress, streakInfo, stats, fullLeaderboard, recentShares, topForgers] = await Promise.all([
    readOrInitDailyProgress(store, actor.userId, activeDateKey, puzzle.id, now),
    readStoredStreak(store, actor.userId, todayUtc),
    readDailyStats(store, activeDateKey),
    readDailyLeaderboard(store, activeDateKey, 50),
    readRecentShares(store, activeDateKey),
    readTopForgers(store, actor, now),
  ]);

  const leaderboard = fullLeaderboard.slice(0, 15);
  const ironForgeLeaderboard = filterIronForgeLeaderboard(fullLeaderboard, 15);

  const isConcluded = progress.status !== 'playing';
  const revealedHints = puzzle.hints.slice(0, Math.min(progress.hintsUsed, puzzle.hints.length));
  const crowdConsensus = isConcluded
    ? computeCrowdConsensus({
        difficulty: puzzle.difficulty,
        liveDistribution: stats.moveDistribution,
        ironForgeSolves: stats.ironForgeSolves,
        playerStatus: progress.status,
        playerMoves: progress.attempts.length,
        playerElapsedSeconds: progress.elapsedSeconds,
        playerHardMode: Boolean(progress.hardMode),
      })
    : null;

  const shareMarkdown = isConcluded
    ? generateSpoilerFreeShareMarkdown({
        puzzle: publicPuzzle,
        status: progress.status,
        attempts: progress.attempts,
        elapsedSeconds: progress.elapsedSeconds,
        hintsUsed: progress.hintsUsed,
        streak: streakInfo.playerStreak,
        hardMode: Boolean(progress.hardMode),
        crowdConsensus,
      })
    : null;

  return {
    todayUtc,
    activeDateKey,
    isToday: activeDateKey === todayUtc,
    runtimeMode: bridge.runtimeMode,
    username: actor.username,
    subredditName: actor.subredditName,
    puzzle: publicPuzzle,
    progress,
    revealedHints,
    streak: streakInfo.playerStreak,
    stats,
    crowdConsensus,
    leaderboard,
    ironForgeLeaderboard,
    topForgers,
    communityMeta: null,
    recentShares,
    solutionReveal: isConcluded ? buildSolutionReveal(puzzle) : null,
    shareMarkdown,
  };
}

export async function handleGuessSubmission(
  store: KvStore,
  bridge: RuntimeBridge,
  actor: RequestActor,
  body: GuessRequestBody,
  now: Date = new Date(),
): Promise<GameStateResponse> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error('Invalid guess payload.');
  }
  const todayUtc = getUtcDateKey(now);
  const activeDateKey = resolveDateKey(body.dateKey, todayUtc);
  const { puzzle } = await resolveOfficialPuzzleForDate(store, activeDateKey, {
    lock: true,
    todayUtc,
  });

  const validationError = validateSubmissionCardIds(puzzle, body.cardIds);
  if (validationError) {
    throw new Error(validationError);
  }

  return withStoreLock(store, `daily-guess:${actor.userId}:${activeDateKey}`, async () => {
    const progress = await readOrInitDailyProgress(store, actor.userId, activeDateKey, puzzle.id, now);
    if (progress.status !== 'playing') {
      return buildGameState(store, bridge, actor, activeDateKey, now);
    }

    // Lock Iron Forge (Hard Mode) choice on Attempt 1 so players cannot toggle mid-game.
    if (progress.attempts.length === 0) {
      progress.hardMode = Boolean(body.hardMode);
    }

    if (progress.hardMode && progress.attempts.length > 0) {
      const ironError = validateIronForgeConstraints(progress.attempts, body.cardIds);
      if (ironError) {
        throw new Error(ironError);
      }
    }

    // Register player participation atomically once per UTC day.
    const isNewPlayer = await store.hSetNX(dayPlayersKey(activeDateKey), actor.userId, '1');
    if (isNewPlayer) {
      await store.hIncrBy(dayStatsKey(activeDateKey), 'totalPlayers', 1);
    }

    const graded = gradeAttempt(puzzle, body.cardIds);
    const attemptRecord: AttemptRecord = {
      attemptNumber: progress.attempts.length + 1,
      slots: graded.slots,
      exactCount: graded.exactCount,
      misplacedCount: graded.misplacedCount,
      wrongCount: graded.wrongCount,
      submittedAt: now.toISOString(),
    };

    progress.attempts.push(attemptRecord);

    // Strictly server-authoritative elapsed timing from persisted startedAt (never trust client elapsedSeconds).
    const elapsedSeconds = computeServerElapsedSeconds(progress.startedAt, now);
    const maxAttempts = getMaxAttempts(progress.hardMode);

    if (graded.isSolved) {
      progress.status = 'won';
      progress.completedAt = now.toISOString();
      progress.elapsedSeconds = elapsedSeconds;

      const prevStreak = await readStoredStreak(store, actor.userId, todayUtc);
      const updatedStreak = applyStreakWin(
        {
          currentStreak: prevStreak.rawCurrentStreak,
          bestStreak: prevStreak.bestStreak,
          totalSolved: prevStreak.totalSolved,
          lastSolvedDate: prevStreak.lastSolvedDate,
        },
        activeDateKey,
        todayUtc,
      );

      const effectiveStreakNum = getEffectiveCurrentStreak(
        updatedStreak.currentStreak,
        updatedStreak.lastSolvedDate,
        todayUtc,
      );

      const combo = computeSpeedCombo({
        moves: progress.attempts.length,
        elapsedSeconds,
        hintsUsed: progress.hintsUsed,
        currentStreak: effectiveStreakNum,
        hardMode: Boolean(progress.hardMode),
      });
      progress.score = combo.finalKarma;
      progress.comboMultiplier = combo.multiplier;
      progress.comboLabel = combo.tierLabel;

      const isNewSolve = await store.hSetNX(daySolvedPlayersKey(activeDateKey), actor.userId, '1');
      if (isNewSolve) {
        await store.hSet(streakKey(actor.userId), {
          currentStreak: String(updatedStreak.currentStreak),
          bestStreak: String(updatedStreak.bestStreak),
          totalSolved: String(updatedStreak.totalSolved),
          lastSolvedDate: updatedStreak.lastSolvedDate ?? '',
        });

        const effectiveAfterWin = buildPlayerStreak({
          currentStreak: effectiveStreakNum,
          bestStreak: updatedStreak.bestStreak,
          totalSolved: updatedStreak.totalSolved,
          lastSolvedDate: updatedStreak.lastSolvedDate,
        });

        const moveBucket = Math.max(1, Math.min(MAX_ATTEMPTS, progress.attempts.length));
        await store.hIncrBy(dayStatsKey(activeDateKey), 'totalSolves', 1);
        await store.hIncrBy(dayStatsKey(activeDateKey), 'totalMovesSum', progress.attempts.length);
        await store.hIncrBy(dayStatsKey(activeDateKey), 'totalSecondsSum', elapsedSeconds);
        await store.hIncrBy(dayStatsKey(activeDateKey), `moves_${moveBucket}`, 1);
        if (progress.hardMode) {
          await store.hIncrBy(dayStatsKey(activeDateKey), 'ironSolves', 1);
        }

        const sortKey = computeLeaderboardSortKey({
          moves: progress.attempts.length,
          elapsedSeconds,
          hintsUsed: progress.hintsUsed,
          hardMode: Boolean(progress.hardMode),
        });
        await store.zAdd(dayLeaderboardKey(activeDateKey), actor.userId, sortKey);

        const lbMeta: StoredLbMeta = {
          username: actor.username,
          moves: progress.attempts.length,
          elapsedSeconds,
          hintsUsed: progress.hintsUsed,
          score: progress.score,
          flairTitle: effectiveAfterWin.flair.title,
          streak: effectiveAfterWin.currentStreak,
          hardMode: Boolean(progress.hardMode),
          completedAt: progress.completedAt,
        };
        await store.hSet(dayLeaderboardMetaKey(activeDateKey), {
          [actor.userId]: JSON.stringify(lbMeta),
        });
      }
    } else if (progress.attempts.length >= maxAttempts) {
      progress.status = 'lost';
      progress.completedAt = now.toISOString();
      progress.elapsedSeconds = elapsedSeconds;
      progress.score = 0;
      const isNewLoss = await store.hSetNX(dayLostPlayersKey(activeDateKey), actor.userId, '1');
      if (isNewLoss) {
        await store.hIncrBy(dayStatsKey(activeDateKey), 'losses', 1);
      }
    }

    await store.set(userDayKey(actor.userId, activeDateKey), JSON.stringify(progress));
    return buildGameState(store, bridge, actor, activeDateKey, now);
  });
}

export async function handleHintUnlock(
  store: KvStore,
  bridge: RuntimeBridge,
  actor: RequestActor,
  body: HintRequestBody,
  now: Date = new Date(),
): Promise<GameStateResponse> {
  if (body !== undefined && (typeof body !== 'object' || body === null || Array.isArray(body))) {
    throw new Error('Invalid hint payload.');
  }
  const todayUtc = getUtcDateKey(now);
  const activeDateKey = resolveDateKey(body?.dateKey, todayUtc);
  const { puzzle } = await resolveOfficialPuzzleForDate(store, activeDateKey, {
    lock: true,
    todayUtc,
  });

  return withStoreLock(store, `daily-hint:${actor.userId}:${activeDateKey}`, async () => {
    const progress = await readOrInitDailyProgress(store, actor.userId, activeDateKey, puzzle.id, now);
    if (progress.status === 'playing') {
      const effectiveHardMode =
        progress.attempts.length > 0 ? Boolean(progress.hardMode) : Boolean(body?.hardMode);
      if (effectiveHardMode && progress.attempts.length >= getMaxAttempts(true) - 1) {
        throw new Error('Iron Forge rule: Top Comment Clues are disabled on your final attempt.');
      }
      if (progress.hintsUsed < puzzle.hints.length) {
        progress.hintsUsed += 1;
        await store.set(userDayKey(actor.userId, activeDateKey), JSON.stringify(progress));
      }
    }

    return buildGameState(store, bridge, actor, activeDateKey, now);
  });
}

export async function handleShareComment(
  store: KvStore,
  bridge: RuntimeBridge,
  actor: RequestActor,
  body: ShareCommentRequestBody,
  now: Date = new Date(),
): Promise<ShareCommentResponse> {
  if (body !== undefined && (typeof body !== 'object' || body === null || Array.isArray(body))) {
    throw new Error('Invalid share payload.');
  }
  const todayUtc = getUtcDateKey(now);
  const activeDateKey = resolveDateKey(body?.dateKey, todayUtc);

  return withStoreLock(store, `daily-share:${actor.userId}:${activeDateKey}`, async () => {
    const state = await buildGameState(store, bridge, actor, activeDateKey, now);
    if (!state.shareMarkdown || state.progress.status === 'playing') {
      throw new Error('Finish forging today’s thread before posting your spoiler-free grid.');
    }

    const existingShares = await readRecentShares(store, state.activeDateKey);
    const alreadyPosted = existingShares.find((item) => item.username === actor.username);
    if (state.progress.sharedToThread && alreadyPosted) {
      return {
        ok: true,
        markdown: state.shareMarkdown,
        postedTo: alreadyPosted.source === 'reddit' ? 'reddit' : 'local',
        commentId: alreadyPosted.id,
        message: 'Already posted your spoiler-free grid to this thread — copied to clipboard!',
        recentShares: existingShares,
      };
    }

    const delivery = await bridge.submitSpoilerFreeComment({
      postId: actor.postId,
      text: state.shareMarkdown,
      username: actor.username,
      isAuthenticated: actor.isAuthenticated,
    });

    const newItem: SharedCommentItem = {
      id: delivery.commentId ?? `share-${Date.now()}`,
      username: actor.username,
      flairTitle: state.streak.flair.title,
      markdown: state.shareMarkdown,
      postedAt: now.toISOString(),
      source: delivery.postedTo === 'reddit' ? 'reddit' : 'local',
    };

    const deduped = [
      newItem,
      ...existingShares.filter((item) => item.username !== actor.username),
    ].slice(0, 20);
    await store.set(daySharesKey(state.activeDateKey), JSON.stringify(deduped));

    state.progress.sharedToThread = true;
    await store.set(
      userDayKey(actor.userId, state.activeDateKey),
      JSON.stringify(state.progress),
    );

    return {
      ok: true,
      markdown: state.shareMarkdown,
      postedTo: delivery.postedTo,
      commentId: delivery.commentId,
      message: delivery.message,
      recentShares: deduped,
    };
  });
}

export async function buildArchiveList(
  store: KvStore,
  actor: RequestActor,
  now: Date = new Date(),
): Promise<ArchiveResponse> {
  const todayUtc = getUtcDateKey(now);
  const dateKeys = getArchiveDateKeys(todayUtc);

  const editions: ArchiveEditionSummary[] = await Promise.all(
    dateKeys.map(async (dateKey) => {
      const [{ puzzle, issueNumber, promotedBy }, rawProgress, stats] = await Promise.all([
        resolveOfficialPuzzleForDate(store, dateKey, { lock: false, todayUtc }),
        store.get(userDayKey(actor.userId, dateKey)),
        readDailyStats(store, dateKey),
      ]);

      let status: ArchiveEditionSummary['status'] = 'unplayed';
      let movesUsed = 0;
      let hardMode = false;

      if (rawProgress) {
        try {
          const parsed = JSON.parse(rawProgress) as PlayerDailyProgress;
          if (parsed.puzzleId === puzzle.id) {
            movesUsed = parsed.attempts.length;
            hardMode = Boolean(parsed.hardMode);
            status = parsed.attempts.length === 0 && parsed.status === 'playing' ? 'unplayed' : parsed.status;
          }
        } catch {
          status = 'unplayed';
        }
      }

      return {
        issueNumber,
        dateKey,
        puzzleId: puzzle.id,
        category: puzzle.category,
        subreddit: puzzle.subreddit,
        title: puzzle.title,
        difficulty: puzzle.difficulty,
        status,
        hardMode,
        movesUsed,
        communitySolves: stats.totalSolves,
        ...(promotedBy ? { promotedBy } : {}),
      };
    }),
  );

  return {
    todayUtc,
    editions,
  };
}

export async function triggerDailyPost(
  store: KvStore,
  bridge: RuntimeBridge,
  actor: RequestActor,
  options?: { allowDuplicate?: boolean },
  now: Date = new Date(),
): Promise<{
  ok: boolean;
  skipped?: boolean;
  dateKey: string;
  puzzleId: string;
  promotedBy: string | null;
  title: string;
  postId?: string;
  navigateTo?: string;
  showToast?: string;
  message?: string;
}> {
  const todayUtc = getUtcDateKey(now);
  const { puzzle, issueNumber, promotedBy } = await resolveOfficialPuzzleForDate(store, todayUtc, {
    lock: true,
    todayUtc,
  });
  const title = promotedBy
    ? `KarmaForge #${padIssueNumber(issueNumber)} · ${puzzle.title} [Community Winner by ${promotedBy}] (${todayUtc})`
    : `KarmaForge #${padIssueNumber(issueNumber)} · ${puzzle.title} (${todayUtc})`;

  const allowDuplicate = Boolean(options?.allowDuplicate);
  const lockKey = cronDailyPostKey(todayUtc);

  if (!allowDuplicate) {
    const acquired = await store.setIfAbsent(lockKey, 'pending', 172800);
    if (!acquired) {
      const existingRaw = await store.get(lockKey);
      let existing: { postId?: string; url?: string; title?: string } | null = null;
      if (existingRaw && existingRaw !== 'pending') {
        try {
          existing = JSON.parse(existingRaw) as { postId?: string; url?: string; title?: string };
        } catch {
          existing = null;
        }
      }
      return {
        ok: true,
        skipped: true,
        dateKey: todayUtc,
        puzzleId: puzzle.id,
        promotedBy,
        title: existing?.title ?? title,
        postId: existing?.postId,
        navigateTo: existing?.url,
        message: `Daily post for ${todayUtc} was already published.`,
      };
    }
  }

  if (bridge.createDailyPost) {
    try {
      const created = await bridge.createDailyPost({
        subredditName: actor.subredditName,
        title,
        dateKey: todayUtc,
        puzzleId: puzzle.id,
      });
      await store.set(
        lockKey,
        JSON.stringify({
          postId: created.postId,
          url: created.url,
          title,
          dateKey: todayUtc,
          puzzleId: puzzle.id,
        }),
      );
      return {
        ok: true,
        dateKey: todayUtc,
        puzzleId: puzzle.id,
        promotedBy,
        title,
        postId: created.postId,
        navigateTo: created.url,
        showToast: `Published ${title}`,
      };
    } catch (err) {
      if (!allowDuplicate) {
        await store.del(lockKey).catch(() => undefined);
      }
      throw err;
    }
  }

  await store.set(
    lockKey,
    JSON.stringify({
      postId: null,
      url: null,
      title,
      dateKey: todayUtc,
      puzzleId: puzzle.id,
    }),
  );
  return {
    ok: true,
    dateKey: todayUtc,
    puzzleId: puzzle.id,
    promotedBy,
    title,
    message: 'Daily post handler ready (connect Devvit runtime to publish directly to Reddit).',
  };
}

// ============================================================================
// Community Forge (UGC Tomorrow's Daily Puzzle Workshop + Upvote Leaderboard)
// ============================================================================

function communityPuzzlesKey(targetDateUtc: string): string {
  return `kf:community:${targetDateUtc}:puzzles`;
}

function communityAllPuzzlesKey(): string {
  return 'kf:community:all';
}

function communityVotesKey(targetDateUtc: string): string {
  return `kf:community:${targetDateUtc}:votes`;
}

function communityVoterKey(targetDateUtc: string, userId: string): string {
  return `kf:community:${targetDateUtc}:voter:${userId}`;
}

function communityAuthorDayKey(todayUtc: string, userId: string): string {
  return `kf:community:${todayUtc}:author:${userId}`;
}

function communityPuzzleStatsKey(puzzleId: string): string {
  return `kf:community:stats:${puzzleId}`;
}

function communityPuzzlePlayersKey(puzzleId: string): string {
  return `kf:community:players:${puzzleId}`;
}

function communityPuzzleSolvedKey(puzzleId: string): string {
  return `kf:community:solved:${puzzleId}`;
}

function communityPuzzleLostKey(puzzleId: string): string {
  return `kf:community:lost:${puzzleId}`;
}

function userCommunityProgressKey(userId: string, puzzleId: string): string {
  return `kf:user:${userId}:community:${puzzleId}`;
}

function creatorKarmaKey(): string {
  return 'kf:creators:karma';
}

function stripPrivateSubmissionFields(item: CommunityPuzzleSubmission): CommunityPuzzleSubmission {
  const { authorUserId: _omit, ...publicItem } = item;
  return publicItem;
}

function isCommunitySelfAuthor(submission: CommunityPuzzleSubmission, actor: RequestActor): boolean {
  if (submission.authorUserId && submission.authorUserId === actor.userId) {
    return true;
  }
  return submission.authorUsername.toLowerCase() === actor.username.toLowerCase();
}

async function readCommunityPuzzleMetrics(
  store: KvStore,
  puzzleId: string,
): Promise<{
  plays: number;
  clears: number;
  clearRatePct: number;
  ironForgeSolves: number;
  moveDistribution: MoveDistribution;
}> {
  const raw = await store.hGetAll(communityPuzzleStatsKey(puzzleId));
  const plays = Number.parseInt(raw.plays ?? '0', 10) || 0;
  const clears = Number.parseInt(raw.clears ?? '0', 10) || 0;
  const ironForgeSolves = Number.parseInt(raw.ironSolves ?? '0', 10) || 0;
  const moveDistribution: MoveDistribution = {
    moves1: Number.parseInt(raw.moves_1 ?? '0', 10) || 0,
    moves2: Number.parseInt(raw.moves_2 ?? '0', 10) || 0,
    moves3: Number.parseInt(raw.moves_3 ?? '0', 10) || 0,
    moves4: Number.parseInt(raw.moves_4 ?? '0', 10) || 0,
    moves5: Number.parseInt(raw.moves_5 ?? '0', 10) || 0,
    losses: Number.parseInt(raw.losses ?? '0', 10) || 0,
  };
  return {
    plays,
    clears,
    clearRatePct: plays > 0 ? Math.round((clears / plays) * 100) : 0,
    ironForgeSolves,
    moveDistribution,
  };
}

export async function listCommunityPuzzles(
  store: KvStore,
  actor: RequestActor,
  now: Date = new Date(),
): Promise<CommunityForgeListResponse> {
  const todayUtc = getUtcDateKey(now);
  const tomorrowUtc = getTomorrowUtcDateKey(todayUtc);

  const [storedHash, votesHash, userVotesHash] = await Promise.all([
    store.hGetAll(communityPuzzlesKey(tomorrowUtc)),
    store.hGetAll(communityVotesKey(tomorrowUtc)),
    store.hGetAll(communityVoterKey(tomorrowUtc, actor.userId)),
  ]);

  const seeds = buildSeedCommunityNominees(tomorrowUtc);
  const byId = new Map<string, CommunityPuzzleSubmission>();

  for (const seed of seeds) {
    const delta = Number.parseInt(votesHash[seed.id] ?? '0', 10) || 0;
    byId.set(seed.id, {
      ...seed,
      votes: Math.max(0, seed.votes + delta),
      hasVoted: userVotesHash[seed.id] === '1',
    });
  }

  for (const [id, raw] of Object.entries(storedHash)) {
    try {
      const parsed = JSON.parse(raw) as CommunityPuzzleSubmission;
      if (!parsed || !parsed.id || !parsed.title) continue;
      const storedVotes = Number.parseInt(votesHash[id] ?? String(parsed.votes ?? 1), 10);
      byId.set(id, {
        ...parsed,
        votes: Number.isFinite(storedVotes) ? Math.max(0, storedVotes) : 1,
        hasVoted: userVotesHash[id] === '1',
      });
    } catch {
      // Ignore malformed stored item gracefully.
    }
  }

  const hydrated = await Promise.all(
    Array.from(byId.values()).map(async (item) => {
      const [metrics, players] = await Promise.all([
        readCommunityPuzzleMetrics(store, item.id),
        store.hGetAll(communityPuzzlePlayersKey(item.id)),
      ]);
      return {
        ...item,
        plays: metrics.plays,
        clears: metrics.clears,
        clearRatePct: metrics.clearRatePct,
        creatorKarma:
          item.votes * CREATOR_VOTE_KARMA_WEIGHT + metrics.clears * CREATOR_CLEAR_KARMA_BONUS,
        hasSolved: players[actor.userId] === 'won',
      };
    }),
  );

  const sorted = sortCommunitySubmissions(hydrated).map(stripPrivateSubmissionFields);
  const totalVotes = sorted.reduce((acc, item) => acc + item.votes, 0);

  return {
    tomorrowUtc,
    items: sorted,
    totalSubmissions: sorted.length,
    totalVotes,
    leadingId: sorted[0]?.id ?? null,
  };
}

export async function readTopForgers(
  store: KvStore,
  actor: RequestActor,
  now: Date = new Date(),
  limit = 15,
): Promise<CreatorLeaderboardEntry[]> {
  const [queue, allStoredHash, storedKarmaHash] = await Promise.all([
    listCommunityPuzzles(store, actor, now),
    store.hGetAll(communityAllPuzzlesKey()),
    store.hGetAll(creatorKarmaKey()),
  ]);

  const seenPuzzleIds = new Set<string>(queue.items.map((item) => item.id));
  const combinedItems: CommunityPuzzleSubmission[] = [...queue.items];

  // Include historical user-authored puzzles persisted across UTC midnight rollovers,
  // hydrating live vote totals from each submission's targetDateUtc ballot hash.
  const historicalParsed: CommunityPuzzleSubmission[] = [];
  const targetDatesNeeded = new Set<string>();
  for (const [id, raw] of Object.entries(allStoredHash)) {
    if (seenPuzzleIds.has(id)) continue;
    try {
      const parsed = JSON.parse(raw) as CommunityPuzzleSubmission;
      if (!parsed || !parsed.id || !parsed.authorUsername) continue;
      historicalParsed.push(parsed);
      if (parsed.targetDateUtc) {
        targetDatesNeeded.add(parsed.targetDateUtc);
      }
    } catch {
      // Ignore malformed historical blob.
    }
  }

  if (historicalParsed.length > 0) {
    const votesByDate = new Map<string, Record<string, string>>();
    await Promise.all(
      Array.from(targetDatesNeeded).map(async (dateUtc) => {
        votesByDate.set(dateUtc, await store.hGetAll(communityVotesKey(dateUtc)));
      }),
    );

    const historicalHydrated = await Promise.all(
      historicalParsed.map(async (parsed) => {
        const metrics = await readCommunityPuzzleMetrics(store, parsed.id);
        const dateVotesHash = parsed.targetDateUtc ? votesByDate.get(parsed.targetDateUtc) : undefined;
        const rawVoteStr = dateVotesHash?.[parsed.id];
        const liveVotes =
          rawVoteStr !== undefined
            ? Number.parseInt(rawVoteStr, 10)
            : Number(parsed.votes ?? 1);
        return {
          ...parsed,
          votes: Number.isFinite(liveVotes) ? Math.max(0, liveVotes) : 1,
          plays: metrics.plays,
          clears: metrics.clears,
          clearRatePct: metrics.clearRatePct,
        };
      }),
    );
    for (const item of historicalHydrated) {
      combinedItems.push(item);
    }
  }

  const byAuthor = new Map<
    string,
    {
      puzzlesCount: number;
      totalVotes: number;
      totalPlays: number;
      totalClears: number;
    }
  >();

  for (const item of combinedItems) {
    const prev = byAuthor.get(item.authorUsername) ?? {
      puzzlesCount: 0,
      totalVotes: 0,
      totalPlays: 0,
      totalClears: 0,
    };
    prev.puzzlesCount += 1;
    prev.totalVotes += Math.max(0, item.votes);
    prev.totalPlays += Math.max(0, item.plays ?? 0);
    prev.totalClears += Math.max(0, item.clears ?? 0);
    byAuthor.set(item.authorUsername, prev);
  }

  for (const [username, rawKarma] of Object.entries(storedKarmaHash)) {
    const karmaNum = Number.parseInt(rawKarma ?? '0', 10) || 0;
    if (karmaNum > 0 && !byAuthor.has(username)) {
      byAuthor.set(username, {
        puzzlesCount: 1,
        totalVotes: 0,
        totalPlays: 0,
        totalClears: Math.floor(karmaNum / CREATOR_CLEAR_KARMA_BONUS),
      });
    }
  }

  const rows: Omit<CreatorLeaderboardEntry, 'rank'>[] = Array.from(byAuthor.entries()).map(
    ([username, agg]) => {
      const persistedClearKarma = Math.max(0, Number.parseInt(storedKarmaHash[username] ?? '0', 10) || 0);
      const clearKarma = Math.max(
        persistedClearKarma,
        agg.totalClears * CREATOR_CLEAR_KARMA_BONUS,
      );
      const creatorKarma = agg.totalVotes * CREATOR_VOTE_KARMA_WEIGHT + clearKarma;
      return {
        username,
        puzzlesCount: agg.puzzlesCount,
        totalVotes: agg.totalVotes,
        totalPlays: agg.totalPlays,
        totalClears: agg.totalClears,
        clearRatePct: agg.totalPlays > 0 ? Math.round((agg.totalClears / agg.totalPlays) * 100) : 0,
        creatorKarma,
      };
    },
  );

  rows.sort((a, b) => {
    if (b.creatorKarma !== a.creatorKarma) return b.creatorKarma - a.creatorKarma;
    if (b.totalClears !== a.totalClears) return b.totalClears - a.totalClears;
    if (b.totalVotes !== a.totalVotes) return b.totalVotes - a.totalVotes;
    return a.username.localeCompare(b.username);
  });

  return rows.slice(0, limit).map((row, idx) => ({
    rank: idx + 1,
    ...row,
  }));
}

export async function createCommunityPuzzle(
  store: KvStore,
  actor: RequestActor,
  draft: CommunityForgeDraftInput,
  now: Date = new Date(),
): Promise<CommunityForgeCreateResponse> {
  const validation = validateCommunityPuzzleDraft(draft);
  if (!validation.ok) {
    throw new Error(validation.errors[0] ?? 'Please complete all required Community Forge fields.');
  }

  const clean = sanitizeCommunityDraft(draft);
  const todayUtc = getUtcDateKey(now);
  const tomorrowUtc = getTomorrowUtcDateKey(todayUtc);

  return withStoreLock(store, `community-create:${todayUtc}:${actor.userId}`, async () => {
    const authorCountKey = communityAuthorDayKey(todayUtc, actor.userId);
    const createdToday = Number.parseInt((await store.get(authorCountKey)) ?? '0', 10) || 0;
    if (createdToday >= MAX_COMMUNITY_PUZZLES_PER_DAY) {
      throw new Error(
        `Daily limit reached: each Redditor can submit up to ${MAX_COMMUNITY_PUZZLES_PER_DAY} Community Forge puzzles per UTC day.`,
      );
    }

    const uniqueSuffix = `${now.getTime().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const id = `cf-${uniqueSuffix}`;

    const submission: CommunityPuzzleSubmission = {
      id,
      title: clean.title,
      category: clean.category,
      subreddit: clean.subreddit,
      difficulty: clean.difficulty,
      authorUsername: actor.username,
      authorUserId: actor.userId,
      createdAt: now.toISOString(),
      targetDateUtc: tomorrowUtc,
      openingPost: {
        subreddit: clean.subreddit,
        author: actor.username,
        flair: 'Community OP',
        upvotes: '1',
        title: clean.openingTitle,
        excerpt: clean.openingExcerpt,
      },
      finalePost: {
        subreddit: clean.subreddit,
        author: actor.username,
        flair: 'Community Finale',
        upvotes: '1',
        title: clean.finaleTitle,
        excerpt: clean.finaleExcerpt,
      },
      links: clean.links,
      trolls: clean.trolls,
      hintText: clean.hintText,
      votes: 1,
      hasVoted: true,
      plays: 0,
      clears: 0,
      clearRatePct: 0,
      creatorKarma: CREATOR_VOTE_KARMA_WEIGHT,
      hasSolved: false,
      isCuratedSeed: false,
    };

    const serialized = JSON.stringify(submission);
    await Promise.all([
      store.hSet(communityPuzzlesKey(tomorrowUtc), { [id]: serialized }),
      store.hSet(communityAllPuzzlesKey(), { [id]: serialized }),
      store.hSet(communityVotesKey(tomorrowUtc), { [id]: '1' }),
      store.hSet(communityVoterKey(tomorrowUtc, actor.userId), { [id]: '1' }),
      store.set(authorCountKey, String(createdToday + 1)),
    ]);

    const queue = await listCommunityPuzzles(store, actor, now);
    return {
      ok: true,
      submission: stripPrivateSubmissionFields(submission),
      queue,
    };
  });
}

export async function toggleCommunityVote(
  store: KvStore,
  actor: RequestActor,
  body: CommunityVoteRequestBody,
  now: Date = new Date(),
): Promise<CommunityVoteResponse> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error('Invalid vote payload.');
  }
  const puzzleId = typeof body.puzzleId === 'string' ? body.puzzleId.trim() : '';
  if (!puzzleId) {
    throw new Error('Missing puzzleId to cast upvote.');
  }

  const todayUtc = getUtcDateKey(now);
  const tomorrowUtc = getTomorrowUtcDateKey(todayUtc);

  return withStoreLock(store, `community-vote:${tomorrowUtc}:${actor.userId}:${puzzleId}`, async () => {
    const currentQueue = await listCommunityPuzzles(store, actor, now);
    const target = currentQueue.items.find((item) => item.id === puzzleId);
    if (!target) {
      throw new Error(`Community puzzle "${puzzleId}" was not found in tomorrow's queue.`);
    }

    const voterKey = communityVoterKey(tomorrowUtc, actor.userId);
    const votesKey = communityVotesKey(tomorrowUtc);
    const userVotes = await store.hGetAll(voterKey);
    const alreadyVoted = userVotes[puzzleId] === '1';

    const delta = alreadyVoted ? -1 : 1;
    await Promise.all([
      store.hIncrBy(votesKey, puzzleId, delta),
      store.hSet(voterKey, { [puzzleId]: alreadyVoted ? '0' : '1' }),
    ]);

    const refreshed = await listCommunityPuzzles(store, actor, now);
    const updatedTarget = refreshed.items.find((item) => item.id === puzzleId);

    return {
      ok: true,
      puzzleId,
      votes: updatedTarget?.votes ?? Math.max(0, target.votes + delta),
      hasVoted: !alreadyVoted,
      queue: refreshed,
    };
  });
}

async function findCommunitySubmissionById(
  store: KvStore,
  actor: RequestActor,
  puzzleId: string,
  now: Date,
): Promise<CommunityPuzzleSubmission> {
  if (typeof puzzleId !== 'string') {
    throw new Error('Missing Community Forge puzzle ID.');
  }
  const cleanId = puzzleId.trim();
  if (!cleanId) {
    throw new Error('Missing Community Forge puzzle ID.');
  }

  const todayUtc = getUtcDateKey(now);
  const tomorrowUtc = getTomorrowUtcDateKey(todayUtc);
  const [storedTomorrowHash, votesTomorrowHash, userVotesHash] = await Promise.all([
    store.hGetAll(communityPuzzlesKey(tomorrowUtc)),
    store.hGetAll(communityVotesKey(tomorrowUtc)),
    store.hGetAll(communityVoterKey(tomorrowUtc, actor.userId)),
  ]);

  const rawTomorrow = storedTomorrowHash[cleanId];
  if (rawTomorrow) {
    try {
      const parsed = JSON.parse(rawTomorrow) as CommunityPuzzleSubmission;
      if (parsed && parsed.id === cleanId) {
        const metrics = await readCommunityPuzzleMetrics(store, cleanId);
        const storedVotes = Number.parseInt(votesTomorrowHash[cleanId] ?? String(parsed.votes ?? 1), 10);
        return {
          ...parsed,
          votes: Number.isFinite(storedVotes) ? Math.max(0, storedVotes) : 1,
          hasVoted: userVotesHash[cleanId] === '1',
          plays: metrics.plays,
          clears: metrics.clears,
          clearRatePct: metrics.clearRatePct,
        };
      }
    } catch {
      // Fall through to seeds / allHash.
    }
  }

  const seed = buildSeedCommunityNominees(tomorrowUtc).find((item) => item.id === cleanId);
  if (seed) {
    const metrics = await readCommunityPuzzleMetrics(store, cleanId);
    const delta = Number.parseInt(votesTomorrowHash[cleanId] ?? '0', 10) || 0;
    return {
      ...seed,
      votes: Math.max(0, seed.votes + delta),
      hasVoted: userVotesHash[cleanId] === '1',
      plays: metrics.plays,
      clears: metrics.clears,
      clearRatePct: metrics.clearRatePct,
    };
  }

  const allHash = await store.hGetAll(communityAllPuzzlesKey());
  const raw = allHash[cleanId];
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as CommunityPuzzleSubmission;
      if (parsed && parsed.id === cleanId) {
        const metrics = await readCommunityPuzzleMetrics(store, cleanId);
        return {
          ...parsed,
          plays: metrics.plays,
          clears: metrics.clears,
          clearRatePct: metrics.clearRatePct,
        };
      }
    } catch {
      // Fall through to not-found error.
    }
  }

  throw new Error(`Community Forge puzzle "${cleanId}" was not found.`);
}

async function readOrInitCommunityProgress(
  store: KvStore,
  userId: string,
  puzzleId: string,
  todayUtc: string,
  now: Date = new Date(),
): Promise<PlayerDailyProgress> {
  const key = userCommunityProgressKey(userId, puzzleId);
  const raw = await store.get(key);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as PlayerDailyProgress;
      if (parsed && parsed.puzzleId === puzzleId && Array.isArray(parsed.attempts)) {
        return parsed;
      }
    } catch {
      // Re-initialize cleanly if stored blob is malformed.
    }
  }
  const initial: PlayerDailyProgress = {
    dateKey: todayUtc,
    puzzleId,
    status: 'playing',
    hardMode: false,
    attempts: [],
    hintsUsed: 0,
    startedAt: now.toISOString(),
    completedAt: null,
    elapsedSeconds: null,
    score: null,
    sharedToThread: false,
  };
  if (!raw) {
    const inserted = await store.setIfAbsent(key, JSON.stringify(initial));
    if (!inserted) {
      const raceRaw = await store.get(key);
      if (raceRaw) {
        try {
          const parsed = JSON.parse(raceRaw) as PlayerDailyProgress;
          if (parsed && parsed.puzzleId === puzzleId && Array.isArray(parsed.attempts)) {
            return parsed;
          }
        } catch {
          // Overwrite below.
        }
      }
    }
  } else {
    await store.set(key, JSON.stringify(initial));
  }
  return initial;
}

export async function buildCommunityPlayState(
  store: KvStore,
  bridge: RuntimeBridge,
  actor: RequestActor,
  puzzleId: string,
  now: Date = new Date(),
): Promise<GameStateResponse> {
  const todayUtc = getUtcDateKey(now);
  const submission = await findCommunitySubmissionById(store, actor, puzzleId, now);
  const puzzle = communitySubmissionToPuzzleDefinition(submission);
  const publicPuzzle = toPublicPuzzlePayload(puzzle, `community-${submission.id}`, 0);

  const [progress, streakInfo, metrics, fullLeaderboard, recentShares, topForgers] =
    await Promise.all([
      readOrInitCommunityProgress(store, actor.userId, submission.id, todayUtc, now),
      readStoredStreak(store, actor.userId, todayUtc),
      readCommunityPuzzleMetrics(store, submission.id),
      readDailyLeaderboard(store, todayUtc, 50),
      readRecentShares(store, todayUtc),
      readTopForgers(store, actor, now),
    ]);

  const isSelfAuthor = isCommunitySelfAuthor(submission, actor);
  const isConcluded = progress.status !== 'playing';
  const revealedHints = puzzle.hints.slice(0, Math.min(progress.hintsUsed, puzzle.hints.length));

  const crowdConsensus = isConcluded
    ? computeCrowdConsensus({
        difficulty: puzzle.difficulty,
        liveDistribution: metrics.moveDistribution,
        ironForgeSolves: metrics.ironForgeSolves,
        playerStatus: progress.status,
        playerMoves: progress.attempts.length,
        playerElapsedSeconds: progress.elapsedSeconds,
        playerHardMode: Boolean(progress.hardMode),
      })
    : null;

  const shareMarkdown = isConcluded
    ? generateSpoilerFreeShareMarkdown({
        puzzle: publicPuzzle,
        status: progress.status,
        attempts: progress.attempts,
        elapsedSeconds: progress.elapsedSeconds,
        hintsUsed: progress.hintsUsed,
        streak: streakInfo.playerStreak,
        hardMode: Boolean(progress.hardMode),
        crowdConsensus,
        communityAuthor: submission.authorUsername,
      })
    : null;

  const communityMeta: CommunityPlayMeta = {
    puzzleId: submission.id,
    authorUsername: submission.authorUsername,
    votes: submission.votes,
    plays: metrics.plays,
    clears: metrics.clears,
    clearRatePct: metrics.clearRatePct,
    creatorKarmaAwarded:
      progress.status === 'won' && !isSelfAuthor ? CREATOR_CLEAR_KARMA_BONUS : 0,
  };

  return {
    todayUtc,
    activeDateKey: todayUtc,
    isToday: false,
    runtimeMode: bridge.runtimeMode,
    username: actor.username,
    subredditName: actor.subredditName,
    puzzle: publicPuzzle,
    progress,
    revealedHints,
    streak: streakInfo.playerStreak,
    stats: {
      totalPlayers: metrics.plays,
      totalSolves: metrics.clears,
      solveRatePct: metrics.clearRatePct,
      avgMoves: null,
      avgSeconds: null,
      ironForgeSolves: metrics.ironForgeSolves,
      moveDistribution: metrics.moveDistribution,
    },
    crowdConsensus,
    leaderboard: fullLeaderboard.slice(0, 15),
    ironForgeLeaderboard: filterIronForgeLeaderboard(fullLeaderboard, 15),
    topForgers,
    communityMeta,
    recentShares,
    solutionReveal: isConcluded ? buildSolutionReveal(puzzle) : null,
    shareMarkdown,
  };
}

export async function handleCommunityGuess(
  store: KvStore,
  bridge: RuntimeBridge,
  actor: RequestActor,
  puzzleId: string,
  body: GuessRequestBody,
  now: Date = new Date(),
): Promise<GameStateResponse> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error('Invalid community guess payload.');
  }
  const todayUtc = getUtcDateKey(now);
  const submission = await findCommunitySubmissionById(store, actor, puzzleId, now);
  const puzzle = communitySubmissionToPuzzleDefinition(submission);

  const validationError = validateSubmissionCardIds(puzzle, body.cardIds);
  if (validationError) {
    throw new Error(validationError);
  }

  return withStoreLock(store, `community-guess:${actor.userId}:${submission.id}`, async () => {
    const progress = await readOrInitCommunityProgress(
      store,
      actor.userId,
      submission.id,
      todayUtc,
      now,
    );
    if (progress.status !== 'playing') {
      return buildCommunityPlayState(store, bridge, actor, submission.id, now);
    }

    if (progress.attempts.length === 0) {
      progress.hardMode = Boolean(body.hardMode);
    }

    if (progress.hardMode && progress.attempts.length > 0) {
      const ironError = validateIronForgeConstraints(progress.attempts, body.cardIds);
      if (ironError) {
        throw new Error(ironError);
      }
    }

    const isSelfAuthor = isCommunitySelfAuthor(submission, actor);
    const playersKey = communityPuzzlePlayersKey(submission.id);
    const statsKey = communityPuzzleStatsKey(submission.id);
    if (!isSelfAuthor) {
      const isNewPlay = await store.hSetNX(playersKey, actor.userId, 'playing');
      if (isNewPlay) {
        await store.hIncrBy(statsKey, 'plays', 1);
      }
    }

    const graded = gradeAttempt(puzzle, body.cardIds);
    const attemptRecord: AttemptRecord = {
      attemptNumber: progress.attempts.length + 1,
      slots: graded.slots,
      exactCount: graded.exactCount,
      misplacedCount: graded.misplacedCount,
      wrongCount: graded.wrongCount,
      submittedAt: now.toISOString(),
    };
    progress.attempts.push(attemptRecord);

    // Strictly server-authoritative elapsed timing from persisted startedAt.
    const elapsedSeconds = computeServerElapsedSeconds(progress.startedAt, now);
    const maxAttempts = getMaxAttempts(progress.hardMode);

    if (graded.isSolved) {
      progress.status = 'won';
      progress.completedAt = now.toISOString();
      progress.elapsedSeconds = elapsedSeconds;

      const streakInfo = await readStoredStreak(store, actor.userId, todayUtc);
      const combo = computeSpeedCombo({
        moves: progress.attempts.length,
        elapsedSeconds,
        hintsUsed: progress.hintsUsed,
        currentStreak: streakInfo.playerStreak.currentStreak,
        hardMode: Boolean(progress.hardMode),
      });
      progress.score = combo.finalKarma;
      progress.comboMultiplier = combo.multiplier;
      progress.comboLabel = combo.tierLabel;

      if (!isSelfAuthor) {
        const isNewSolve = await store.hSetNX(communityPuzzleSolvedKey(submission.id), actor.userId, '1');
        if (isNewSolve) {
          const moveBucket = Math.max(1, Math.min(MAX_ATTEMPTS, progress.attempts.length));
          await store.hSet(playersKey, { [actor.userId]: 'won' });
          await store.hIncrBy(statsKey, 'clears', 1);
          await store.hIncrBy(statsKey, `moves_${moveBucket}`, 1);
          if (progress.hardMode) {
            await store.hIncrBy(statsKey, 'ironSolves', 1);
          }
          await store.hIncrBy(
            creatorKarmaKey(),
            submission.authorUsername,
            CREATOR_CLEAR_KARMA_BONUS,
          );
        }
      }
    } else if (progress.attempts.length >= maxAttempts) {
      progress.status = 'lost';
      progress.completedAt = now.toISOString();
      progress.elapsedSeconds = elapsedSeconds;
      progress.score = 0;
      if (!isSelfAuthor) {
        const isNewLoss = await store.hSetNX(communityPuzzleLostKey(submission.id), actor.userId, '1');
        if (isNewLoss) {
          const currentPlayers = await store.hGetAll(playersKey);
          if (currentPlayers[actor.userId] !== 'won') {
            await store.hSet(playersKey, { [actor.userId]: 'lost' });
            await store.hIncrBy(statsKey, 'losses', 1);
          }
        }
      }
    }

    await store.set(
      userCommunityProgressKey(actor.userId, submission.id),
      JSON.stringify(progress),
    );
    return buildCommunityPlayState(store, bridge, actor, submission.id, now);
  });
}

export async function handleCommunityHint(
  store: KvStore,
  bridge: RuntimeBridge,
  actor: RequestActor,
  puzzleId: string,
  now: Date = new Date(),
  body?: { hardMode?: boolean },
): Promise<GameStateResponse> {
  const todayUtc = getUtcDateKey(now);
  const submission = await findCommunitySubmissionById(store, actor, puzzleId, now);
  const puzzle = communitySubmissionToPuzzleDefinition(submission);

  return withStoreLock(store, `community-hint:${actor.userId}:${submission.id}`, async () => {
    const progress = await readOrInitCommunityProgress(
      store,
      actor.userId,
      submission.id,
      todayUtc,
      now,
    );
    if (progress.status === 'playing') {
      const effectiveHardMode =
        progress.attempts.length > 0 ? Boolean(progress.hardMode) : Boolean(body?.hardMode);
      if (effectiveHardMode && progress.attempts.length >= getMaxAttempts(true) - 1) {
        throw new Error('Iron Forge rule: Top Comment Clues are disabled on your final attempt.');
      }
      if (progress.hintsUsed < puzzle.hints.length) {
        progress.hintsUsed += 1;
        await store.set(
          userCommunityProgressKey(actor.userId, submission.id),
          JSON.stringify(progress),
        );
      }
    }

    return buildCommunityPlayState(store, bridge, actor, submission.id, now);
  });
}

export async function handleCommunityShare(
  store: KvStore,
  bridge: RuntimeBridge,
  actor: RequestActor,
  puzzleId: string,
  now: Date = new Date(),
): Promise<ShareCommentResponse> {
  const submission = await findCommunitySubmissionById(store, actor, puzzleId, now);

  return withStoreLock(store, `community-share:${actor.userId}:${submission.id}`, async () => {
    const state = await buildCommunityPlayState(store, bridge, actor, submission.id, now);
    if (!state.shareMarkdown || state.progress.status === 'playing') {
      throw new Error('Finish forging this community thread before posting your spoiler-free grid.');
    }

    const existingShares = await readRecentShares(store, state.todayUtc);
    const alreadyPosted = existingShares.find(
      (item) => item.username === actor.username && item.markdown === state.shareMarkdown,
    );
    if (state.progress.sharedToThread && alreadyPosted) {
      return {
        ok: true,
        markdown: state.shareMarkdown,
        postedTo: alreadyPosted.source === 'reddit' ? 'reddit' : 'local',
        commentId: alreadyPosted.id,
        message: 'Already posted your spoiler-free grid to this thread — copied to clipboard!',
        recentShares: existingShares,
      };
    }

    const delivery = await bridge.submitSpoilerFreeComment({
      postId: actor.postId,
      text: state.shareMarkdown,
      username: actor.username,
      isAuthenticated: actor.isAuthenticated,
    });

    const newItem: SharedCommentItem = {
      id: delivery.commentId ?? `share-cf-${Date.now()}`,
      username: actor.username,
      flairTitle: state.streak.flair.title,
      markdown: state.shareMarkdown,
      postedAt: now.toISOString(),
      source: delivery.postedTo === 'reddit' ? 'reddit' : 'local',
    };

    const deduped = [newItem, ...existingShares.filter((item) => item.id !== newItem.id)].slice(0, 20);
    await store.set(daySharesKey(state.todayUtc), JSON.stringify(deduped));

    state.progress.sharedToThread = true;
    await store.set(
      userCommunityProgressKey(actor.userId, state.puzzle.id),
      JSON.stringify(state.progress),
    );

    return {
      ok: true,
      markdown: state.shareMarkdown,
      postedTo: delivery.postedTo,
      commentId: delivery.commentId,
      message: delivery.message,
      recentShares: deduped,
    };
  });
}
