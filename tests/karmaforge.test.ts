import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CARD_POOL_SIZE,
  COLLECTIBLE_BADGES,
  CREATOR_CLEAR_KARMA_BONUS,
  CREATOR_VOTE_KARMA_WEIGHT,
  FLAIR_TIERS,
  IRON_FORGE_MAX_ATTEMPTS,
  MICRO_GUIDE_STORAGE_KEY,
  PUZZLES,
  QUICK_FORGE_PRESETS,
  SLOT_COUNT,
  addUtcDays,
  applyStreakWin,
  buildPlayerStreak,
  buildSeedCommunityNominees,
  communitySubmissionToPuzzleDefinition,
  computeCrowdConsensus,
  computeLeaderboardSortKey,
  computeSolveScore,
  computeSpeedCombo,
  generateSpoilerFreeShareMarkdown,
  getArchiveDateKeys,
  getEffectiveCurrentStreak,
  getFlairForStreak,
  getMaxAttempts,
  getPuzzleForDate,
  getTomorrowUtcDateKey,
  getUtcDateKey,
  gradeAttempt,
  normalizeSubredditName,
  shouldShowMicroGuide,
  sortCommunitySubmissions,
  toPublicPuzzlePayload,
  validateCommunityPuzzleDraft,
  validateIronForgeConstraints,
  verifyPuzzleIntegrity,
} from '../src/shared/index.js';
import { executeShareWithFallback } from '../src/client/api.js';
import { createKarmaForgeApp } from '../src/server/app.js';
import { resolveDevvitActor } from '../src/server/devvitActor.js';
import {
  MAX_COMMUNITY_PUZZLES_PER_DAY,
  MIN_COMMUNITY_PROMOTION_VOTES,
  buildArchiveList,
  buildCommunityPlayState,
  buildGameState,
  createCommunityPuzzle,
  filterIronForgeLeaderboard,
  handleCommunityGuess,
  handleCommunityHint,
  handleCommunityShare,
  handleGuessSubmission,
  handleHintUnlock,
  handleShareComment,
  listCommunityPuzzles,
  readDailyLeaderboard,
  readTopForgers,
  resolveOfficialPuzzleForDate,
  toggleCommunityVote,
  triggerDailyPost,
} from '../src/server/service.js';
import { FileBackedKvStore } from '../src/server/storage.js';
import type { RequestActor, RuntimeBridge } from '../src/server/storage.js';
import {
  playAttemptFeedback,
  playKeyClick,
  playToggleChime,
  playVictoryChord,
} from '../src/client/sound.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');

function makeTestBridge(actor: RequestActor): RuntimeBridge {
  return {
    runtimeMode: 'local',
    async getRequestActor() {
      return actor;
    },
    async submitSpoilerFreeComment() {
      return {
        postedTo: 'local',
        commentId: 't1_comment01',
        message: 'Posted!',
      };
    },
  };
}

describe('KarmaForge · 60 Handcrafted Puzzles Integrity', () => {
  it('contains exactly 60 unique, structurally valid puzzles across all 8 categories', () => {
    expect(PUZZLES).toHaveLength(60);

    const ids = new Set<string>();
    const titles = new Set<string>();
    const categories = new Set<string>();

    for (let idx = 0; idx < PUZZLES.length; idx += 1) {
      const puzzle = PUZZLES[idx]!;
      const errors = verifyPuzzleIntegrity(puzzle);
      expect(errors, `Puzzle ${puzzle.id} errors: ${errors.join('; ')}`).toEqual([]);

      expect(puzzle.number).toBe(idx + 1);
      expect(ids.has(puzzle.id)).toBe(false);
      ids.add(puzzle.id);

      expect(titles.has(puzzle.title)).toBe(false);
      titles.add(puzzle.title);

      categories.add(puzzle.category);

      expect(puzzle.openingPost.title.length).toBeGreaterThan(15);
      expect(puzzle.finalePost.title.length).toBeGreaterThan(15);

      for (const card of puzzle.cards) {
        expect(card.title.length).toBeGreaterThan(10);
        expect(card.summary.length).toBeGreaterThan(15);
        expect(card.debrief.length).toBeGreaterThan(15);
      }

      for (const hint of puzzle.hints) {
        expect(hint.author.startsWith('u/')).toBe(true);
        expect(hint.text.length).toBeGreaterThan(15);
      }
    }

    expect(categories.size).toBe(8);
  });

  it('verifies all 60 puzzles are 100% solvable with unique global card IDs, valid r/ subreddits, and clean text', () => {
    const validCategories = new Set([
      'Science',
      'Retro Tech',
      'Cooking',
      'Cinema',
      'Worldbuilding',
      'Nature',
      'History',
      'Internet Culture',
    ]);
    const validDifficulties = new Set(['Mild', 'Spicy', 'Galaxy Brain']);
    const globalCardIds = new Set<string>();
    const globalCardTitles = new Set<string>();
    const controlOrReplacement = /[\u0000-\u001f\ufffd]/;

    for (const puzzle of PUZZLES) {
      expect(validCategories.has(puzzle.category)).toBe(true);
      expect(validDifficulties.has(puzzle.difficulty)).toBe(true);
      expect(puzzle.subreddit.startsWith('r/')).toBe(true);
      expect(puzzle.openingPost.subreddit.startsWith('r/')).toBe(true);
      expect(puzzle.openingPost.author.startsWith('u/')).toBe(true);
      expect(puzzle.finalePost.subreddit.startsWith('r/')).toBe(true);
      expect(puzzle.finalePost.author.startsWith('u/')).toBe(true);

      const solved = gradeAttempt(puzzle, [...puzzle.solutionIds]);
      expect(solved.isSolved).toBe(true);
      expect(solved.exactCount).toBe(SLOT_COUNT);
      expect(solved.misplacedCount).toBe(0);
      expect(solved.wrongCount).toBe(0);

      for (const field of [
        puzzle.title,
        puzzle.openingPost.title,
        puzzle.openingPost.excerpt,
        puzzle.finalePost.title,
        puzzle.finalePost.excerpt,
      ]) {
        expect(field.trim().length).toBeGreaterThan(10);
        expect(controlOrReplacement.test(field)).toBe(false);
      }

      for (const card of puzzle.cards) {
        expect(globalCardIds.has(card.id)).toBe(false);
        globalCardIds.add(card.id);
        expect(globalCardTitles.has(card.title.toLowerCase())).toBe(false);
        globalCardTitles.add(card.title.toLowerCase());
        expect(card.subreddit.startsWith('r/')).toBe(true);
        for (const text of [card.tag, card.title, card.summary, card.debrief]) {
          expect(text.trim().length).toBeGreaterThanOrEqual(3);
          expect(controlOrReplacement.test(text)).toBe(false);
        }
      }
    }

    expect(globalCardIds.size).toBe(60 * CARD_POOL_SIZE);
  });
});

describe('KarmaForge · Deterministic 365-Day UTC Calendar & Shuffling', () => {
  it('maps every day of 2026 deterministically with zero repeats across any 60-day archive window', () => {
    const start = '2026-01-01';

    for (let i = 0; i < 365; i += 1) {
      const dateKey = addUtcDays(start, i);
      const first = getPuzzleForDate(dateKey);
      const second = getPuzzleForDate(dateKey);

      expect(first.puzzle.id).toBe(second.puzzle.id);
      expect(first.issueNumber).toBe(i + 1);

      const pubA = toPublicPuzzlePayload(first.puzzle, dateKey, first.issueNumber);
      const pubB = toPublicPuzzlePayload(first.puzzle, dateKey, first.issueNumber);
      expect(pubA.cards.map((c) => c.id)).toEqual(pubB.cards.map((c) => c.id));
      expect(pubA.cards).toHaveLength(CARD_POOL_SIZE);
      const startsSolved = first.puzzle.solutionIds.every((id, idx) => pubA.cards[idx]?.id === id);
      expect(startsSolved).toBe(false);
    }

    for (const anchor of ['2026-03-01', '2026-06-15', '2026-11-24', '2026-12-31']) {
      const archiveDates = getArchiveDateKeys(anchor);
      expect(archiveDates).toHaveLength(60);
      const uniqueIds = new Set(archiveDates.map((d) => getPuzzleForDate(d).puzzle.id));
      expect(uniqueIds.size).toBe(60);
    }
  });
});

describe('KarmaForge · Grading Engine & Speed Combo Multiplier', () => {
  const samplePuzzle = PUZZLES[0]!;
  const [s0, s1, s2, s3] = samplePuzzle.solutionIds;
  const redHerrings = samplePuzzle.cards.filter((c) => c.isRedHerring).map((c) => c.id);
  const [t0, t1] = redHerrings as [string, string];

  it('grades exact, misplaced, and wrong (red herring) slots accurately', () => {
    const mixed = gradeAttempt(samplePuzzle, [s0, s2, t0, s3]);
    expect(mixed.isSolved).toBe(false);
    expect(mixed.exactCount).toBe(2);
    expect(mixed.misplacedCount).toBe(1);
    expect(mixed.wrongCount).toBe(1);
    expect(mixed.slots.map((s) => s.verdict)).toEqual(['exact', 'misplaced', 'wrong', 'exact']);

    const win = gradeAttempt(samplePuzzle, [s0, s1, s2, s3]);
    expect(win.isSolved).toBe(true);
    expect(win.exactCount).toBe(SLOT_COUNT);
    expect(win.misplacedCount).toBe(0);
    expect(win.wrongCount).toBe(0);
  });

  it('rejects duplicate, short, or unknown card submissions', () => {
    expect(() => gradeAttempt(samplePuzzle, [s0, s1, s2])).toThrow();
    expect(() => gradeAttempt(samplePuzzle, [s0, s0, s2, s3])).toThrow();
    expect(() => gradeAttempt(samplePuzzle, [s0, s1, t1, 'unknown-id'])).toThrow();
  });

  it('orders leaderboard composite sort keys by moves first, then speed, then hints', () => {
    const oneMoveSlow = computeLeaderboardSortKey({ moves: 1, elapsedSeconds: 95, hintsUsed: 0 });
    const twoMovesFast = computeLeaderboardSortKey({ moves: 2, elapsedSeconds: 18, hintsUsed: 0 });
    const twoMovesSlower = computeLeaderboardSortKey({ moves: 2, elapsedSeconds: 45, hintsUsed: 0 });
    expect(oneMoveSlow).toBeLessThan(twoMovesFast);
    expect(twoMovesFast).toBeLessThan(twoMovesSlower);
    expect(computeSolveScore({ moves: 1, elapsedSeconds: 20, hintsUsed: 0 })).toBe(1000);
  });

  it('computes tiered Speed Combo multipliers and caps streak bonus cleanly at 50%', () => {
    const flash = computeSpeedCombo({ moves: 1, elapsedSeconds: 20, hintsUsed: 0, currentStreak: 0 });
    expect(flash.tierLabel).toBe('Flash Forge');
    expect(flash.multiplier).toBe(2.0);
    expect(flash.finalKarma).toBe(2000);

    const speedRunner = computeSpeedCombo({ moves: 2, elapsedSeconds: 40, hintsUsed: 0, currentStreak: 4 });
    expect(speedRunner.tierLabel).toBe('Speed Runner');
    expect(speedRunner.streakBonusPct).toBe(20);
    expect(speedRunner.multiplier).toBe(1.8);

    const capped = computeSpeedCombo({ moves: 3, elapsedSeconds: 95, hintsUsed: 1, currentStreak: 30 });
    expect(capped.tierLabel).toBe('Steady Link');
    expect(capped.streakBonusPct).toBe(50);
    expect(capped.multiplier).toBe(1.5);
  });
});

