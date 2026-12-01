import type {
  ArchiveResponse,
  CommunityForgeCreateResponse,
  CommunityForgeDraftInput,
  CommunityForgeListResponse,
  CommunityVoteResponse,
  CreatorLeaderboardEntry,
  DailyCommunityStats,
  GameStateResponse,
  LeaderboardEntry,
  ShareCommentResponse,
  SharedCommentItem,
} from '../shared/client.js';

async function parseJsonOrThrow<T>(res: Response): Promise<T> {
  const payload = await res.json().catch(() => ({}));
  if (!res.ok) {
    const message =
      typeof (payload as { error?: unknown }).error === 'string'
        ? (payload as { error: string }).error
        : `Request failed (${res.status})`;
    throw new Error(message);
  }
  return payload as T;
}

export async function executeShareWithFallback(params: {
  postShare: () => Promise<ShareCommentResponse>;
  fallbackMarkdown: string | null;
  copyText: (text: string) => Promise<boolean>;
}): Promise<{
  ok: boolean;
  response: ShareCommentResponse | null;
  notice: string;
  copiedFallback: boolean;
}> {
  try {
    const response = await params.postShare();
    if (response.markdown) {
      await params.copyText(response.markdown);
    }
    return {
      ok: true,
      response,
      notice: response.message,
      copiedFallback: false,
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'Unable to post comment right now.';
    const copiedFallback = params.fallbackMarkdown
      ? await params.copyText(params.fallbackMarkdown)
      : false;
    return {
      ok: false,
      response: null,
      copiedFallback,
      notice: copiedFallback
        ? `${reason} Copied your spoiler-free grid to clipboard — paste it into the Reddit thread!`
        : `${reason} Copy your spoiler-free grid above to share in any Reddit thread.`,
    };
  }
}

export async function fetchGameState(dateKey?: string): Promise<GameStateResponse> {
  const query = dateKey ? `?date=${encodeURIComponent(dateKey)}` : '';
  const res = await fetch(`/api/state${query}`, { cache: 'no-store' });
  return parseJsonOrThrow<GameStateResponse>(res);
}

export async function postGuess(params: {
  dateKey: string;
  cardIds: string[];
  elapsedSeconds: number;
  hardMode?: boolean;
}): Promise<GameStateResponse> {
  const res = await fetch('/api/guess', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  return parseJsonOrThrow<GameStateResponse>(res);
}

export async function postHint(dateKey: string, hardMode?: boolean): Promise<GameStateResponse> {
  const res = await fetch('/api/hint', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dateKey, hardMode }),
  });
  return parseJsonOrThrow<GameStateResponse>(res);
}

export async function postShareComment(dateKey: string): Promise<ShareCommentResponse> {
  const res = await fetch('/api/share-comment', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dateKey }),
  });
  return parseJsonOrThrow<ShareCommentResponse>(res);
}

export async function fetchArchive(): Promise<ArchiveResponse> {
  const res = await fetch('/api/archive', { cache: 'no-store' });
  return parseJsonOrThrow<ArchiveResponse>(res);
}

export async function fetchLeaderboard(dateKey: string): Promise<{
  dateKey: string;
  stats: DailyCommunityStats;
  leaderboard: LeaderboardEntry[];
  ironForgeLeaderboard: LeaderboardEntry[];
  topForgers: CreatorLeaderboardEntry[];
  recentShares: SharedCommentItem[];
}> {
  const res = await fetch(`/api/leaderboard?date=${encodeURIComponent(dateKey)}`, {
    cache: 'no-store',
  });
  return parseJsonOrThrow(res);
}

export async function fetchCommunityPuzzles(): Promise<CommunityForgeListResponse> {
  const res = await fetch('/api/community/puzzles', { cache: 'no-store' });
  return parseJsonOrThrow<CommunityForgeListResponse>(res);
}

export async function fetchCommunityPlayState(puzzleId: string): Promise<GameStateResponse> {
  const res = await fetch(`/api/community/play/${encodeURIComponent(puzzleId)}`, {
    cache: 'no-store',
  });
  return parseJsonOrThrow<GameStateResponse>(res);
}

export async function postCommunityGuess(params: {
  puzzleId: string;
  cardIds: string[];
  elapsedSeconds: number;
  hardMode?: boolean;
}): Promise<GameStateResponse> {
  const res = await fetch(`/api/community/play/${encodeURIComponent(params.puzzleId)}/guess`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      cardIds: params.cardIds,
      elapsedSeconds: params.elapsedSeconds,
      hardMode: params.hardMode,
    }),
  });
  return parseJsonOrThrow<GameStateResponse>(res);
}

export async function postCommunityHint(
  puzzleId: string,
  hardMode?: boolean,
): Promise<GameStateResponse> {
  const res = await fetch(`/api/community/play/${encodeURIComponent(puzzleId)}/hint`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ hardMode }),
  });
  return parseJsonOrThrow<GameStateResponse>(res);
}

export async function postCommunityShare(puzzleId: string): Promise<ShareCommentResponse> {
  const res = await fetch(`/api/community/play/${encodeURIComponent(puzzleId)}/share`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  return parseJsonOrThrow<ShareCommentResponse>(res);
}

export async function postCommunityPuzzle(
  draft: CommunityForgeDraftInput,
): Promise<CommunityForgeCreateResponse> {
  const res = await fetch('/api/community/puzzles', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(draft),
  });
  return parseJsonOrThrow<CommunityForgeCreateResponse>(res);
}

export async function postCommunityVote(puzzleId: string): Promise<CommunityVoteResponse> {
  const res = await fetch('/api/community/vote', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ puzzleId }),
  });
  return parseJsonOrThrow<CommunityVoteResponse>(res);
}
