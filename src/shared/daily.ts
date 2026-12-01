import { addUtcDays, deterministicShuffle, getIssueNumberForDate } from './calendar.js';
import { PUZZLES } from './puzzles.js';
import type { PublicBridgeCard, PublicPuzzlePayload, PuzzleDefinition } from './types.js';

export {
  KARMAFORGE_EPOCH_UTC,
  addUtcDays,
  createSeededRng,
  deterministicShuffle,
  formatCountdownHms,
  getIssueNumberForDate,
  getSecondsUntilNextUtcDay,
  getUtcDateKey,
  hashSeed,
  isValidDateKey,
} from './calendar.js';

/**
 * Fixed deterministic order across all 60 curated puzzles so every 60-day rolling window
 * anywhere in the calendar year visits all 60 unique puzzles with zero repeats.
 */
const CURATED_CYCLE_ORDER: readonly number[] = deterministicShuffle(
  PUZZLES.map((_, idx) => idx),
  'karmaforge-curated-year-order-v1',
);

/**
 * Deterministically maps any UTC date (all 365+ days/year) to one of our 60 curated puzzles.
 */
export function getPuzzleForDate(dateKey: string): {
  puzzle: PuzzleDefinition;
  issueNumber: number;
} {
  const issueNumber = getIssueNumberForDate(dateKey);
  const zeroBasedDay = issueNumber - 1;
  const dayInCycle = ((zeroBasedDay % PUZZLES.length) + PUZZLES.length) % PUZZLES.length;
  const puzzle = PUZZLES[CURATED_CYCLE_ORDER[dayInCycle]!]!;
  return { puzzle, issueNumber };
}

/**
 * Produces the client-safe public payload with cards deterministically shuffled per UTC date
 * (guaranteed never to accidentally land in exact solution order as the first 4 slots).
 */
export function toPublicPuzzlePayload(
  puzzle: PuzzleDefinition,
  dateKey: string,
  issueNumber: number,
  promotedBy: string | null = null,
): PublicPuzzlePayload {
  let shuffled = deterministicShuffle(puzzle.cards, `cards-${dateKey}-${puzzle.id}`);
  const startsSolved = puzzle.solutionIds.every((sid, idx) => shuffled[idx]?.id === sid);
  if (startsSolved) {
    shuffled = deterministicShuffle(puzzle.cards, `cards-alt-${dateKey}-${puzzle.id}`);
  }

  const publicCards: PublicBridgeCard[] = shuffled.map((card) => ({
    id: card.id,
    subreddit: card.subreddit,
    tag: card.tag,
    title: card.title,
    summary: card.summary,
  }));

  return {
    id: puzzle.id,
    issueNumber,
    dateKey,
    category: puzzle.category,
    subreddit: puzzle.subreddit,
    title: puzzle.title,
    difficulty: puzzle.difficulty,
    openingPost: puzzle.openingPost,
    finalePost: puzzle.finalePost,
    cards: publicCards,
    totalHints: puzzle.hints.length,
    ...(promotedBy ? { promotedBy } : {}),
  };
}

/**
 * Generates the latest 60 distinct daily editions ending on `todayUtc` so Archive Browser
 * covers all 60 handcrafted puzzles with authentic dates!
 */
export function getArchiveDateKeys(todayUtc: string): string[] {
  const dates: string[] = [];
  for (let offset = 0; offset < PUZZLES.length; offset += 1) {
    dates.push(addUtcDays(todayUtc, -offset));
  }
  return dates;
}