describe('KarmaForge · Streaks, Pixel Badges & Spoiler-Free Share Card', () => {
  it('advances consecutive streaks, stays idempotent on same day, protects archive solves, and resets after missed day', () => {
    const d1 = applyStreakWin(
      { currentStreak: 0, bestStreak: 0, totalSolved: 0, lastSolvedDate: null },
      '2026-11-20',
      '2026-11-20',
    );
    expect(d1).toEqual({
      currentStreak: 1,
      bestStreak: 1,
      totalSolved: 1,
      lastSolvedDate: '2026-11-20',
    });

    const d1Again = applyStreakWin(d1, '2026-11-20', '2026-11-20');
    expect(d1Again).toEqual(d1);

    const d2 = applyStreakWin(d1, '2026-11-21', '2026-11-21');
    expect(d2.currentStreak).toBe(2);
    expect(d2.bestStreak).toBe(2);
    expect(d2.totalSolved).toBe(2);

    const archiveSolve = applyStreakWin(d2, '2026-11-10', '2026-11-21');
    expect(archiveSolve.currentStreak).toBe(2);
    expect(archiveSolve.totalSolved).toBe(3);

    expect(getEffectiveCurrentStreak(d2.currentStreak, d2.lastSolvedDate, '2026-11-23')).toBe(0);
    const resetWin = applyStreakWin(d2, '2026-11-23', '2026-11-23');
    expect(resetWin.currentStreak).toBe(1);
    expect(resetWin.bestStreak).toBe(2);
  });

  it('unlocks all 5 Reddit community flair tiers and maps all 3 retro pixel badges on disk', () => {
    expect(getFlairForStreak(0).title).toBe('Fresh Account');
    expect(getFlairForStreak(1).title).toBe('Lurker');
    expect(getFlairForStreak(1).artPath).toBe('./art/badge_lurker.png');
    expect(getFlairForStreak(3).title).toBe('Commenter');
    expect(getFlairForStreak(7).title).toBe('Thread Weaver');
    expect(getFlairForStreak(7).artPath).toBe('./art/badge_weaver.png');
    expect(getFlairForStreak(14).title).toBe('Mod Favorite');
    expect(getFlairForStreak(30).title).toBe('Front Page Sage');
    expect(getFlairForStreak(30).artPath).toBe('./art/badge_sage.png');
    expect(FLAIR_TIERS).toHaveLength(5);
    expect(COLLECTIBLE_BADGES).toHaveLength(3);

    for (const badge of COLLECTIBLE_BADGES) {
      const diskPath = path.join(projectRoot, 'public', badge.artPath.replace(/^\.\//, ''));
      expect(fs.existsSync(diskPath), `Missing pixel badge asset: ${diskPath}`).toBe(true);
      expect(fs.statSync(diskPath).size).toBeGreaterThan(2048);
    }
  });

  it('generates clean spoiler-free Reddit markdown with combo tier and zero card title leaks', () => {
    const puzzle = PUZZLES[4]!;
    const pub = toPublicPuzzlePayload(puzzle, '2026-11-24', 42);
    const red = puzzle.cards.find((c) => c.isRedHerring)!;
    const g1 = gradeAttempt(puzzle, [
      puzzle.solutionIds[0],
      puzzle.solutionIds[2],
      red.id,
      puzzle.solutionIds[3],
    ]);
    const g2 = gradeAttempt(puzzle, [...puzzle.solutionIds]);
    const streak = buildPlayerStreak({
      currentStreak: 7,
      bestStreak: 7,
      totalSolved: 7,
      lastSolvedDate: '2026-11-24',
    });

    const md = generateSpoilerFreeShareMarkdown({
      puzzle: pub,
      status: 'won',
      attempts: [
        {
          attemptNumber: 1,
          slots: g1.slots,
          exactCount: g1.exactCount,
          misplacedCount: g1.misplacedCount,
          wrongCount: g1.wrongCount,
          submittedAt: '2026-11-24T08:00:00.000Z',
        },
        {
          attemptNumber: 2,
          slots: g2.slots,
          exactCount: g2.exactCount,
          misplacedCount: g2.misplacedCount,
          wrongCount: g2.wrongCount,
          submittedAt: '2026-11-24T08:00:34.000Z',
        },
      ],
      elapsedSeconds: 34,
      hintsUsed: 0,
      streak,
    });

    expect(md).toContain('KarmaForge #042');
    expect(md).toContain('2/5 moves');
    expect(md).toContain('7-day streak');
    expect(md).toContain('Thread Weaver');
    expect(md).toContain('Speed Runner');
    expect(md).toContain('Karma');
    expect(md).toContain('🟩🟨⬛🟩');
    expect(md).toContain('🟩🟩🟩🟩');

    for (const card of puzzle.cards) {
      expect(md).not.toContain(card.title);
      expect(md).not.toContain(card.id);
    }
  });
});

describe('KarmaForge · Community Forge (UGC Creation & Tomorrow Vote Queue)', () => {
  it('validates all built-in Quick Forge blueprints as 100% ready and normalizes subreddits', () => {
    expect(QUICK_FORGE_PRESETS.length).toBeGreaterThanOrEqual(2);
    for (const preset of QUICK_FORGE_PRESETS) {
      const res = validateCommunityPuzzleDraft(preset);
      expect(res.ok, res.errors.join('; ')).toBe(true);
      expect(res.readinessPct).toBe(100);
    }

    expect(normalizeSubredditName('mechanicalkeyboards')).toBe('r/mechanicalkeyboards');
    expect(normalizeSubredditName('/r/Science!! ')).toBe('r/Science');
    expect(normalizeSubredditName('   ')).toBe('r/KarmaForgeDaily');
    expect(getTomorrowUtcDateKey('2026-11-24')).toBe('2026-11-25');
  });

  it('rejects incomplete drafts and duplicate card titles across bridge links and trolls', () => {
    const base = QUICK_FORGE_PRESETS[0]!;

    const empty = validateCommunityPuzzleDraft({
      ...base,
      title: 'Hi',
      openingTitle: 'Short',
      finaleTitle: 'End',
      links: base.links.map((l) => ({ ...l, title: '' })),
      trolls: base.trolls.map((t) => ({ ...t, title: '' })),
    });
    expect(empty.ok).toBe(false);
    expect(empty.readinessPct).toBeLessThan(30);
    expect(empty.fieldErrors.title).toBeDefined();
    expect(empty.fieldErrors.openingTitle).toBeDefined();

    const duplicate = validateCommunityPuzzleDraft({
      ...base,
      trolls: [
        { ...base.trolls[0]!, title: base.links[0]!.title },
        base.trolls[1]!,
      ],
    });
    expect(duplicate.ok).toBe(false);
    expect(duplicate.fieldErrors.troll_0).toContain('duplicates');
  });

  it('ranks tomorrow vote nominees by votes descending, breaking ties by newest timestamp', () => {
    const seeds = buildSeedCommunityNominees('2026-11-25');
    const sorted = sortCommunitySubmissions([
      { ...seeds[2]!, votes: 15, createdAt: '2026-11-24T12:00:00.000Z' },
      { ...seeds[0]!, votes: 50, createdAt: '2026-11-24T09:00:00.000Z' },
      { ...seeds[1]!, votes: 50, createdAt: '2026-11-24T11:00:00.000Z' },
    ]);
    expect(sorted[0]?.id).toBe(seeds[1]?.id);
    expect(sorted[1]?.id).toBe(seeds[0]?.id);
    expect(sorted[2]?.id).toBe(seeds[2]?.id);
  });

  it('persists new Community Forge puzzles and multi-user upvote toggles in KvStore', async () => {
    const store = new FileBackedKvStore(null);
    const alice: RequestActor = {
      userId: 't2_alice',
      username: 'u/AliceBuilder',
      subredditName: 'r/KarmaForgeDaily',
      postId: 't3_demo',
    };
    const bob: RequestActor = {
      userId: 't2_bob',
      username: 'u/BobVoter',
      subredditName: 'r/KarmaForgeDaily',
      postId: 't3_demo',
    };
    const now = new Date('2026-11-24T15:00:00.000Z');

    const initial = await listCommunityPuzzles(store, alice, now);
    expect(initial.tomorrowUtc).toBe('2026-11-25');
    expect(initial.items).toHaveLength(3);

    const created = await createCommunityPuzzle(store, alice, QUICK_FORGE_PRESETS[0]!, now);
    expect(created.ok).toBe(true);
    expect(created.submission.authorUsername).toBe('u/AliceBuilder');
    expect(created.submission.votes).toBe(1);
    expect(created.submission.hasVoted).toBe(true);
    expect(created.queue.items).toHaveLength(4);

    // Bob upvotes Alice's submission -> jumps to 2 votes
    const bobUp = await toggleCommunityVote(store, bob, { puzzleId: created.submission.id }, now);
    expect(bobUp.ok).toBe(true);
    expect(bobUp.votes).toBe(2);
    expect(bobUp.hasVoted).toBe(true);

    // Bob toggles vote off -> drops back to 1 vote (anti-spam)
    const bobOff = await toggleCommunityVote(store, bob, { puzzleId: created.submission.id }, now);
    expect(bobOff.votes).toBe(1);
    expect(bobOff.hasVoted).toBe(false);

    // Voting on a curated seed nominee persists cleanly too
    const seedId = initial.items[0]!.id;
    const seedUp = await toggleCommunityVote(store, bob, { puzzleId: seedId }, now);
    expect(seedUp.votes).toBe(initial.items[0]!.votes + 1);
    expect(seedUp.hasVoted).toBe(true);
  });

  it('serves /api/community/puzzles and /api/community/vote cleanly over Express HTTP', async () => {
    const store = new FileBackedKvStore(null);
    const actor: RequestActor = {
      userId: 't2_http',
      username: 'u/HttpTester',
      subredditName: 'r/KarmaForgeDaily',
      postId: 't3_http',
    };
    const app = createKarmaForgeApp({ store, bridge: makeTestBridge(actor) });
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve, reject) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
      s.once('error', reject);
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      server.close();
      throw new Error('Failed to bind ephemeral port');
    }
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const listRes = await fetch(`${baseUrl}/api/community/puzzles`);
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as { items: Array<{ id: string; votes: number }> };
      expect(listJson.items.length).toBeGreaterThanOrEqual(3);

      // Invalid draft gets 400
      const badRes = await fetch(`${baseUrl}/api/community/puzzles`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'bad' }),
      });
      expect(badRes.status).toBe(400);

      // Valid draft gets 201
      const okRes = await fetch(`${baseUrl}/api/community/puzzles`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(QUICK_FORGE_PRESETS[1]),
      });
      expect(okRes.status).toBe(201);
      const createdJson = (await okRes.json()) as { submission: { id: string } };

      // Vote toggle works via HTTP
      const voteRes = await fetch(`${baseUrl}/api/community/vote`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ puzzleId: createdJson.submission.id }),
      });
      expect(voteRes.status).toBe(200);
      const voteJson = (await voteRes.json()) as { votes: number; hasVoted: boolean };
      expect(voteJson.votes).toBe(0);
      expect(voteJson.hasVoted).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('KarmaForge · Full Server Service, Devvit Config & Dark Terminal Palette Hygiene', () => {
  it('completes a real persisted game loop: state -> hint -> partial -> win -> leaderboard -> share -> archive', async () => {
    const store = new FileBackedKvStore(null);
    const actor: RequestActor = {
      userId: 't2_tester',
      username: 'u/Mindless-Past7833',
      subredditName: 'r/KarmaForgeDaily',
      postId: 't3_demo123',
    };
    const bridge = makeTestBridge(actor);

    const now = new Date('2026-11-24T12:00:00.000Z');
    const initial = await buildGameState(store, bridge, actor, '2026-11-24', now);
    expect(initial.solutionReveal).toBeNull();
    expect(initial.progress.status).toBe('playing');

    const afterHint = await handleHintUnlock(store, bridge, actor, { dateKey: '2026-11-24' }, now);
    expect(afterHint.revealedHints).toHaveLength(1);

    const { puzzle } = getPuzzleForDate('2026-11-24');
    const red = puzzle.cards.find((c) => c.isRedHerring)!;
    const afterPartial = await handleGuessSubmission(
      store,
      bridge,
      actor,
      {
        dateKey: '2026-11-24',
        cardIds: [puzzle.solutionIds[0], puzzle.solutionIds[2], red.id, puzzle.solutionIds[3]],
        elapsedSeconds: 18,
      },
      now,
    );
    expect(afterPartial.progress.status).toBe('playing');
    expect(afterPartial.progress.attempts).toHaveLength(1);

    const afterWin = await handleGuessSubmission(
      store,
      bridge,
      actor,
      {
        dateKey: '2026-11-24',
        cardIds: [...puzzle.solutionIds],
        elapsedSeconds: 36,
      },
      now,
    );
    expect(afterWin.progress.status).toBe('won');
    expect(afterWin.streak.currentStreak).toBe(1);
    expect(afterWin.streak.flair.title).toBe('Lurker');
    expect(afterWin.progress.comboMultiplier).toBeGreaterThan(1);
    expect(afterWin.leaderboard).toHaveLength(1);
    expect(afterWin.leaderboard[0]?.username).toBe('u/Mindless-Past7833');
    expect(afterWin.solutionReveal).not.toBeNull();

    const shared = await handleShareComment(store, bridge, actor, { dateKey: '2026-11-24' }, now);
    expect(shared.ok).toBe(true);
    expect(shared.recentShares).toHaveLength(1);

    const archive = await buildArchiveList(store, actor, now);
    expect(archive.editions).toHaveLength(60);
    expect(archive.editions[0]?.status).toBe('won');
  });

  it('validates devvit.json cleanly against the official @devvit/shared-types v0.15 schema', async () => {
    const rawJson = fs.readFileSync(path.join(projectRoot, 'devvit.json'), 'utf8');
    const validatorModulePath = path.resolve(
      projectRoot,
      'node_modules/@devvit/shared-types/schemas/config-file.v1.js',
    );
    const { parseAppConfig } = (await import(validatorModulePath)) as {
      parseAppConfig: (str: string, allowUninitialized: boolean) => {
        name: string;
        permissions: { redis: boolean; reddit: { enable: boolean } };
        post?: { dir: string; entrypoints: { default: { entry: string } } };
        server?: { dir: string; entry: string };
      };
    };

    const parsed = parseAppConfig(rawJson, false);
    expect(parsed.name).toBe('karmaforge-daily');
    expect(parsed.permissions.redis).toBe(true);
    expect(parsed.permissions.reddit.enable).toBe(true);
    expect(parsed.post?.dir).toBe('dist/client');
    expect(parsed.post?.entrypoints.default.entry).toBe('index.html');
    expect(parsed.server?.dir).toBe('dist/server');
    expect(parsed.server?.entry).toBe('index.cjs');
  });

  it('enforces Dark Terminal Geek palette tokens, banishes cream broadsheet hexes, and blocks all blue/cyan/teal/purple hues', () => {
    const css = fs.readFileSync(path.join(projectRoot, 'src/client/styles.css'), 'utf8');
    const svg = fs.readFileSync(path.join(projectRoot, 'src/client/components/BrandMark.tsx'), 'utf8');
    const html = fs.readFileSync(path.join(projectRoot, 'src/client/index.html'), 'utf8');
    const combined = `${css}\n${svg}\n${html}`;

    // Required V2 Dark Terminal Geek tokens present
    for (const requiredHex of ['#101010', '#191918', '#EFECE6', '#FF4500', '#36C96E', '#F5B731', '#2D2C2A']) {
      expect(combined.toUpperCase()).toContain(requiredHex);
    }

    // Legacy cream broadsheet palette completely purged
    for (const purgedHex of ['#FAF5EB', '#FFFDF9', '#F2EADB']) {
      expect(combined.toUpperCase()).not.toContain(purgedHex);
    }

    const hexMatches = combined.match(/#[0-9a-fA-F]{6}\b/g) ?? [];
    for (const hex of hexMatches) {
      const r = Number.parseInt(hex.slice(1, 3), 16);
      const g = Number.parseInt(hex.slice(3, 5), 16);
      const b = Number.parseInt(hex.slice(5, 7), 16);
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      const sat = max === 0 ? 0 : (max - min) / max;
      if (sat < 0.12) continue;

      let hue = 0;
      const d = max - min;
      if (max === r) hue = ((g - b) / d + (g < b ? 6 : 0)) * 60;
      else if (max === g) hue = ((b - r) / d + 2) * 60;
      else hue = ((r - g) / d + 4) * 60;

      const isForbiddenHue = hue >= 165 && hue <= 315;
      expect(isForbiddenHue, `Forbidden hue color detected: ${hex} (hue=${Math.round(hue)}°)`).toBe(
        false,
      );
    }
  });

  it('produces a 60-day Archive Streak Heatmap dataset with accurate multi-day statuses and move counts', async () => {
    const store = new FileBackedKvStore(null);
    const actor: RequestActor = {
      userId: 't2_heatmap',
      username: 'u/HeatmapVerifier',
      subredditName: 'r/KarmaForgeDaily',
      postId: 't3_heatmap',
    };
    const bridge = makeTestBridge(actor);
    const now = new Date('2026-11-24T12:00:00.000Z');

    // Solve today in 1 move (Flash Solve)
    const todayPuzzle = getPuzzleForDate('2026-11-24').puzzle;
    await handleGuessSubmission(
      store,
      bridge,
      actor,
      { dateKey: '2026-11-24', cardIds: [...todayPuzzle.solutionIds], elapsedSeconds: 15 },
      now,
    );

    // Partial play on yesterday (Active)
    const yestPuzzle = getPuzzleForDate('2026-11-23').puzzle;
    const yestRed = yestPuzzle.cards.find((c) => c.isRedHerring)!;
    await handleGuessSubmission(
      store,
      bridge,
      actor,
      {
        dateKey: '2026-11-23',
        cardIds: [yestPuzzle.solutionIds[0], yestPuzzle.solutionIds[1], yestRed.id, yestPuzzle.solutionIds[3]],
        elapsedSeconds: 22,
      },
      now,
    );

    const archive = await buildArchiveList(store, actor, now);
    expect(archive.editions).toHaveLength(60);
    expect(archive.editions[0]?.dateKey).toBe('2026-11-24');
    expect(archive.editions[0]?.status).toBe('won');
    expect(archive.editions[0]?.movesUsed).toBe(1);
    expect(archive.editions[1]?.dateKey).toBe('2026-11-23');
    expect(archive.editions[1]?.status).toBe('playing');
    expect(archive.editions[1]?.movesUsed).toBe(1);
    expect(archive.editions[2]?.status).toBe('unplayed');
    expect(archive.editions[59]?.dateKey).toBe(addUtcDays('2026-11-24', -59));
  });

  it('safely executes Web Audio mechanical key-click, toggle chime, and forge-lock hooks in headless environments', () => {
    expect(() => playKeyClick(false)).not.toThrow();
    expect(() => playKeyClick(true)).not.toThrow();
    expect(() => playToggleChime(false)).not.toThrow();
    expect(() => playToggleChime(true)).not.toThrow();
    expect(() => playAttemptFeedback(true, ['exact', 'misplaced', 'wrong', 'exact'])).not.toThrow();
    expect(() => playVictoryChord(true)).not.toThrow();
  });
});

describe('KarmaForge V4 · Iron Forge Hard Mode, Crowd Consensus & Micro-Guidance', () => {
  const samplePuzzle = PUZZLES[31]!;
  const [s0, s1, s2, s3] = samplePuzzle.solutionIds;
  const redHerrings = samplePuzzle.cards.filter((c) => c.isRedHerring).map((c) => c.id);
  const [t0, t1] = redHerrings as [string, string];

  it('enforces Iron Forge 3-attempt cap and strict clue discipline across exact, misplaced, and red herring slots', () => {
    expect(getMaxAttempts(false)).toBe(5);
    expect(getMaxAttempts(true)).toBe(IRON_FORGE_MAX_ATTEMPTS);
    expect(IRON_FORGE_MAX_ATTEMPTS).toBe(3);

    const g1 = gradeAttempt(samplePuzzle, [s0, s2, t0, s3]);
    const attempts = [
      {
        attemptNumber: 1,
        slots: g1.slots,
        exactCount: g1.exactCount,
        misplacedCount: g1.misplacedCount,
        wrongCount: g1.wrongCount,
        submittedAt: '2026-11-25T10:00:00.000Z',
      },
    ];

    // Moving confirmed Exact slot 0 fails
    expect(validateIronForgeConstraints(attempts, [s1, s0, s2, s3])).toContain('Exact link');
    // Replaying known Red Herring t0 fails
    expect(validateIronForgeConstraints(attempts, [s0, t0, s2, s3])).toContain('Red Herrings');
    // Dropping previously revealed Misplaced link s2 fails
    expect(validateIronForgeConstraints(attempts, [s0, s1, t1, s3])).toContain('Misplaced');
    // Keeping Misplaced link s2 in rejected Slot #2 fails
    expect(validateIronForgeConstraints(attempts, [s0, s2, s1, s3])).toContain('rejected Slot #2');
    // Valid next guess honoring all revealed clues passes
    expect(validateIronForgeConstraints(attempts, [s0, s1, s2, s3])).toBeNull();
  });

  it('stamps ⚒️ IRON FORGE gold crest and Crowd Consensus percentile on spoiler-free Reddit comment markdown', () => {
    const pub = toPublicPuzzlePayload(samplePuzzle, '2026-11-25', 329);
    const g1 = gradeAttempt(samplePuzzle, [s0, s2, t0, s3]);
    const g2 = gradeAttempt(samplePuzzle, [s0, s1, s2, s3]);
    const streak = buildPlayerStreak({
      currentStreak: 5,
      bestStreak: 5,
      totalSolved: 5,
      lastSolvedDate: '2026-11-25',
    });
    const consensus = computeCrowdConsensus({
      difficulty: samplePuzzle.difficulty,
      liveDistribution: { moves1: 1, moves2: 2, moves3: 4, moves4: 3, moves5: 1, losses: 1 },
      ironForgeSolves: 1,
      playerStatus: 'won',
      playerMoves: 2,
      playerElapsedSeconds: 28,
      playerHardMode: true,
    });

    const md = generateSpoilerFreeShareMarkdown({
      puzzle: pub,
      status: 'won',
      attempts: [
        {
          attemptNumber: 1,
          slots: g1.slots,
          exactCount: g1.exactCount,
          misplacedCount: g1.misplacedCount,
          wrongCount: g1.wrongCount,
          submittedAt: '2026-11-25T10:00:00.000Z',
        },
        {
          attemptNumber: 2,
          slots: g2.slots,
          exactCount: g2.exactCount,
          misplacedCount: g2.misplacedCount,
          wrongCount: g2.wrongCount,
          submittedAt: '2026-11-25T10:00:28.000Z',
        },
      ],
      elapsedSeconds: 28,
      hintsUsed: 0,
      streak,
      hardMode: true,
      crowdConsensus: consensus,
    });

    expect(md).toContain('⚒️ IRON FORGE');
    expect(md).toContain('2/3 moves');
    expect(md).toContain(`Sharper than ${consensus.sharperThanPct}% of r/KarmaForge`);
    expect(md).toContain('Iron Speed Runner');
    for (const card of samplePuzzle.cards) {
      expect(md).not.toContain(card.title);
    }
  });

  it('awards 1.25x Iron Forge Karma bonus and persists hardMode through server loop, leaderboard, and archive', async () => {
    const std = computeSpeedCombo({
      moves: 2,
      elapsedSeconds: 20,
      hintsUsed: 0,
      currentStreak: 2,
      hardMode: false,
    });
    const iron = computeSpeedCombo({
      moves: 2,
      elapsedSeconds: 20,
      hintsUsed: 0,
      currentStreak: 2,
      hardMode: true,
    });
    expect(iron.multiplier).toBeGreaterThan(std.multiplier);
    expect(iron.finalKarma).toBeGreaterThan(std.finalKarma);
    expect(iron.tierLabel).toBe('Iron Flash Forge');

    const store = new FileBackedKvStore(null);
    const actor: RequestActor = {
      userId: 't2_iron_smith',
      username: 'u/IronThreadSmith',
      subredditName: 'r/KarmaForgeDaily',
      postId: 't3_iron',
    };
    const bridge = makeTestBridge(actor);
    const now = new Date('2026-11-25T12:00:00.000Z');
    const { puzzle } = getPuzzleForDate('2026-11-25');
    const red = puzzle.cards.find((c) => c.isRedHerring)!;

    const p1 = await handleGuessSubmission(
      store,
      bridge,
      actor,
      {
        dateKey: '2026-11-25',
        cardIds: [puzzle.solutionIds[0], puzzle.solutionIds[2], red.id, puzzle.solutionIds[3]],
        elapsedSeconds: 16,
        hardMode: true,
      },
      now,
    );
    expect(p1.progress.hardMode).toBe(true);
    expect(p1.crowdConsensus).toBeNull();

    // Server rejects Iron Forge clue violation (replaying red herring)
    await expect(
      handleGuessSubmission(
        store,
        bridge,
        actor,
        {
          dateKey: '2026-11-25',
          cardIds: [puzzle.solutionIds[0], red.id, puzzle.solutionIds[2], puzzle.solutionIds[3]],
          elapsedSeconds: 20,
          hardMode: false, // Even attempting to downgrade mid-game is ignored once locked!
        },
        now,
      ),
    ).rejects.toThrow(/Iron Forge rule/);

    // Valid Attempt 2 solve finishes Iron Forge run and logs live Crowd Consensus telemetry
    const won = await handleGuessSubmission(
      store,
      bridge,
      actor,
      {
        dateKey: '2026-11-25',
        cardIds: [...puzzle.solutionIds],
        elapsedSeconds: 24,
        hardMode: true,
      },
      now,
    );
    expect(won.progress.status).toBe('won');
    expect(won.progress.hardMode).toBe(true);
    expect(won.stats.ironForgeSolves).toBe(1);
    expect(won.stats.moveDistribution?.moves2).toBe(1);
    expect(won.crowdConsensus).not.toBeNull();
    expect(won.crowdConsensus?.liveSampleSize).toBe(1);
    expect(won.crowdConsensus?.sharperThanPct).toBeGreaterThanOrEqual(50);
    expect(won.shareMarkdown).toContain('⚒️ IRON FORGE');
    expect(won.leaderboard[0]?.hardMode).toBe(true);

    const archive = await buildArchiveList(store, actor, now);
    expect(archive.editions[0]?.hardMode).toBe(true);
    expect(archive.editions[0]?.movesUsed).toBe(2);
  });

  it('locks Iron Forge runs as lost after 3 missed attempts and records live losses in move distribution', async () => {
    const store = new FileBackedKvStore(null);
    const actor: RequestActor = {
      userId: 't2_iron_loss',
      username: 'u/IronChallenger',
      subredditName: 'r/KarmaForgeDaily',
      postId: 't3_ironloss',
    };
    const bridge = makeTestBridge(actor);
    const now = new Date('2026-11-25T14:00:00.000Z');
    const { puzzle } = getPuzzleForDate('2026-11-25');
    const [a0, a1, a2, a3] = puzzle.solutionIds;

    // 3 non-solving permutations (all valid Iron Forge guesses, never repeating rejected slots)
    await handleGuessSubmission(
      store,
      bridge,
      actor,
      { dateKey: '2026-11-25', cardIds: [a1, a2, a3, a0], elapsedSeconds: 10, hardMode: true },
      now,
    );
    await handleGuessSubmission(
      store,
      bridge,
      actor,
      { dateKey: '2026-11-25', cardIds: [a2, a3, a0, a1], elapsedSeconds: 20, hardMode: true },
      now,
    );
    const lost = await handleGuessSubmission(
      store,
      bridge,
      actor,
      { dateKey: '2026-11-25', cardIds: [a3, a0, a1, a2], elapsedSeconds: 30, hardMode: true },
      now,
    );

    expect(lost.progress.status).toBe('lost');
    expect(lost.progress.attempts).toHaveLength(3);
    expect(lost.stats.moveDistribution?.losses).toBe(1);
    expect(lost.crowdConsensus?.sharperThanPct).toBe(0);
    expect(lost.crowdConsensus?.buckets.find((b) => b.key === 'X')?.isPlayerBucket).toBe(true);
    expect(lost.shareMarkdown).toContain('X/3 moves');
    expect(lost.shareMarkdown).not.toContain('⚒️ IRON FORGE');
  });

  it('computes deterministic Global Crowd Consensus blending priors + live Redis counts monotonically', () => {
    const baseInput = {
      difficulty: 'Spicy' as const,
      liveDistribution: { moves1: 2, moves2: 5, moves3: 8, moves4: 4, moves5: 1, losses: 1 },
      ironForgeSolves: 2,
      playerStatus: 'won' as const,
      playerMoves: 2,
      playerElapsedSeconds: 32,
      playerHardMode: false,
    };

    const runA = computeCrowdConsensus(baseInput);
    const runB = computeCrowdConsensus(baseInput);
    expect(runA).toEqual(runB);
    expect(runA.buckets).toHaveLength(6);
    expect(runA.liveSampleSize).toBe(21);
    expect(runA.priorSampleSize).toBe(40);
    expect(runA.buckets.find((b) => b.key === '2')?.isPlayerBucket).toBe(true);
    expect(runA.headline).toBe(`Sharper than ${runA.sharperThanPct}% of r/KarmaForge`);

    // Adding 40 slower 4-move live solvers strictly raises a 2-move winner's percentile
    const shifted = computeCrowdConsensus({
      ...baseInput,
      liveDistribution: { ...baseInput.liveDistribution, moves4: 44 },
    });
    expect(shifted.sharperThanPct).toBeGreaterThan(runA.sharperThanPct);
  });

  it('clamps Crowd Consensus percentile cleanly to [1, 99] on wins and 0 on losses under extreme live skew', () => {
    const ultraFastWin = computeCrowdConsensus({
      difficulty: 'Galaxy Brain',
      liveDistribution: { moves1: 1, moves2: 0, moves3: 0, moves4: 0, moves5: 0, losses: 500 },
      playerStatus: 'won',
      playerMoves: 1,
      playerElapsedSeconds: 5,
      playerHardMode: true,
    });
    expect(ultraFastWin.sharperThanPct).toBeGreaterThanOrEqual(95);
    expect(ultraFastWin.sharperThanPct).toBeLessThanOrEqual(99);

    const slowLastMoveWin = computeCrowdConsensus({
      difficulty: 'Mild',
      liveDistribution: { moves1: 1000, moves2: 0, moves3: 0, moves4: 0, moves5: 1, losses: 0 },
      playerStatus: 'won',
      playerMoves: 5,
      playerElapsedSeconds: 180,
      playerHardMode: false,
    });
    expect(slowLastMoveWin.sharperThanPct).toBeGreaterThanOrEqual(1);
    expect(slowLastMoveWin.sharperThanPct).toBeLessThanOrEqual(10);

    const lossSummary = computeCrowdConsensus({
      difficulty: 'Mild',
      liveDistribution: { moves1: 10, moves2: 20, moves3: 10, moves4: 0, moves5: 0, losses: 5 },
      playerStatus: 'lost',
      playerMoves: 5,
      playerElapsedSeconds: 90,
      playerHardMode: false,
    });
    expect(lossSummary.sharperThanPct).toBe(0);
    expect(lossSummary.headline).toContain('r/KarmaForge');

    // NaN / negative / Infinity telemetry values never poison percentile or bucket percentages
    const corrupted = computeCrowdConsensus({
      difficulty: 'Mild',
      liveDistribution: {
        moves1: Number.NaN,
        moves2: -10,
        moves3: Number.POSITIVE_INFINITY,
        moves4: 0,
        moves5: 0,
        losses: Number.NaN,
      },
      ironForgeSolves: Number.NaN,
      playerStatus: 'won',
      playerMoves: Number.NaN,
      playerElapsedSeconds: Number.NaN,
      playerHardMode: true,
    });
    expect(Number.isFinite(corrupted.sharperThanPct)).toBe(true);
    expect(corrupted.sharperThanPct).toBeGreaterThanOrEqual(1);
    expect(corrupted.sharperThanPct).toBeLessThanOrEqual(99);
    expect(corrupted.liveSampleSize).toBe(0);
    expect(corrupted.ironForgeSolves).toBe(0);
    expect(corrupted.buckets.every((b) => Number.isFinite(b.pct))).toBe(true);
  });

  it('controls 3-second micro-guidance visibility and one-shot dismissal across first action and persistence', () => {
    expect(MICRO_GUIDE_STORAGE_KEY).toBe('karmaforge:micro_guide_dismissed:v1');

    // Fresh player on Daily tab with 0 attempts and 0 placed cards sees micro-guide
    expect(
      shouldShowMicroGuide({
        dismissed: false,
        isPlaying: true,
        activeTab: 'daily',
        attemptsCount: 0,
        placedCount: 0,
      }),
    ).toBe(true);

    // Placing 1st card immediately hides micro-guide
    expect(
      shouldShowMicroGuide({
        dismissed: false,
        isPlaying: true,
        activeTab: 'daily',
        attemptsCount: 0,
        placedCount: 1,
      }),
    ).toBe(false);

    // Persisted dismissed flag keeps micro-guide hidden even after clearing slots or reloading
    expect(
      shouldShowMicroGuide({
        dismissed: true,
        isPlaying: true,
        activeTab: 'daily',
        attemptsCount: 0,
        placedCount: 0,
      }),
    ).toBe(false);

    // Switching to Community Forge or viewing finished game hides micro-guide
    expect(
      shouldShowMicroGuide({
        dismissed: false,
        isPlaying: true,
        activeTab: 'community',
        attemptsCount: 0,
        placedCount: 0,
      }),
    ).toBe(false);
    expect(
      shouldShowMicroGuide({
        dismissed: false,
        isPlaying: false,
        activeTab: 'daily',
        attemptsCount: 0,
        placedCount: 0,
      }),
    ).toBe(false);
  });
});

describe('KarmaForge V5 · Playable UGC Playground, Dual Ranks & Creator Reputation', () => {
  it('converts every curated seed nominee into a 100% structurally valid playable PuzzleDefinition', () => {
    const seeds = buildSeedCommunityNominees('2026-11-26');
    expect(seeds.length).toBeGreaterThanOrEqual(3);

    for (const seed of seeds) {
      const puzzle = communitySubmissionToPuzzleDefinition(seed);
      expect(verifyPuzzleIntegrity(puzzle), `Seed ${seed.id} integrity`).toEqual([]);
      const solved = gradeAttempt(puzzle, [...puzzle.solutionIds]);
      expect(solved.isSolved).toBe(true);
      expect(solved.exactCount).toBe(SLOT_COUNT);
    }
  });

  it('executes full UGC play loop: create -> play -> hint -> win -> updates plays/clears/Creator Karma without polluting Daily state', async () => {
    const store = new FileBackedKvStore(null);
    const author: RequestActor = {
      userId: 't2_author',
      username: 'u/ThreadCraftsman',
      subredditName: 'r/KarmaForgeDaily',
      postId: 't3_v5',
    };
    const solver: RequestActor = {
      userId: 't2_solver',
      username: 'u/SpeedSolver',
      subredditName: 'r/KarmaForgeDaily',
      postId: 't3_v5',
    };
    const now = new Date('2026-11-25T16:00:00.000Z');

    const created = await createCommunityPuzzle(store, author, QUICK_FORGE_PRESETS[0]!, now);
    const ugcId = created.submission.id;
    const ugcPuzzle = communitySubmissionToPuzzleDefinition(created.submission);
    const [l1, l2, l3, l4] = ugcPuzzle.solutionIds;
    const trollId = ugcPuzzle.cards.find((c) => c.isRedHerring)!.id;

    // Verify solver's Daily Forge starts untouched
    const dailyBefore = await buildGameState(store, makeTestBridge(solver), solver, '2026-11-25', now);
    expect(dailyBefore.progress.attempts).toHaveLength(0);
    expect(dailyBefore.streak.totalSolved).toBe(0);

    // Load UGC puzzle onto playable board
    const playInit = await buildCommunityPlayState(store, makeTestBridge(solver), solver, ugcId, now);
    expect(playInit.communityMeta?.authorUsername).toBe('u/ThreadCraftsman');
    expect(playInit.solutionReveal).toBeNull();

    // Unlock author's Top Comment Clue
    const afterHint = await handleCommunityHint(store, makeTestBridge(solver), solver, ugcId, now);
    expect(afterHint.revealedHints).toHaveLength(1);

    // Submit partial attempt, then solve
    await handleCommunityGuess(
      store,
      makeTestBridge(solver),
      solver,
      ugcId,
      { cardIds: [l1, l3, trollId, l4], elapsedSeconds: 12 },
      now,
    );
    const won = await handleCommunityGuess(
      store,
      makeTestBridge(solver),
      solver,
      ugcId,
      { cardIds: [l1, l2, l3, l4], elapsedSeconds: 26 },
      now,
    );

    expect(won.progress.status).toBe('won');
    expect(won.communityMeta?.plays).toBe(1);
    expect(won.communityMeta?.clears).toBe(1);
    expect(won.communityMeta?.clearRatePct).toBe(100);
    expect(won.communityMeta?.creatorKarmaAwarded).toBe(CREATOR_CLEAR_KARMA_BONUS);
    expect(won.shareMarkdown).toContain('KarmaForge Community');
    expect(won.shareMarkdown).toContain('u/ThreadCraftsman');

    // Queue reflects real plays, clears, clearRatePct, hasSolved, and +50 Creator Karma!
    const refreshedQueue = await listCommunityPuzzles(store, solver, now);
    const targetEntry = refreshedQueue.items.find((i) => i.id === ugcId);
    expect(targetEntry?.plays).toBe(1);
    expect(targetEntry?.clears).toBe(1);
    expect(targetEntry?.clearRatePct).toBe(100);
    expect(targetEntry?.hasSolved).toBe(true);
    expect(targetEntry?.creatorKarma).toBe(CREATOR_VOTE_KARMA_WEIGHT + CREATOR_CLEAR_KARMA_BONUS);

    // Returning to Daily Forge leaves today's Daily puzzle & streak completely unpolluted!
    const dailyAfter = await buildGameState(store, makeTestBridge(solver), solver, '2026-11-25', now);
    expect(dailyAfter.progress.status).toBe('playing');
    expect(dailyAfter.progress.attempts).toHaveLength(0);
    expect(dailyAfter.streak.totalSolved).toBe(0);
    expect(dailyAfter.leaderboard).toHaveLength(0);
  });

  it('prevents double-counting UGC plays/clears/Creator Karma on replays and records UGC losses accurately', async () => {
    const store = new FileBackedKvStore(null);
    const winner: RequestActor = {
      userId: 't2_win_ugc',
      username: 'u/WinnerUGC',
      subredditName: 'r/KarmaForgeDaily',
      postId: 't3_v5',
    };
    const loser: RequestActor = {
      userId: 't2_lose_ugc',
      username: 'u/LoserUGC',
      subredditName: 'r/KarmaForgeDaily',
      postId: 't3_v5',
    };
    const now = new Date('2026-11-25T16:30:00.000Z');
    const seed = buildSeedCommunityNominees('2026-11-26')[0]!;
    const puzzle = communitySubmissionToPuzzleDefinition(seed);
    const [a0, a1, a2, a3] = puzzle.solutionIds;

    // Winner solves once, then attempts to re-submit (idempotent!)
    await handleCommunityGuess(
      store,
      makeTestBridge(winner),
      winner,
      seed.id,
      { cardIds: [a0, a1, a2, a3], elapsedSeconds: 18 },
      now,
    );
    const replay = await handleCommunityGuess(
      store,
      makeTestBridge(winner),
      winner,
      seed.id,
      { cardIds: [a0, a1, a2, a3], elapsedSeconds: 10 },
      now,
    );
    expect(replay.communityMeta?.plays).toBe(1);
    expect(replay.communityMeta?.clears).toBe(1);

    // Loser fails in Iron Forge (3 misses) -> plays=2, clears=1, clearRatePct=50%
    await handleCommunityGuess(
      store,
      makeTestBridge(loser),
      loser,
      seed.id,
      { cardIds: [a1, a2, a3, a0], elapsedSeconds: 10, hardMode: true },
      now,
    );
    await handleCommunityGuess(
      store,
      makeTestBridge(loser),
      loser,
      seed.id,
      { cardIds: [a2, a3, a0, a1], elapsedSeconds: 20, hardMode: true },
      now,
    );
    const lost = await handleCommunityGuess(
      store,
      makeTestBridge(loser),
      loser,
      seed.id,
      { cardIds: [a3, a0, a1, a2], elapsedSeconds: 30, hardMode: true },
      now,
    );
    expect(lost.progress.status).toBe('lost');
    expect(lost.communityMeta?.plays).toBe(2);
    expect(lost.communityMeta?.clears).toBe(1);
    expect(lost.communityMeta?.clearRatePct).toBe(50);
    expect(lost.communityMeta?.creatorKarmaAwarded).toBe(0);
  });

  it('generates spoiler-free UGC share markdown crediting u/<author> with zero card title leaks', () => {
    const seed = buildSeedCommunityNominees('2026-11-26')[2]!;
    const puzzle = communitySubmissionToPuzzleDefinition(seed);
    const pub = toPublicPuzzlePayload(puzzle, `community-${seed.id}`, 0);
    const g1 = gradeAttempt(puzzle, [...puzzle.solutionIds]);
    const streak = buildPlayerStreak({
      currentStreak: 3,
      bestStreak: 3,
      totalSolved: 3,
      lastSolvedDate: '2026-11-25',
    });

    const md = generateSpoilerFreeShareMarkdown({
      puzzle: pub,
      status: 'won',
      attempts: [
        {
          attemptNumber: 1,
          slots: g1.slots,
          exactCount: g1.exactCount,
          misplacedCount: g1.misplacedCount,
          wrongCount: g1.wrongCount,
          submittedAt: '2026-11-25T17:00:00.000Z',
        },
      ],
      elapsedSeconds: 19,
      hintsUsed: 0,
      streak,
      hardMode: true,
      communityAuthor: seed.authorUsername,
    });

    expect(md).toContain('KarmaForge Community');
    expect(md).toContain(seed.authorUsername);
    expect(md).toContain('⚒️ IRON FORGE');
    expect(md).toContain('1/3 moves');
    for (const card of puzzle.cards) {
      expect(md).not.toContain(card.title);
      expect(md).not.toContain(card.id);
    }
  });

  it('serves playable UGC HTTP routes (/play/:id, /guess, /hint, /share) and returns 404 on unknown puzzle', async () => {
    const store = new FileBackedKvStore(null);
    const actor: RequestActor = {
      userId: 't2_ugc_http',
      username: 'u/UgcHttpPlayer',
      subredditName: 'r/KarmaForgeDaily',
      postId: 't3_ugc_http',
    };
    const app = createKarmaForgeApp({ store, bridge: makeTestBridge(actor) });
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve, reject) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
      s.once('error', reject);
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      server.close();
      throw new Error('Failed to bind ephemeral port');
    }
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const missingRes = await fetch(`${baseUrl}/api/community/play/nonexistent-id`);
      expect(missingRes.status).toBe(404);

      const seed = buildSeedCommunityNominees(getTomorrowUtcDateKey('2026-11-25'))[1]!;
      const puzzle = communitySubmissionToPuzzleDefinition(seed);

      const playRes = await fetch(`${baseUrl}/api/community/play/${seed.id}`);
      expect(playRes.status).toBe(200);

      const hintRes = await fetch(`${baseUrl}/api/community/play/${seed.id}/hint`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(hintRes.status).toBe(200);

      const guessRes = await fetch(`${baseUrl}/api/community/play/${seed.id}/guess`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cardIds: [...puzzle.solutionIds], elapsedSeconds: 21 }),
      });
      expect(guessRes.status).toBe(200);
      const guessJson = (await guessRes.json()) as {
        progress: { status: string };
        communityMeta: { clears: number; creatorKarmaAwarded: number };
      };
      expect(guessJson.progress.status).toBe('won');
      expect(guessJson.communityMeta.clears).toBe(1);
      expect(guessJson.communityMeta.creatorKarmaAwarded).toBe(50);

      const shareRes = await fetch(`${baseUrl}/api/community/play/${seed.id}/share`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(shareRes.status).toBe(200);
      const shareJson = (await shareRes.json()) as { ok: boolean; markdown: string };
      expect(shareJson.ok).toBe(true);
      expect(shareJson.markdown).toContain(seed.authorUsername);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('ranks Daily Speedrun by Iron Forge > fewer moves > faster time, deduplicates same user, and filters Iron Forge Hall', async () => {
    // Verify sort key ordering: Iron Forge 2-move beats Standard 1-move!
    const ironTwoMoves = computeLeaderboardSortKey({
      moves: 2,
      elapsedSeconds: 40,
      hintsUsed: 0,
      hardMode: true,
    });
    const stdOneMove = computeLeaderboardSortKey({
      moves: 1,
      elapsedSeconds: 10,
      hintsUsed: 0,
      hardMode: false,
    });
    expect(ironTwoMoves).toBeLessThan(stdOneMove);

    const store = new FileBackedKvStore(null);
    const now = new Date('2026-11-25T18:00:00.000Z');
    const { puzzle } = getPuzzleForDate('2026-11-25');
    const [s0, s1, s2, s3] = puzzle.solutionIds;
    const red = puzzle.cards.find((c) => c.isRedHerring)!;

    const stdFast: RequestActor = {
      userId: 't2_std_fast',
      username: 'u/StandardFlash',
      subredditName: 'r/KarmaForgeDaily',
      postId: 't3_lb',
    };
    const ironSlower: RequestActor = {
      userId: 't2_iron_slower',
      username: 'u/IronMaster',
      subredditName: 'r/KarmaForgeDaily',
      postId: 't3_lb',
    };
    const ironFaster: RequestActor = {
      userId: 't2_iron_faster',
      username: 'u/IronAce',
      subredditName: 'r/KarmaForgeDaily',
      postId: 't3_lb',
    };

    // Standard 1-move in 12s
    await handleGuessSubmission(
      store,
      makeTestBridge(stdFast),
      stdFast,
      { dateKey: '2026-11-25', cardIds: [s0, s1, s2, s3], elapsedSeconds: 12, hardMode: false },
      now,
    );
    // Duplicate submission by same user stays deduplicated
    await handleGuessSubmission(
      store,
      makeTestBridge(stdFast),
      stdFast,
      { dateKey: '2026-11-25', cardIds: [s0, s1, s2, s3], elapsedSeconds: 5, hardMode: false },
      now,
    );

    // Iron Forge 2-move in 30s
    await handleGuessSubmission(
      store,
      makeTestBridge(ironSlower),
      ironSlower,
      { dateKey: '2026-11-25', cardIds: [s0, s2, red.id, s3], elapsedSeconds: 15, hardMode: true },
      now,
    );
    await handleGuessSubmission(
      store,
      makeTestBridge(ironSlower),
      ironSlower,
      { dateKey: '2026-11-25', cardIds: [s0, s1, s2, s3], elapsedSeconds: 30, hardMode: true },
      now,
    );

    // Iron Forge 1-move in 25s
    await handleGuessSubmission(
      store,
      makeTestBridge(ironFaster),
      ironFaster,
      { dateKey: '2026-11-25', cardIds: [s0, s1, s2, s3], elapsedSeconds: 25, hardMode: true },
      now,
    );

    const dailyLb = await readDailyLeaderboard(store, '2026-11-25', 15);
    expect(dailyLb).toHaveLength(3);
    expect(dailyLb.map((e) => e.username)).toEqual([
      'u/IronAce',
      'u/IronMaster',
      'u/StandardFlash',
    ]);

    const ironHall = filterIronForgeLeaderboard(dailyLb, 15);
    expect(ironHall).toHaveLength(2);
    expect(ironHall.map((e) => `${e.rank}:${e.username}`)).toEqual([
      '1:u/IronAce',
      '2:u/IronMaster',
    ]);
  });

  it('aggregates Top Forgers Creator Karma leaderboard from real upvotes (+10) and UGC clears (+50)', async () => {
    const store = new FileBackedKvStore(null);
    const now = new Date('2026-11-25T19:00:00.000Z');
    const creator: RequestActor = {
      userId: 't2_top_creator',
      username: 'u/ForgeLegend',
      subredditName: 'r/KarmaForgeDaily',
      postId: 't3_forgers',
    };
    const playerA: RequestActor = {
      userId: 't2_p_a',
      username: 'u/PlayerAlpha',
      subredditName: 'r/KarmaForgeDaily',
      postId: 't3_forgers',
    };

    const created = await createCommunityPuzzle(store, creator, QUICK_FORGE_PRESETS[1]!, now);
    const puzzle = communitySubmissionToPuzzleDefinition(created.submission);

    // PlayerA upvotes (+10) and clears (+50) creator's thread!
    await toggleCommunityVote(store, playerA, { puzzleId: created.submission.id }, now);
    await handleCommunityGuess(
      store,
      makeTestBridge(playerA),
      playerA,
      created.submission.id,
      { cardIds: [...puzzle.solutionIds], elapsedSeconds: 22 },
      now,
    );

    // Also test handleCommunityShare persists into shared comments feed
    const shared = await handleCommunityShare(
      store,
      makeTestBridge(playerA),
      playerA,
      created.submission.id,
      now,
    );
    expect(shared.ok).toBe(true);
    expect(shared.markdown).toContain('u/ForgeLegend');

    const forgers = await readTopForgers(store, creator, now);
    const legendRow = forgers.find((f) => f.username === 'u/ForgeLegend');
    expect(legendRow).toBeDefined();
    expect(legendRow?.totalVotes).toBe(2);
    expect(legendRow?.totalClears).toBe(1);
    expect(legendRow?.creatorKarma).toBe(
      2 * CREATOR_VOTE_KARMA_WEIGHT + 1 * CREATOR_CLEAR_KARMA_BONUS,
    );
    // Ranking is sorted strictly by creatorKarma descending
    for (let i = 1; i < forgers.length; i += 1) {
      expect(forgers[i - 1]!.creatorKarma).toBeGreaterThanOrEqual(forgers[i]!.creatorKarma);
    }

    // Cross-midnight persistence: Creator Karma & thread remain ranked on the next UTC day!
    const nextDay = new Date('2026-11-26T02:00:00.000Z');
    const nextDayForgers = await readTopForgers(store, creator, nextDay);
    const persistedLegend = nextDayForgers.find((f) => f.username === 'u/ForgeLegend');
    expect(persistedLegend).toBeDefined();
    expect(persistedLegend?.totalClears).toBe(1);
    expect(persistedLegend?.creatorKarma).toBeGreaterThanOrEqual(CREATOR_CLEAR_KARMA_BONUS);
  });
});

