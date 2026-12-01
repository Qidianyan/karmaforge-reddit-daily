# KarmaForge · Daily Thread Architect (V7 Dark Terminal Edition)

> **A 60-second Reddit Devvit Web daily causal thread puzzle where Redditors connect two posts via a 4-link chain, challenge Iron Forge hard mode, compare against Global Crowd Consensus %, play and upvote Community Forge UGC threads that promote into tomorrow's official daily edition, and climb 3 live leaderboards.**

Built for the **Devpost × Reddit Daily Games Hackathon 2026** (`$35,000` prize pool) with `@devvit/web` v0.15.6, React 19, TypeScript, Express, and Devvit Redis.

- **Public GitHub Repository**: `https://github.com/Qidianyan/karmaforge-reddit-daily`
- **Devvit Test Subreddit**: `https://www.reddit.com/r/karmaforge_daily_dev/`

---

## Core Features (V7)

- **60 Handcrafted Reddit-Native Daily Editions + 60-Day Streak Heatmap**: 60 curated puzzles (`src/shared/puzzles-part1.ts` through `puzzles-part4.ts`) spanning 8 classic Reddit communities (*Science, Retro Tech, Cooking, Cinema, Worldbuilding, Nature, History, Internet Culture*), backed by a deterministic 365-day UTC calendar and a filterable **60-Day Archive Streak Heatmap** (Obsidian / Emerald / Amber / Flame). Answers stay strictly server-side (excluded from the client JS bundle).
- **Real UGC -> Next-Day Official Daily Promotion + `postData.dateKey` Binding**: Each UTC midnight (`0 0 * * *`), `/internal/cron/daily-post` and `resolveOfficialPuzzleForDate` promote the highest-voted Community Forge submission passing the minimum vote (`>= 2` votes) and link-free compliance gates into the next official daily edition (`kf:day:<dateKey>:edition`), falling back seamlessly to the 60-puzzle curated catalog when no qualifying UGC is present. Every Reddit custom post embeds `postData.dateKey` so historical posts always launch their exact edition, protected by an atomic daily cron idempotency lock and automatic UTC midnight client rollover.
- **Iron Forge Hard Mode (`3 Tries · Strict Clues · +25% Karma`)**: Toggle **Iron Forge** directly in the masthead before Attempt #1 to lock into 3 max attempts, strict card discipline (confirmed Exact links stay locked, Misplaced links stay in-chain, Red Herrings are banned), clues strictly disabled on the final attempt (`2/3` used, enforced client + server), a `+25%` Karma bonus, and an upgraded `⚒️ IRON FORGE` crest on spoiler-free comment share cards and the **Iron Forge Hall** leaderboard.
- **Global Crowd Consensus % Histogram**: Every victory modal renders a deterministic Bayesian-prior + live Redis attempt histogram (`Sharper than XX% of r/KarmaForge`) showing exact try-count distributions across the subreddit.
- **Full Playable Community Forge UGC Playground (`+10/vote` · `+50/clear`)**: Switch to **Community Forge** to compose a live-validated 4-Link + 2-Troll puzzle in 30 seconds (`POST /api/community/puzzles`, capped at 3/day per Redditor with external Markdown link rejection), cast persistent upvotes for tomorrow's daily ballot (`POST /api/community/vote`), OR click **`Play Thread`** on any community card (`/api/community/play/:id`, `/guess`, `/hint`, `/share`) — incrementing real `plays`, `clears`, `clearRatePct`, awarding **`+50 Creator Karma`** to the author on non-self clears, and generating spoiler-free `u/<author>` share cards with zero pollution to Daily streak or Daily leaderboard state.
- **3-Tab Live `Ranks & Forgers` Terminal**: Track daily speedrunners (`Daily Speedrun`), hardcore 3-try finishers (`Iron Forge Hall`), and prolific puzzle creators (`Top Forgers` preserving cross-UTC historical vote and clear Karma).
- **Tamper-Proof Server Timing, Concurrency Locks & Guest Isolation**: Solve times are computed strictly server-side from persisted `startedAt` (ignoring client-supplied `elapsedSeconds`), concurrent guess/vote/share mutations are serialized via `withStoreLock` + atomic `hSetNX`/`setIfAbsent` Redis guards, logged-out Reddit visitors are isolated per session via `context.loid` (never sharing a global anonymous ID), and `devvit.json` grants `permissions.reddit.asUser: ["SUBMIT_COMMENT"]` with automatic clipboard fallback on any HTTP share error.
- **Dark Terminal Geek × Reddit Flame Orange UI & `320px–1920px` Zero-Overflow Ergonomics**: Pure obsidian `#101010`, deep charcoal `#191918`, warm ivory `#EFECE6`, Reddit flame `#FF4500`, emerald lock `#36C96E`, amber warning `#F5B731`, and 1px `#2D2C2A` rules (zero blue/cyan/teal/purple hues). Verified across `760×620`, `375×667` (Opening Post + Slots #1–#3 above the fold), and `320×568` (all 3 `Ranks & Forgers` tables with `scrollWidth <= clientWidth`).

---

## How to Play

1. **Read the Anchors**: Each UTC calendar day (`YYYY-MM-DD`) opens a fresh edition featuring an **Opening Post (`OP`)** and a **Finale Post (`FINALE`)** — either promoted from Community Forge voting or drawn from the 60-puzzle archive.
2. **Choose Standard or Iron Forge**: Play standard mode (5 attempts) or flip **Iron Forge** in the masthead (3 attempts, strict card discipline, clues disabled on the final try, `+25%` Karma, `⚒️ IRON FORGE` badge) before submitting guess #1.
3. **Forge the 4-Link Thread**: Between `OP` and `FINALE` sit **4 Thread Slots** and **6 Candidate Bridge Posts** — 4 form the true causal/associative chain and 2 are plausible **Off-Topic Red Herrings / Trolls**.
4. **Keyboard Speedflow, Tap, or Drag-and-Drop**: Press `1`–`6` to slot cards, `Enter` to forge, `Z` to undo, `H` to reveal a Top Comment clue, `↑`/`↓` to navigate unlocked slots, or drag & drop (with touch-friendly quick-swap arrows).
5. **Read Instant Terminal Feedback**:
   - **Emerald Lock (`Exact Lock`, `#36C96E`)**: Right bridge post in the exact slot. Auto-locks with rebound & forge sparks for remaining tries.
   - **Amber Signal (`Wrong Order`, `#F5B731`)**: Right bridge post, wrong slot. Move it earlier or later along the thread spine.
   - **Charcoal Strike (`Off-Topic Troll`)**: Plausible myth or tangent. Swap it out for a true chain link.
6. **Streak Flairs, Pixel Badges, Consensus % & Community Forge**:
   - Maintain a daily UTC streak to unlock 5 subreddit flairs (`Lurker` → `Commenter` → `Thread Weaver` → `Mod Favorite` → `Front Page Sage`) and **3 custom 16-bit pixel badges** (`badge_lurker.png`, `badge_weaver.png`, `badge_sage.png`).
   - Post your spoiler-free emoji grid directly to the Reddit comment thread via `reddit.submitComment` (`asUser: ["SUBMIT_COMMENT"]` with automatic clipboard fallback on non-2xx or guest sessions).
   - Jump into **Community Forge** to play community-authored threads (awarding `+50 Creator Karma` to non-self authors) or publish your own nominee to compete for tomorrow's official pinned edition.

---

## Architecture

```text
karmaforge-daily/
├── devvit.json                     # Validated Devvit Web v0.15.6 manifest (client, server, redis, asUser SUBMIT_COMMENT, cron, mod menu)
├── public/
│   └── art/
│       ├── badge_lurker.png        # 16-bit retro pixel badge (Day 1 Lurker)
│       ├── badge_weaver.png        # 16-bit retro pixel badge (Day 7 Thread Weaver)
│       └── badge_sage.png          # 16-bit retro pixel badge (Day 30 Front Page Sage)
├── src/
│   ├── shared/
│   │   ├── types.ts                # Shared domain, Iron Forge, Consensus %, Ranks & Community UGC contracts
│   │   ├── calendar.ts             # Client-safe UTC calendar, deterministic Mulberry32 shuffle & countdown helpers
│   │   ├── client.ts               # Client-safe barrel excluding server-only puzzle answers
│   │   ├── puzzles-part1.ts–4.ts   # 60 handcrafted puzzles across 8 Reddit communities (server-only)
│   │   ├── puzzles.ts              # Unified 60-puzzle catalog
│   │   ├── daily.ts                # Deterministic 365-day UTC calendar & puzzle payload builder
│   │   ├── engine.ts               # Authoritative grading, Iron Forge, Consensus %, Speed Combo, Karma & streak rollover
│   │   ├── flair.ts                # Community flair ladder & 3-badge pixel catalog
│   │   ├── communityForge.ts       # Real-time 4-Link + 2-Troll validation, external link blocker & ballot sorting
│   │   └── share.ts                # Sanitized spoiler-free Reddit markdown share generator
│   ├── server/
│   │   ├── storage.ts              # Redis-compatible KvStore (with setIfAbsent/hSetNX/del + withStoreLock) & FileBackedKvStore
│   │   ├── devvitActor.ts          # Context actor resolver (t2_* userId, context.loid guest isolation, postData.dateKey)
│   │   ├── service.ts              # Official UGC promotion, server timing, anti-cheat locks, 3-tab Ranks & playable UGC
│   │   ├── app.ts                  # Express router (/api/*, /api/community/play/:id/*, idempotent /internal/* triggers)
│   │   ├── index.ts                # Production Devvit Web server (@devvit/web/server v0.15.6 + redis + reddit)
│   │   └── server-local.ts         # Standalone local Node/Express runner (real persistence, zero mocks)
│   └── client/
│       ├── index.html              # CSP-safe dark-theme webview shell (#101010, zero external CDN fonts)
│       ├── styles.css              # Dark Terminal Geek × Reddit Flame Orange CSS (@container, 320px–1920px zero overflow)
│       ├── sound.ts                # Optional procedural WebAudio tactile clicks & anvil chimes
│       ├── api.ts                  # Typed client API wrapper + executeShareWithFallback clipboard safeguard
│       ├── App.tsx                 # Dual-tab board (Daily + Iron Forge + UTC rollover + Playable UGC + DnD)
│       └── components/
│           ├── BrandMark.tsx       # Inline SVG obsidian/flame anvil mark & terminal UI icons
│           ├── BadgeVault.tsx      # 3-badge retro pixel achievement showcase wall
│           ├── CommunityForge.tsx  # Tomorrow's ballot, live Play Thread cards & live-validated composer
│           ├── BroadsheetDialog.tsx # Native <dialog closedby="any"> modal with progressive fallback
│           └── Modals.tsx          # Victory/Consensus Share Card, 3-Tab Ranks & Forgers, 60-Day Archive Heatmap, Rules
├── scripts/
│   ├── build-server.mjs            # esbuild CJS bundler -> dist/server/index.cjs
│   └── e2e-verify.ts               # Playwright E2E suite (760×620, 375×667, 320×568 overflow, HTTP 400 fallback & 7 screenshots)
└── tests/
    └── karmaforge.test.ts          # 39-test Vitest unit, HTTP, Devvit assertUserScope, UGC promotion, concurrency & security suite
```

---

## Local Development & Verification

```bash
# 1. Install dependencies
npm install

# 2. Type-check, run 39-test Vitest suite, and build client (309 kB, 0 warnings) + Devvit server bundles
npx tsc --noEmit
npm test
npm run build

# 3. Launch standalone local playable preview (serves built client + real persisted API on :4173)
npm run dev
# Open http://127.0.0.1:4173 in your browser

# 4. Run full Playwright end-to-end verification (760x620, 375x667, 320x568 + HTTP 400 share fallback)
npm run test:e2e
```

---

## Deploying to Reddit with Devvit CLI

Make sure the bundled `@devvit/cli` v0.15.4 is on your `PATH` (`source ../env.sh` from `code/karmaforge-daily/`):

```bash
source ../env.sh
devvit login
npm run build
devvit upload
devvit playtest <your-test-subreddit>
```

Once installed on a subreddit, open the subreddit moderation menu and choose **"Post KarmaForge Daily Thread"** (or let the midnight UTC scheduler post automatically via `/internal/cron/daily-post` with daily idempotency and `postData.dateKey` edition binding).