describe('KarmaForge V7 · Security, Devvit Scope, UGC Promotion & Concurrency Hardening', () => {
  it('authorizes Scope.SUBMIT_COMMENT in devvit.json via @devvit/reddit assertUserScope and falls back to clipboard on share HTTP error', async () => {
    const rawJson = fs.readFileSync(path.join(projectRoot, 'devvit.json'), 'utf8');
    const schemaPath = path.resolve(
      projectRoot,
      'node_modules/@devvit/shared-types/schemas/config-file.v1.js',
    );
    const { parseAppConfig } = (await import(schemaPath)) as {
      parseAppConfig: (str: string, allowUninitialized: boolean) => {
        permissions: {
          reddit: { enable: boolean; scope: string; asUser: number[] };
        };
      };
    };
    const { Scope } = (await import(
      path.resolve(
        projectRoot,
        'node_modules/@devvit/protos/json/reddit/devvit/app_permission/v1/app_permission.js',
      )
    )) as { Scope: { SUBMIT_COMMENT: number } };
    const { assertUserScope } = (await import(
      path.resolve(projectRoot, 'node_modules/@devvit/reddit/common.js')
    )) as { assertUserScope: (scope: number) => void };
    const { ConfigImpl } = (await import(
      path.resolve(projectRoot, 'node_modules/@devvit/shared-types/ConfigImpl.js')
    )) as {
      ConfigImpl: new (
        factory: unknown,
        actorSpec: { name: string; owner: string; version: string },
        assets: Record<string, string>,
        webViewAssets: Record<string, string>,
      ) => {
        addPermissions: (perm: { requestedFetchDomains: string[]; asUserScopes: number[] }) => void;
      };
    };

    const parsed = parseAppConfig(rawJson, false);
    expect(parsed.permissions.reddit.asUser).toContain(Scope.SUBMIT_COMMENT);

    const devvitGlobal = globalThis as unknown as {
      devvit?: { config?: unknown };
    };
    const prevConfig = devvitGlobal.devvit?.config;
    try {
      // Negative check: empty asUserScopes throws
      const emptyCfg = new ConfigImpl({}, { name: 'karmaforge-daily', owner: 'elidot', version: '1.0.0' }, {}, {});
      emptyCfg.addPermissions({ requestedFetchDomains: [], asUserScopes: [] });
      devvitGlobal.devvit = { ...(devvitGlobal.devvit ?? {}), config: emptyCfg };
      expect(() => assertUserScope(Scope.SUBMIT_COMMENT)).toThrow(/SUBMIT_COMMENT/);

      // Positive check: devvit.json permissions.reddit.asUser passes assertUserScope(Scope.SUBMIT_COMMENT)
      const validCfg = new ConfigImpl({}, { name: 'karmaforge-daily', owner: 'elidot', version: '1.0.0' }, {}, {});
      validCfg.addPermissions({
        requestedFetchDomains: [],
        asUserScopes: parsed.permissions.reddit.asUser,
      });
      devvitGlobal.devvit = { ...(devvitGlobal.devvit ?? {}), config: validCfg };
      expect(() => assertUserScope(Scope.SUBMIT_COMMENT)).not.toThrow();
    } finally {
      if (devvitGlobal.devvit) {
        devvitGlobal.devvit.config = prevConfig;
      }
    }

    // Verify client share fallback copies markdown to clipboard on HTTP 400 error
    let copiedText = '';
    const outcome = await executeShareWithFallback({
      postShare: async () => {
        throw new Error('Request failed (400)');
      },
      fallbackMarkdown: '🟩🟩🟩🟩 **KarmaForge #335**',
      copyText: async (txt) => {
        copiedText = txt;
        return true;
      },
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.copiedFallback).toBe(true);
    expect(copiedText).toBe('🟩🟩🟩🟩 **KarmaForge #335**');
    expect(outcome.notice).toContain('Copied your spoiler-free grid to clipboard');
  });

  it('promotes the #1 Community Forge puzzle into next-day official Daily Edition across state, guess, archive, and idempotent cron with postData.dateKey', async () => {
    const store = new FileBackedKvStore(null);
    const day1 = new Date('2026-11-29T15:00:00.000Z');
    const day2 = new Date('2026-11-30T01:00:00.000Z');
    const day3 = new Date('2026-12-01T01:00:00.000Z');

    const creator: RequestActor = {
      userId: 't2_prom_creator',
      username: 'u/PromotedCreator',
      subredditName: 'r/KarmaForgeDaily',
      postId: 't3_day1',
    };
    const voter: RequestActor = {
      userId: 't2_prom_voter',
      username: 'u/Endorser',
      subredditName: 'r/KarmaForgeDaily',
      postId: 't3_day1',
    };

    // Day 1 (2026-11-29): create two puzzles targeting 2026-11-30; upvote #2 twice -> #2 leads with 2 votes (>= MIN_COMMUNITY_PROMOTION_VOTES)
    const p1 = await createCommunityPuzzle(store, creator, QUICK_FORGE_PRESETS[0]!, day1);
    const p2 = await createCommunityPuzzle(store, creator, QUICK_FORGE_PRESETS[1]!, day1);
    expect(MIN_COMMUNITY_PROMOTION_VOTES).toBe(2);
    await toggleCommunityVote(store, voter, { puzzleId: p2.submission.id }, day1);

    // Day 2 (2026-11-30): official daily resolution promotes p2!
    const day2State = await buildGameState(store, makeTestBridge(voter), voter, '2026-11-30', day2);
    expect(day2State.puzzle.id).toBe(p2.submission.id);
    expect(day2State.puzzle.title).toBe(p2.submission.title);
    expect(day2State.puzzle.promotedBy).toBe('u/PromotedCreator');
    expect(day2State.puzzle.id).not.toBe(p1.submission.id);

    // Solving on Day 2 grades against the promoted UGC puzzle & updates Archive cleanly
    const promotedPuzzle = communitySubmissionToPuzzleDefinition(p2.submission);
    const wonDay2 = await handleGuessSubmission(
      store,
      makeTestBridge(voter),
      voter,
      { dateKey: '2026-11-30', cardIds: [...promotedPuzzle.solutionIds], hardMode: true },
      day2,
    );
    expect(wonDay2.progress.status).toBe('won');
    expect(wonDay2.puzzle.promotedBy).toBe('u/PromotedCreator');

    const archive = await buildArchiveList(store, voter, day2);
    expect(archive.editions[0]?.dateKey).toBe('2026-11-30');
    expect(archive.editions[0]?.puzzleId).toBe(p2.submission.id);
    expect(archive.editions[0]?.status).toBe('won');
    expect(archive.editions[0]?.promotedBy).toBe('u/PromotedCreator');

    // Day 3 (2026-12-01, no UGC submitted for 2026-12-01): falls back to deterministic 60-puzzle catalog
    const day3Resolved = await resolveOfficialPuzzleForDate(store, '2026-12-01', {
      lock: true,
      todayUtc: '2026-12-01',
    });
    expect(day3Resolved.source).toBe('curated');
    expect(day3Resolved.puzzle.id).toBe(getPuzzleForDate('2026-12-01').puzzle.id);
    expect(day3Resolved.promotedBy).toBeNull();

    // Cron post creation writes postData.dateKey & enforces daily idempotency lock
    const createdPosts: Array<{ subredditName: string; title: string; dateKey: string; puzzleId: string }> = [];
    const cronBridge: RuntimeBridge = {
      ...makeTestBridge(creator),
      async createDailyPost(params) {
        createdPosts.push(params);
        return {
          postId: `t3_cron_${createdPosts.length}`,
          url: `https://reddit.com/r/KarmaForgeDaily/comments/cron_${createdPosts.length}`,
        };
      },
    };
    const cron1 = await triggerDailyPost(store, cronBridge, creator, { allowDuplicate: false }, day2);
    const cron2 = await triggerDailyPost(store, cronBridge, creator, { allowDuplicate: false }, day2);
    expect(cron1.skipped).toBeUndefined();
    expect(cron1.puzzleId).toBe(p2.submission.id);
    expect(cron1.promotedBy).toBe('u/PromotedCreator');
    expect(cron2.skipped).toBe(true);
    expect(createdPosts).toHaveLength(1);
    expect(createdPosts[0]).toMatchObject({
      dateKey: '2026-11-30',
      puzzleId: p2.submission.id,
    });

    // Historical postData.dateKey (2026-11-30) loads that past post's exact edition on /api/state
    const postBoundActor: RequestActor = {
      ...voter,
      postDateKey: '2026-11-30',
    };
    const app = createKarmaForgeApp({ store, bridge: makeTestBridge(postBoundActor) });
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve, reject) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
      s.once('error', reject);
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      server.close();
      throw new Error('Failed to bind ephemeral port');
    }
    try {
      const res = await fetch(`http://127.0.0.1:${addr.port}/api/state`);
      expect(res.status).toBe(200);
      const json = (await res.json()) as { activeDateKey: string; puzzle: { id: string } };
      expect(json.activeDateKey).toBe('2026-11-30');
      expect(json.puzzle.id).toBe(p2.submission.id);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('ignores client elapsedSeconds spoofing, blocks self-solve +50 Creator Karma, enforces daily UGC quota, and retains cross-UTC vote Karma', async () => {
    const store = new FileBackedKvStore(null);
    const tStart = new Date('2026-12-01T10:00:00.000Z');
    const tSolve = new Date('2026-12-01T10:00:48.000Z');

    const cheater: RequestActor = {
      userId: 't2_speed_cheater',
      username: 'u/TimeSpoofer',
      subredditName: 'r/KarmaForgeDaily',
      postId: 't3_cheat',
    };
    const bridge = makeTestBridge(cheater);

    // 1. Server starts timer at tStart; client sends elapsedSeconds=1 after 48s -> server enforces 48s!
    await buildGameState(store, bridge, cheater, '2026-12-01', tStart);
    const { puzzle } = getPuzzleForDate('2026-12-01');
    const spoofed = await handleGuessSubmission(
      store,
      bridge,
      cheater,
      {
        dateKey: '2026-12-01',
        cardIds: [...puzzle.solutionIds],
        elapsedSeconds: 1,
        hardMode: true,
      },
      tSolve,
    );
    expect(spoofed.progress.elapsedSeconds).toBe(48);
    expect(spoofed.leaderboard[0]?.elapsedSeconds).toBe(48);
    expect(spoofed.progress.score).toBeLessThan(2500);

    // 2. Author solving their own Community Forge puzzle earns ZERO +50 Creator Karma & 0 clears
    const farmer: RequestActor = {
      userId: 't2_self_farmer',
      username: 'u/SelfFarmer',
      subredditName: 'r/KarmaForgeDaily',
      postId: 't3_farm',
    };
    const created = await createCommunityPuzzle(store, farmer, QUICK_FORGE_PRESETS[0]!, tStart);
    const ugcPuzzle = communitySubmissionToPuzzleDefinition(created.submission);
    await buildCommunityPlayState(store, makeTestBridge(farmer), farmer, created.submission.id, tStart);
    const selfWon = await handleCommunityGuess(
      store,
      makeTestBridge(farmer),
      farmer,
      created.submission.id,
      { cardIds: [...ugcPuzzle.solutionIds], elapsedSeconds: 1 },
      tSolve,
    );
    expect(selfWon.progress.elapsedSeconds).toBe(48);
    expect(selfWon.communityMeta?.creatorKarmaAwarded).toBe(0);
    expect(selfWon.communityMeta?.clears).toBe(0);
    expect(selfWon.communityMeta?.plays).toBe(0);

    // Another user upvoting gives +10 vote karma, and after UTC midnight readTopForgers preserves all votes!
    await toggleCommunityVote(store, cheater, { puzzleId: created.submission.id }, tStart);
    const afterMidnight = new Date('2026-12-03T02:00:00.000Z');
    const forgersAfterMidnight = await readTopForgers(store, farmer, afterMidnight);
    const farmerRow = forgersAfterMidnight.find((f) => f.username === 'u/SelfFarmer');
    expect(farmerRow).toBeDefined();
    expect(farmerRow?.totalClears).toBe(0);
    expect(farmerRow?.totalVotes).toBe(2);
    expect(farmerRow?.creatorKarma).toBe(2 * CREATOR_VOTE_KARMA_WEIGHT);

    // 3. Daily UGC creation quota rejects 4th submission on the same UTC day
    await createCommunityPuzzle(store, farmer, QUICK_FORGE_PRESETS[1]!, tStart);
    await createCommunityPuzzle(store, farmer, QUICK_FORGE_PRESETS[0]!, tStart);
    await expect(
      createCommunityPuzzle(store, farmer, QUICK_FORGE_PRESETS[1]!, tStart),
    ).rejects.toThrow(new RegExp(`up to ${MAX_COMMUNITY_PUZZLES_PER_DAY}`));
  });

  it('prevents concurrent double-counting on Daily /api/guess, UGC play, voting, and comment sharing', async () => {
    const store = new FileBackedKvStore(null);
    const now = new Date('2026-12-01T12:00:00.000Z');
    const actor: RequestActor = {
      userId: 't2_race_user',
      username: 'u/RaceTester',
      subredditName: 'r/KarmaForgeDaily',
      postId: 't3_race',
    };
    const creator: RequestActor = {
      userId: 't2_race_creator',
      username: 'u/RaceCreator',
      subredditName: 'r/KarmaForgeDaily',
      postId: 't3_race',
    };
    let submitCommentCalls = 0;
    const bridge: RuntimeBridge = {
      ...makeTestBridge(actor),
      async submitSpoilerFreeComment() {
        submitCommentCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        return { postedTo: 'local', commentId: `t1_race_${submitCommentCalls}`, message: 'Posted!' };
      },
    };

    const { puzzle } = getPuzzleForDate('2026-12-01');
    const [r1, r2] = await Promise.all([
      handleGuessSubmission(
        store,
        bridge,
        actor,
        { dateKey: '2026-12-01', cardIds: [...puzzle.solutionIds], hardMode: true },
        now,
      ),
      handleGuessSubmission(
        store,
        bridge,
        actor,
        { dateKey: '2026-12-01', cardIds: [...puzzle.solutionIds], hardMode: true },
        now,
      ),
    ]);
    expect(r1.stats.totalPlayers).toBe(1);
    expect(r1.stats.totalSolves).toBe(1);
    expect(r2.stats.totalPlayers).toBe(1);
    expect(r2.stats.totalSolves).toBe(1);
    expect(r2.stats.ironForgeSolves).toBe(1);
    expect(r2.leaderboard).toHaveLength(1);

    // Concurrent share comment posts strictly once
    await Promise.all([
      handleShareComment(store, bridge, actor, { dateKey: '2026-12-01' }, now),
      handleShareComment(store, bridge, actor, { dateKey: '2026-12-01' }, now),
    ]);
    expect(submitCommentCalls).toBe(1);

    // Concurrent UGC guess win counts plays=1, clears=1, +50 Creator Karma once
    const created = await createCommunityPuzzle(store, creator, QUICK_FORGE_PRESETS[0]!, now);
    const ugcPuzzle = communitySubmissionToPuzzleDefinition(created.submission);
    const [u1, u2] = await Promise.all([
      handleCommunityGuess(store, bridge, actor, created.submission.id, { cardIds: [...ugcPuzzle.solutionIds] }, now),
      handleCommunityGuess(store, bridge, actor, created.submission.id, { cardIds: [...ugcPuzzle.solutionIds] }, now),
    ]);
    expect(u1.communityMeta?.plays).toBe(1);
    expect(u2.communityMeta?.plays).toBe(1);
    expect(u2.communityMeta?.clears).toBe(1);

    const forgers = await readTopForgers(store, actor, now);
    const row = forgers.find((f) => f.username === 'u/RaceCreator');
    expect(row?.creatorKarma).toBe(CREATOR_VOTE_KARMA_WEIGHT + CREATOR_CLEAR_KARMA_BONUS);
  });

  it('isolates logged-out guests via context.loid, blocks Iron Forge final-attempt hints, strips Markdown external links, and handles non-string JSON cleanly', async () => {
    // 1. Logged-out guest isolation (never shares 't2_anonymous')
    const guestA = resolveDevvitActor({ loid: 'loid_alpha_111', subredditName: 'karmaforge_daily_dev' });
    const guestB = resolveDevvitActor({ loid: 'loid_beta_222', subredditName: 'karmaforge_daily_dev' });
    const guestNoLoid1 = resolveDevvitActor({ subredditName: 'karmaforge_daily_dev' });
    const guestNoLoid2 = resolveDevvitActor({ subredditName: 'karmaforge_daily_dev' });
    expect(guestA.userId).toBe('loid_loid_alpha_111');
    expect(guestB.userId).toBe('loid_loid_beta_222');
    expect(guestA.userId).not.toBe(guestB.userId);
    expect(guestNoLoid1.userId).not.toBe('t2_anonymous');
    expect(guestNoLoid1.userId).not.toBe(guestNoLoid2.userId);

    // 2. Iron Forge disables clues on the final attempt (2/3 used -> 3rd attempt)
    const store = new FileBackedKvStore(null);
    const actor: RequestActor = {
      userId: guestA.userId,
      username: guestA.username,
      subredditName: guestA.subredditName,
      postId: 't3_iron_hint',
    };
    const app = createKarmaForgeApp({ store, bridge: makeTestBridge(actor) });
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve, reject) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
      s.once('error', reject);
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      server.close();
      throw new Error('Failed to bind ephemeral port');
    }
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const todayUtc = getUtcDateKey();
      const { puzzle } = getPuzzleForDate(todayUtc);
      const [a0, a1, a2, a3] = puzzle.solutionIds;

      // Two valid non-solving Iron Forge attempts -> 2/3 used
      await handleGuessSubmission(
        store,
        makeTestBridge(actor),
        actor,
        { dateKey: todayUtc, cardIds: [a1, a2, a3, a0], hardMode: true },
        new Date(),
      );
      await handleGuessSubmission(
        store,
        makeTestBridge(actor),
        actor,
        { dateKey: todayUtc, cardIds: [a2, a3, a0, a1], hardMode: true },
        new Date(),
      );

      // Entering 3rd (final) Iron Forge attempt: POST /api/hint strictly rejects with HTTP 400
      const hintFinalRes = await fetch(`${baseUrl}/api/hint`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dateKey: todayUtc }),
      });
      expect(hintFinalRes.status).toBe(400);
      const hintErrJson = (await hintFinalRes.json()) as { error: string };
      expect(hintErrJson.error).toContain('final attempt');

      // Same strict block on Community UGC Iron Forge final try
      const seed = buildSeedCommunityNominees(getTomorrowUtcDateKey(todayUtc))[0]!;
      const ugcPuzzle = communitySubmissionToPuzzleDefinition(seed);
      const [u0, u1, u2, u3] = ugcPuzzle.solutionIds;
      await handleCommunityGuess(store, makeTestBridge(actor), actor, seed.id, {
        cardIds: [u1, u2, u3, u0],
        hardMode: true,
      });
      await handleCommunityGuess(store, makeTestBridge(actor), actor, seed.id, {
        cardIds: [u2, u3, u0, u1],
        hardMode: true,
      });
      const ugcHintRes = await fetch(`${baseUrl}/api/community/play/${seed.id}/hint`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(ugcHintRes.status).toBe(400);

      // 3. Reject Markdown external links in UGC creation & sanitize share markdown
      const linkInjectionRes = await fetch(`${baseUrl}/api/community/puzzles`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...QUICK_FORGE_PRESETS[0],
          title: 'Legit Thread [click me](https://phish.example.com)',
        }),
      });
      expect(linkInjectionRes.status).toBe(400);
      const linkJson = (await linkInjectionRes.json()) as { error: string };
      expect(linkJson.error).toContain('External links');

      const sanitizedShare = generateSpoilerFreeShareMarkdown({
        puzzle: {
          issueNumber: 335,
          category: 'Science',
          title: 'Thread [Injected](https://evil.example) Test',
        },
        status: 'won',
        attempts: [],
        elapsedSeconds: 20,
        hintsUsed: 0,
        streak: { currentStreak: 1, flair: FLAIR_TIERS[0]! },
        communityAuthor: 'u/Test[bad](https://evil.example)',
      });
      expect(sanitizedShare).not.toContain('https://');
      expect(sanitizedShare).not.toContain('](');

      // 4. Non-string JSON inputs return friendly HTTP 400 errors (never raw TypeError)
      const nonStrDateRes = await fetch(`${baseUrl}/api/guess`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dateKey: 12345, cardIds: [a0, a1, a2, a3] }),
      });
      expect(nonStrDateRes.status).toBe(400);
      const nonStrDateJson = (await nonStrDateRes.json()) as { error: string };
      expect(nonStrDateJson.error).not.toContain('is not a function');

      const nonStrTitleRes = await fetch(`${baseUrl}/api/community/puzzles`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 12345, links: [999] }),
      });
      expect(nonStrTitleRes.status).toBe(400);
      const nonStrTitleJson = (await nonStrTitleRes.json()) as { error: string };
      expect(nonStrTitleJson.error).not.toContain('is not a function');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
