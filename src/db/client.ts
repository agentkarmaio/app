/**
 * Karma DB Client -- Supabase
 *
 * Env vars required:
 *   NEXT_PUBLIC_SUPABASE_URL
 *   SUPABASE_SERVICE_ROLE_KEY
 * Optional:
 *   SUPABASE_INTERNAL_URL — in-cluster gateway (prod: http://kong:8000). The
 *   public URL routes through Cloudflare: 130-400 ms per query vs 30-65 ms.
 */

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { makeIndexingFetch } from './indexing-fetch';
import type {
  Wallet, Transaction, TrustTier, IndexerCursor, Feedback, FeedbackRating, LivenessStatus,
  ConfidenceBadge, SignalEvent, SignalTier, KarmaFace, AutonomyLabel,
  AgentManifest, ManifestSourceType, ParsedManifest,
  Organization, OrganizationMember, WalletScanState,
  Chain, Succession, SuccessionStatus, SuccessionSourceType, SuccessionHeir,
  Bond, BondUnderwriter, BondStatus,
} from './schema';
import { NON_PUBLIC_CHAINS, isApiOnlyChain } from './schema';
// Type-only: erased at runtime, so this does NOT pull viem/the scanner into the
// db-client bundle that API routes + the Docker build load.
import type { ScannedAgent, ScannedFeedback } from '@/indexer/erc8004-registry';
import type { CeloX402Settlement } from '@/indexer/celo-x402-relayer';
// Pure predicate (no React/browser deps) — names the chains whose agent
// population is the erc8004_agents mirror rather than the wallets table.
import { isRegistryMirrorChain } from '@/lib/chain-meta';
import { registryRowAgentId } from '@/lib/agent-href';
// Viem-free constants only — keeps the EVM write path's viem deps out of this
// server DB bundle. Used by getAkConnectedFeedback (the /celo "feedback AK made"
// list) to scope the mirror read to AK's schemes + rater wallets.
import { AK_RATER_ADDRESSES, AK_METADATA_TAG1, AK_REVIEW_TAG1, AK_VALIDATOR } from '@/config/ak-validator';
// Pure, deterministic, network-free metadata-quality scorer (imports only TYPES
// from the viem-backed celo adapter, so no viem leaks into this server DB
// bundle). Used by getAkConnectedFeedback to recompute the CURRENT (v0.2)
// per-agent breakdown server-side for the /celo disclosure list.
import { scoreMetadataQuality, type MetadataQualityResult } from '@/scoring/celo-metadata';
import {
  AGENT_BOND_SCORING_CHAIN, AGENT_BOND_SEASON_DAYS, AGENT_BOND_WINDOW_EVENT_CAP, DAY_MS,
  seasonedBalance, slashFieldsWithFallback, type AgentBondInput,
} from '@/scoring/agent-bond';
import type { AgentBondEventRow, AgentBondRow } from '@/indexer/stellar-agent-bond';
import { usdcToUnits } from '@/lib/stellar-testnet-parity';
import type { AgentRegistrationFile } from '@/integrations/erc8004-celo';
import {
  aggregateArcQuality,
  aggregateArcTransactions,
  countAgentsWithReceipts,
  emptyArcDashboardStats,
  filterAgentPayments,
  mapRecentSettlements,
  type ArcDashboardStats,
  type ArcSignalAggRow,
  type ArcTxAggRow,
} from '@/lib/arc-dashboard-stats';
import { ERC8183_SETTLED_KIND } from '@/scoring/settlement-quality';
import { withRetry, type RetryOpts } from '@/lib/retry';
import { feedbackIneligibility, onePerPayer } from '@/lib/feedback-eligibility';
import { statsFromSnapshot, type StatsSnapshotPayload, type StatsSnapshotRow } from '@/lib/stats-snapshot';

// Every DB helper that takes a wallet address optionally takes a chain. The
// default is 'solana' for back-compat with all pre-existing callers — Solana
// is what the DB held until 0004_multichain.sql. NEW Celo paths must pass
// `'celo'` explicitly. Composite-PK enforcement happens at the schema layer,
// so a missing chain doesn't corrupt data — it just resolves to Solana rows.
const DEFAULT_CHAIN: Chain = 'solana';

// Max addresses per `.in('address', [...])` filter. PostgREST encodes the list
// into the request URL (`?address=in.(a,b,…)`); base58 Solana addresses are ~44
// chars each, so a list beyond ~170 overflows Kong's ~8KB URI cap → a hard
// "URI too long" error. 100 keeps every address-list query comfortably under it
// (100 × ~47 ≈ 4.7KB). Chunk EVERY address-keyed `.in()` to this bound.
export const ADDRESS_IN_CHUNK = 100;

// Recent-transaction rows fed to scoring per wallet. Every history read is
// bounded by this: an unbounded read of a wallet's full history is what hit
// `57014 statement timeout` on 2026-07-22 once the table passed ~786k rows.
// Single source of truth for the window — rescore-dirty's drain and the
// indexer's scoring pass must agree, or the same wallet scores differently
// depending on which path reached it first.
export const DEFAULT_TX_WINDOW = 5000;

// Bound the one-off whole-history backfill scripts put on getAllTransactions.
// Deliberately below the live table size: those scripts predate the table
// passing ~786k rows and have no paging, so they must fail loudly with
// getAllTransactions' truncation error rather than quietly backfill from a
// partial read. Raising this number is not the fix — paging is.
export const FULL_BACKFILL_TX_BOUND = 200_000;

// Parallel per-wallet history reads. Bounded so a wide batch cannot saturate
// the Postgres connection pool (same shape as rescore-dirty's drain loop).
const WALLET_HISTORY_CONCURRENCY = 5;

// Tighter bound for tx_signature `.in()` lists: base58 Solana signatures are
// ~88 chars (≈2× an address), so the same 100-row chunk would approach the URI
// cap. 60 × ~90 ≈ 5.4KB stays safe.
export const SIGNATURE_IN_CHUNK = 60;

// --- Supabase Client ---------------------------------------------------------
// Lazy: only instantiated on first access. Keeps `next build` from crashing
// when env vars aren't present during the Docker build step.

let _client: SupabaseClient | null = null;

// Test seam: lets unit tests inject a fake Supabase without a live connection.
// Production code always goes through getSupabase()/the proxy below.
let _testClient: SupabaseClient | null = null;
export function __setSupabaseForTest(client: unknown): void {
  _testClient = client as SupabaseClient;
  // Stale figures belong to the previous DB identity — drop them.
  staleStats = {};
}

/** Server-side gateway URL: the in-cluster one when deployed, else the public one. */
export function supabaseServerUrl(env: Record<string, string | undefined> = process.env): string | undefined {
  return env.SUPABASE_INTERNAL_URL || env.NEXT_PUBLIC_SUPABASE_URL;
}

function getSupabase(): SupabaseClient {
  if (_testClient) return _testClient;
  if (_client) return _client;
  const url = supabaseServerUrl();
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set');
  _client = createClient(url, key, { global: { fetch: makeIndexingFetch() } });
  return _client;
}

export const supabase = new Proxy({} as SupabaseClient, {
  get(_target, prop) {
    const client = getSupabase();
    const value = Reflect.get(client, prop, client);
    return typeof value === 'function' ? value.bind(client) : value;
  },
});

// --- Public-surface chain filter ----------------------------------------------

/**
 * Hide NON_PUBLIC_CHAINS (retired Arc testnet, API-only stellar-testnet) from a
 * public read. Applied before pagination so hidden rows can't eat page slots.
 * Every ranking/search/activity read goes through this one helper; the
 * isolation tests (stellar-testnet-isolation.test.ts) pin each call site.
 */
function publicChainsOnly<Q>(q: Q): Q {
  // Unconstrained Q on purpose: constraining it to supabase-js's builder type
  // trips TS2589 (instantiation too deep) at every call site.
  type Filterable = { neq(column: string, value: string): Filterable };
  return NON_PUBLIC_CHAINS.reduce(
    (acc: Filterable, chain) => acc.neq('chain', chain),
    q as unknown as Filterable,
  ) as unknown as Q;
}

/** A public ranking asked for a non-public chain is empty — never queried. */
function isHiddenChain(chain: Chain | undefined): boolean {
  return chain != null && (NON_PUBLIC_CHAINS as readonly Chain[]).includes(chain);
}

// --- Wallet Queries ----------------------------------------------------------

export async function getWallet(address: string, chain: Chain = DEFAULT_CHAIN): Promise<Wallet | null> {
  const { data, error } = await supabase
    .from('wallets')
    .select('*')
    .eq('chain', chain)
    .eq('address', address)
    .single();

  if (error && error.code === 'PGRST116') return null;
  if (error) throw error;
  return data as Wallet;
}

/**
 * Look up every wallet row matching `address` across ANY chain. Used by the
 * agent detail page when the URL doesn't pin a chain — Solana/Stellar can be
 * narrowed from address format but Celo and Arc share the EVM 0x…40hex format,
 * so a single EVM address can map to up to two rows (one per chain) which the
 * caller must disambiguate (UI selector, default rules). Returns rows ordered
 * by `chain` for deterministic UI rendering. Indexed by `idx_wallets_address`.
 */
export async function getWalletsByAddressAnyChain(address: string): Promise<Wallet[]> {
  const { data, error } = await supabase
    .from('wallets')
    .select('*')
    .eq('address', address)
    .order('chain', { ascending: true });

  if (error) throw error;
  return (data ?? []) as Wallet[];
}

export interface UpsertWalletOpts {
  /**
   * Most recent OBSERVED on-chain activity for this address, or null when the
   * caller observed none. Omit the key entirely to leave the stored value
   * untouched — a rescore that saw nothing new must not look like activity.
   */
  lastSeen?: string | null;
  providerScore?: number;
  consumerScore?: number | null;
  confidenceBadge?: ConfidenceBadge;
  autonomyScore?: number | null;
  autonomyLabel?: AutonomyLabel | null;
  // Denormalized Tier-2 metrics for Explore table filtering/sort.
  metricSuccessRate?: number | null;
  metricDiversity?: number | null;
  metricVolume?: number | null;
  metricAge?: number | null;
  metricCadence?: number | null;
}

export async function upsertWallet(
  address: string,
  score: number,
  trustTier: TrustTier,
  txCount: number,
  opts: UpsertWalletOpts = {},
  chain: Chain = DEFAULT_CHAIN,
): Promise<void> {
  // Back-compat: when Phase-F fields aren't supplied, mirror `score` into
  // `provider_score` and default the badge to 'declared'.
  const providerScore = opts.providerScore ?? score;
  const confidenceBadge: ConfidenceBadge = opts.confidenceBadge ?? 'declared';

  const row: Record<string, unknown> = {
    chain,
    address,
    score,
    provider_score: providerScore,
    confidence_badge: confidenceBadge,
    trust_tier: trustTier,
    tx_count: txCount,
    updated_at: new Date().toISOString(),
  };
  // `last_seen` is observed activity, never write time — see
  // docs/superpowers/specs/2026-09-13-observed-liveness.md. Only the caller
  // knows what it observed, so the column moves only when it says so.
  if ('lastSeen' in opts) row.last_seen = opts.lastSeen;
  if ('consumerScore' in opts) row.consumer_score = opts.consumerScore;
  if ('autonomyScore' in opts) row.autonomy_score = opts.autonomyScore;
  if ('autonomyLabel' in opts) row.autonomy_label = opts.autonomyLabel;
  if ('metricSuccessRate' in opts) row.metric_success_rate = opts.metricSuccessRate;
  if ('metricDiversity' in opts)   row.metric_diversity    = opts.metricDiversity;
  if ('metricVolume' in opts)      row.metric_volume       = opts.metricVolume;
  if ('metricAge' in opts)         row.metric_age          = opts.metricAge;
  if ('metricCadence' in opts)     row.metric_cadence      = opts.metricCadence;

  const { error } = await supabase
    .from('wallets')
    .upsert(row, { onConflict: 'chain,address' });

  if (error) throw error;
}

/**
 * Ensure wallet rows exist for FK-constrained inserts (transactions,
 * signal_events, bonds) WITHOUT touching existing rows.
 *
 * Insert-if-absent — ON CONFLICT DO NOTHING via `ignoreDuplicates` — is the
 * load-bearing part: ingest paths used to "ensure" with
 * `upsertWallet(addr, 0, 'Unrated', 0)`, whose ON CONFLICT DO UPDATE zeroed a
 * live wallet's score/tx_count on every webhook tick, dropping it out of
 * `explore_agents` (score > 0) until the next rescore — the 2026-08-02
 * totalAgents-regression alert. Rows carry ONLY the identity; every other
 * column comes from schema defaults on INSERT (score 0 / Unrated until the
 * scorer picks the wallet up) and is never written on conflict.
 */
export async function ensureWalletsExist(
  addresses: string[],
  chain: Chain = DEFAULT_CHAIN,
): Promise<void> {
  const unique = [...new Set(addresses)];
  if (unique.length === 0) return;

  await withTransientDbRetry(async () => {
    const { error } = await supabase
      .from('wallets')
      .upsert(
        unique.map((address) => ({ chain, address })),
        { onConflict: 'chain,address', ignoreDuplicates: true },
      );

    if (error) throw error;
  });
}

/**
 * The single-address `ensureWallet` dependency every chain indexer injects.
 *
 * Exists so there is exactly one implementation of "make sure this wallet row
 * is there" across all chains. Each indexer used to wire its own closure, and
 * when the 2026-08-02 score-clobber fix swept the call sites it migrated the
 * Solana and Stellar ones but missed arc-jobs, arc-transfers and celo-x402 —
 * those kept calling `upsertWallet(addr, 0, 'Unrated', 0)`, whose ON CONFLICT
 * DO UPDATE zeroes a live wallet's score on every ingest tick. A shared factory
 * removes the place that drift can hide.
 */
export function makeEnsureWallet(chain: Chain): (address: string) => Promise<void> {
  return async (address: string) => { await ensureWalletsExist([address], chain); };
}

/**
 * Batch counterpart of {@link makeEnsureWallet}, for indexer cores that already
 * hold the whole wallet set before writing.
 *
 * Both exist because the cores differ, not because the concern does: cores that
 * discover wallets one at a time take the single-address dep, while the Arc
 * indexers accumulate a Set across the whole run. Feeding that Set through the
 * single-address dep meant one round trip per wallet — a dense Arc transfer
 * window carries ~1,650 transfers, so ~3,300 sequential round trips, and two
 * windows exhausted a 2-minute run budget (2026-08-10).
 */
export function makeEnsureWallets(chain: Chain): (addresses: string[]) => Promise<void> {
  return async (addresses: string[]) => { await ensureWalletsExist(addresses, chain); };
}

/**
 * Postgres errors that mean "the server was busy, ask again" rather than "this
 * statement is wrong": query cancelled by statement_timeout, serialization
 * failure, deadlock victim. Everything else (FK violations, bad columns) is a
 * real bug and must surface on the first attempt.
 */
const TRANSIENT_PG_CODES = new Set(['57014', '40001', '40P01']);

/**
 * Transport failures, which never reach Postgres at all.
 *
 * `supabase-js` normalises a failed fetch into its own error object with an
 * EMPTY `code`, so a code-only classifier waves them through. On 2026-09-11
 * five consecutive `solana-transfers` chunks died that way — none on 57014 —
 * in a prelude that issues ~1,218 sequential requests. At that volume a
 * dropped socket is routine, and it is the same "ask again" class as a
 * cancelled statement.
 *
 * An ALLOWLIST, never a catch-all: a blank code with an unrecognised message
 * is an application error and must still surface on the first attempt, or a
 * real bug gets four chances to look like flakiness.
 */
const TRANSPORT_FAILURE_PATTERNS = [
  'fetch failed',
  'operation timed out',
  'socket connection was closed',
  'unable to connect',
  'econnreset',
  'econnrefused',
  'etimedout',
  'eai_again',
  'network error',
];

function isTransientDbError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && TRANSIENT_PG_CODES.has(code)) return true;
  // Only when Postgres did NOT answer — a real PG error always carries a code.
  if (typeof code === 'string' && code !== '') return false;
  const message = (err as { message?: unknown } | null)?.message;
  if (typeof message !== 'string') return false;
  const lower = message.toLowerCase();
  return TRANSPORT_FAILURE_PATTERNS.some((p) => lower.includes(p));
}

/**
 * Retry a DB statement that momentary contention cancelled.
 *
 * Only for statements that are safe to run twice — never a blanket wrapper.
 * Applied to the four statements on runIndexer's hot path, each idempotent for
 * its own reason: `ensureWalletsExist` / `insertTransactions` /
 * `insertSignalEvents` are ON CONFLICT DO NOTHING upserts, and
 * `getRecentTransactionsForWallet` is a read. 57014 cancels and rolls back the
 * whole statement, so a retry repeats it rather than resuming it, and the
 * returned counts stay true.
 *
 * The 2026-08-09 keep-fresh failure was a single 57014 on a 141-row upsert that
 * took down the entire out-of-process ingest floor; a floor built to survive
 * outages cannot exit 1 on one transient cancel. Hardening only that statement
 * left the rest of the same chain exposed: over the following week 6 of 30
 * scheduled runs died, every one on 57014, and none at the hardened site (5 in
 * `insertTransactions`, 1 in the per-wallet history read). A persistent stall
 * still throws after the budget, so a real regression continues to page.
 *
 * This buys headroom, it does not remove the cause: `transactions` is a ~1.06M
 * row append-only table whose insert path contends with the Helius webhook. The
 * durable fix is DB-side (autovacuum insert-scale-factor + index bloat, the
 * 2026-08-10 stats-index shape), not more retries.
 */
export function withTransientDbRetry<T>(fn: () => Promise<T>, opts: RetryOpts = {}): Promise<T> {
  const retries = opts.retries ?? 3;
  return withRetry(fn, isTransientDbError, {
    baseMs: 1000,
    ...opts,
    retries,
    onRetry: (err, attempt, delayMs) =>
      console.warn(
        `[db] transient ${(err as { code?: string }).code} — retry ${attempt}/${retries} in ${Math.round(delayMs)}ms`,
      ),
  });
}

export interface LeaderboardFilters {
  status?: LivenessStatus;
  tier?: TrustTier;
  chain?: Chain;
}

/**
 * A row of the `explore_agents` view: the `wallets` projection plus the
 * view-only registry agentId column for Robinhood Chain (registry-only, so it
 * has no `wallets.*_agent_id` column).
 */
export type ExploreWallet = Wallet & { robinhood_agent_id?: number | null };

export interface LeaderboardPage {
  wallets: ExploreWallet[];
  total: number;
}

/** The subset of the PostgREST builder a liveness filter needs. */
interface LivenessFilterable {
  gte(column: string, value: string): this;
  lt(column: string, value: string): this;
  is(column: string, value: null): this;
}

/**
 * Translate a `LivenessStatus` into `last_seen` predicates. One definition for
 * all three agent-list paths (leaderboard, explore-wallets, explore-view) —
 * they used to carry three copies of this switch, which is how those lists
 * drift apart.
 *
 * `last_seen` is the last OBSERVED activity and is NULL when there was none.
 * SQL comparisons never match NULL, so the four dated buckets exclude
 * unobserved rows for free; `Unobserved` is the explicit `IS NULL` bucket.
 * See docs/superpowers/specs/2026-09-13-observed-liveness.md.
 */
function applyLivenessFilter<Q extends LivenessFilterable>(q: Q, status: LivenessStatus): Q {
  const now = Date.now();
  const iso = (hoursAgo: number) => new Date(now - hoursAgo * 3600_000).toISOString();
  switch (status) {
    case 'Active':     return q.gte('last_seen', iso(24));
    case 'Recent':     return q.lt('last_seen', iso(24)).gte('last_seen', iso(7 * 24));
    case 'Dormant':    return q.lt('last_seen', iso(7 * 24)).gte('last_seen', iso(90 * 24));
    case 'Inactive':   return q.lt('last_seen', iso(90 * 24));
    case 'Unobserved': return q.is('last_seen', null);
  }
}

export async function getLeaderboard(
  limit = 25,
  offset = 0,
  filters: LeaderboardFilters = {},
  opts: { withCount?: boolean } = {},
): Promise<LeaderboardPage> {
  if (isHiddenChain(filters.chain)) return { wallets: [], total: 0 };
  // count: 'exact' over 86k+ wallets is the slow path. Skip when caller doesn't
  // need the total (e.g. homepage cache, where only the page rows are used).
  // Arc mainnet and registry-only Robinhood Chain have no score-bearing
  // `wallets` population; their agents live in the unified view.
  if (filters.chain === 'arc-mainnet' || filters.chain === 'robinhood') {
    return getUnifiedAgentsPage(limit, offset, { chain: filters.chain, status: filters.status,
      tiers: filters.tier ? [filters.tier] : undefined }, { field: 'provider_score', direction: 'desc' });
  }
  const withCount = opts.withCount ?? true;
  let q = publicChainsOnly(supabase
    .from('wallets')
    .select('*', withCount ? { count: 'exact' } : {})
    .gt('score', 0));

  if (filters.chain) q = q.eq('chain', filters.chain);

  if (filters.tier) q = q.eq('trust_tier', filters.tier);

  if (filters.status) q = applyLivenessFilter(q, filters.status);

  const { data, error, count } = await q
    // `rank_score`, not `score` — the raw score mixes signal tiers, and the
    // Tier-3 declared checklist outranks observed behavior on it. See
    // RANK_ORDER_COLUMN and the spec it points at.
    .order(RANK_ORDER_COLUMN, { ascending: false })
    // Weighting creates large exact ties (every declared 100 collapses to 70).
    // Without a deterministic tie-break, offset pagination inside a tie block
    // can repeat or skip rows between "load more" pages.
    .order('address', { ascending: true })
    .range(offset, offset + limit - 1);

  if (error) throw error;
  return { wallets: (data ?? []) as Wallet[], total: count ?? 0 };
}

// --- Agents Explorer ---------------------------------------------------------
//
// Powers the /explore Agents tab. Richer than getLeaderboard — filters +
// multi-field sort + pagination on denormalized Tier-2 metrics. All sortable
// columns are indexed (see schema.ts) so large-fleet queries stay cheap.

/**
 * Evidence-weighted ranking key. Every Karma-ordered list sorts on this
 * generated column instead of the raw score.
 *
 * The raw `score` mixes signal tiers on one 0-100 scale: Tier-3 declared
 * metadata quality (a deterministic registration checklist with NO activity
 * input) reaches 100 with zero observed behavior, while the behavioral score
 * tops out around 80. Sorting on it ranked declarations above evidence — the
 * "All chains" leaderboard opened with a block of 0-tx Celo/Arc agents.
 * `rank_score` = score × 0.7 for declared-only rows; the weight lives in SQL
 * (drizzle/0017_evidence_weighted_rank.sql + src/db/sql/explore-agents-view.sql).
 *
 */
const RANK_ORDER_COLUMN = 'rank_score';

export type AgentSortField =
  | 'provider_score' | 'consumer_score' | 'tx_count' | 'last_seen'
  | 'autonomy_score' | 'metric_cadence' | 'metric_success_rate'
  | 'metric_diversity' | 'metric_volume' | 'metric_age';

/**
 * Karma-column sorts (either direction) rank on the weighted key; every other
 * sortable column — tx_count, last_seen, autonomy, Tier-2 metrics — stays
 * literal, because weighting only makes sense for the score itself.
 */
function rankingOrderColumn(field: AgentSortField): string {
  return field === 'provider_score' ? RANK_ORDER_COLUMN : field;
}

export interface AgentsExploreFilters {
  tiers?: TrustTier[];
  confidenceBadges?: ConfidenceBadge[];
  autonomyLabels?: AutonomyLabel[];
  status?: LivenessStatus;
  claimed?: boolean;
  chain?: Chain;            // restrict to a single chain; omitted = all chains
  minProviderScore?: number;
  minCadence?: number;
  minDiversity?: number;
  minSuccessRate?: number;
  search?: string;          // substring match on address/display_name
}

export interface AgentsExploreSort {
  field: AgentSortField;
  direction: 'asc' | 'desc';
}

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

/**
 * All and registry-chain leaderboard pages — query the `explore_agents` view, which
 * unions Solana `wallets` (score-gated) with the Celo/Arc/Stellar registry
 * mirror (per-agent). This is what makes the unfiltered explore count include
 * the real 8004 agent population instead of the handful of owner rows. The view
 * bakes in the wallets-side score>0 gate, so no extra gate is applied here.
 */
async function getUnifiedAgentsPage(
  limit: number,
  offset: number,
  filters: AgentsExploreFilters,
  sort: AgentsExploreSort,
  view: 'explore_agents' | 'stellar_testnet_agents' = 'explore_agents',
): Promise<LeaderboardPage> {
  let q = supabase.from(view).select('*', { count: 'exact' });
  if (filters.chain) q = q.eq('chain', filters.chain);

  if (filters.tiers?.length) q = q.in('trust_tier', filters.tiers);
  if (filters.confidenceBadges?.length) q = q.in('confidence_badge', filters.confidenceBadges);
  if (filters.autonomyLabels?.length) q = q.in('autonomy_label', filters.autonomyLabels);
  if (filters.claimed != null) q = q.eq('claimed', filters.claimed);
  if (filters.minProviderScore != null) q = q.gte('provider_score', filters.minProviderScore);
  if (filters.minCadence != null) q = q.gte('metric_cadence', filters.minCadence);
  if (filters.minDiversity != null) q = q.gte('metric_diversity', filters.minDiversity);
  if (filters.minSuccessRate != null) q = q.gte('metric_success_rate', filters.minSuccessRate);

  if (filters.status) q = applyLivenessFilter(q, filters.status);

  if (filters.search) {
    const term = escapeSearchTerm(filters.search);
    if (term) q = q.or(`address.ilike.%${term}%,display_name.ilike.%${term}%,registry_owner.ilike.%${term}%`);
  }

  const { data, error, count } = await q
    .order(rankingOrderColumn(sort.field), { ascending: sort.direction === 'asc', nullsFirst: false })
    .order('chain', { ascending: true })
    .order('address', { ascending: true })
    .order('celo_agent_id', { ascending: true })
    .order('arc_agent_id', { ascending: true })
    .order('stellar_agent_id', { ascending: true })
    .order('robinhood_agent_id', { ascending: true })
    .range(offset, offset + limit - 1);

  if (error) throw error;
  return { wallets: (data ?? []) as Wallet[], total: count ?? 0 };
}

export async function getAgents(
  limit = 25,
  offset = 0,
  filters: AgentsExploreFilters = {},
  sort: AgentsExploreSort = { field: 'provider_score', direction: 'desc' },
): Promise<LeaderboardPage> {
  if (filters.chain === 'arc') return { wallets: [], total: 0 };
  // API-only testnet agents have their own view; the public view never unions them.
  if (isApiOnlyChain(filters.chain)) return getUnifiedAgentsPage(limit, offset, filters, sort, 'stellar_testnet_agents');
  // The view keeps registry agentIds distinct and joins chain-scoped wallet
  // measurements before filtering, sorting and pagination. Arc mainnet retains
  // its transfer-derived score semantics; Celo/Stellar keep declared scores.
  if (filters.chain === 'arc-mainnet') return getUnifiedAgentsPage(limit, offset, filters, sort);
  // Claims on Celo/Stellar live in wallets, outside the registry population.
  // Preserve that explicit claimed=true path, including newly claimed score=0
  // wallets; all other registry and All queries share the canonical view.
  if ((filters.chain == null || isRegistryMirrorChain(filters.chain)) && filters.claimed !== true) {
    return getUnifiedAgentsPage(limit, offset, filters, sort);
  }

  // Score > 0 gate matches getLeaderboard semantics. Previously this was
  // tx_count > 0 which excluded Celo/Stellar/Arc rows whose only signal is
  // Tier-3 metadata_quality (no indexed transactions). Solana rows with
  // tx_count > 0 always carry score > 0, so this doesn't regress them.
  let q = supabase
    .from('wallets')
    .select('*', { count: 'exact' });
  q = publicChainsOnly(q);

  // The score>0 gate hides untracked/noise wallets from the default population.
  // When the caller explicitly filters for claimed agents, drop it: a freshly
  // claimed agent is inserted score:0 until the scorer runs, and its owner still
  // expects it under the claimed filter.
  if (filters.claimed !== true) q = q.gt('score', 0);

  if (filters.chain) q = q.eq('chain', filters.chain);
  if (filters.tiers?.length) q = q.in('trust_tier', filters.tiers);
  if (filters.confidenceBadges?.length) q = q.in('confidence_badge', filters.confidenceBadges);
  if (filters.autonomyLabels?.length) q = q.in('autonomy_label', filters.autonomyLabels);
  if (filters.claimed != null) q = q.eq('claimed', filters.claimed);
  if (filters.minProviderScore != null) q = q.gte('provider_score', filters.minProviderScore);
  if (filters.minCadence != null) q = q.gte('metric_cadence', filters.minCadence);
  if (filters.minDiversity != null) q = q.gte('metric_diversity', filters.minDiversity);
  if (filters.minSuccessRate != null) q = q.gte('metric_success_rate', filters.minSuccessRate);

  if (filters.status) q = applyLivenessFilter(q, filters.status);

  if (filters.search) {
    // escapeSearchTerm also strips commas/parens that would otherwise break the
    // PostgREST .or() grammar (the old `[%_]`-only strip left that gap open).
    const term = escapeSearchTerm(filters.search);
    if (term) q = q.or(`address.ilike.%${term}%,display_name.ilike.%${term}%`);
  }

  // Sort with a stable tiebreaker on address so pagination is deterministic.
  const { data, error, count } = await q
    .order(rankingOrderColumn(sort.field), { ascending: sort.direction === 'asc', nullsFirst: false })
    .order('address', { ascending: true })
    .range(offset, offset + limit - 1);

  if (error) throw error;
  return { wallets: (data ?? []) as Wallet[], total: count ?? 0 };
}

// --- Wallet Search (address OR name) -----------------------------------------

/**
 * Escape a user-supplied search term for safe interpolation into a PostgREST
 * `.or()` ilike filter. The or-filter grammar treats `,` as a condition
 * separator and `(` `)` as grouping; `%` `_` are ilike wildcards. We replace
 * all of them with spaces so the term is matched as a literal substring and a
 * crafted query (e.g. `a,address.ilike.*`) cannot inject extra filter
 * conditions. Returns a collapsed, trimmed string ('' when nothing usable).
 */
export function escapeSearchTerm(raw: string): string {
  return raw.replace(/[%_(),*]/g, ' ').replace(/\s+/g, ' ').trim();
}

// The wallets-table column that carries a chain's ERC-8004 agentId. Single
// source of truth so the search filter and the (chain, agentId) resolver can't
// drift. Solana isn't ERC-8004 and has no agentId column → absent from the map.
type AgentIdColumn = 'celo_agent_id' | 'arc_agent_id' | 'stellar_agent_id';
const AGENT_ID_COLUMN: Partial<Record<Chain, AgentIdColumn>> = {
  celo: 'celo_agent_id',
  arc: 'arc_agent_id',
  stellar: 'stellar_agent_id',
};
const ALL_AGENT_ID_COLUMNS = Object.values(AGENT_ID_COLUMN) as AgentIdColumn[];
// wallets.*_agent_id are int32; a query outside that range can't match any row,
// so we skip the eq clause rather than send a literal the DB would reject.
const MAX_INT32 = 2147483647;
function agentIdColumn(chain: Chain): AgentIdColumn | null {
  return AGENT_ID_COLUMN[chain] ?? null;
}

export interface WalletSearchRow {
  address: string;
  chain: Chain;
  displayName: string | null;
  score: number;
  trustTier: TrustTier;
  txCount: number;
  /** ERC-8004 agentId on this row's chain, when materialized. null for Solana
   *  and for EVM/Stellar agents not yet bound to an id. Lets callers render the
   *  id and build a precise /agent link. */
  agentId: number | null;
}

/**
 * Search wallets by address OR display_name substring (case-insensitive). A
 * purely-numeric query additionally matches an exact ERC-8004 agentId across the
 * per-chain agentId columns, so typing `9058` surfaces Celo agent #9058. Also
 * matches ERC-8004 registry agents by registration name / agentId via the
 * `explore_agents` view. Exact-id hits rank first, then name hits, then address
 * substring hits; score breaks ties within each group. Returns the chain + matched agentId so callers can render
 * a chain badge and build a chain-aware /agent link. Powers the homepage search
 * box and the MCP `search_agents` tool — one place for the escaping + name logic.
 */
export async function searchWallets(query: string, limit = 8): Promise<WalletSearchRow[]> {
  const term = escapeSearchTerm(query);
  if (term.length < 3) return [];

  // Numeric query → also match an exact agentId. Sub-3-char ids stay resolver-only
  // (GET /api/v2/agent/[chain]/[id]); search keeps the 3-char floor to avoid noisy
  // substring scans.
  const asId = /^\d+$/.test(term) ? Number(term) : NaN;
  const idClauses =
    Number.isSafeInteger(asId) && asId >= 0 && asId <= MAX_INT32
      ? ALL_AGENT_ID_COLUMNS.map((c) => `${c}.eq.${asId}`)
      : [];
  const orFilter = [
    `address.ilike.%${term}%`,
    `display_name.ilike.%${term}%`,
    ...idClauses,
  ].join(',');

  // Robinhood ids exist only in the view (registry-only chain, no `wallets` column).
  const registryIdClauses = idClauses.length ? [...idClauses, `robinhood_agent_id.eq.${asId}`] : [];

  const cap = Math.max(1, Math.min(50, limit));
  const columns = 'address, chain, display_name, score, trust_tier, tx_count, celo_agent_id, arc_agent_id, stellar_agent_id';
  const registryColumns = `${columns}, robinhood_agent_id`;

  // `wallets` names only claimed/curated rows; every ERC-8004 registry agent's
  // registration name lives in `explore_agents` (same address + score the
  // Explore page shows). Solana's half of the view IS `wallets`, so skip it.
  const [walletsRes, registryRes] = await Promise.all([
    publicChainsOnly(supabase.from('wallets').select(columns))
      .or(orFilter)
      .order('score', { ascending: false })
      .limit(cap),
    publicChainsOnly(supabase.from('explore_agents').select(registryColumns))
      .neq('chain', 'solana')
      .or([`display_name.ilike.%${term}%`, ...registryIdClauses].join(','))
      .order('score', { ascending: false })
      .limit(cap),
  ]);
  if (walletsRes.error) throw walletsRes.error;
  if (registryRes.error) throw registryRes.error;

  type Row = {
    address: string; chain: Chain; display_name: string | null;
    score: number; trust_tier: TrustTier; tx_count: number;
    celo_agent_id: number | null; arc_agent_id: number | null; stellar_agent_id: number | null;
    robinhood_agent_id?: number | null;
  };
  const toResult = (w: Row): WalletSearchRow => {
    // The view projects arc-mainnet ids into arc_agent_id and robinhood ids into
    // robinhood_agent_id; `wallets` has neither, so those come from the row helper.
    const col = agentIdColumn(w.chain);
    const registryId = registryRowAgentId(w);
    return {
      address: w.address,
      chain: w.chain,
      displayName: w.display_name,
      score: Number(w.score),
      trustTier: w.trust_tier,
      txCount: w.tx_count,
      agentId: registryId !== undefined ? registryId : col ? (w[col] ?? null) : null,
    };
  };

  // `wallets` first so a duplicate keeps its real activity (tx_count).
  const seen = new Set<string>();
  const merged: WalletSearchRow[] = [];
  for (const w of [...(walletsRes.data ?? []), ...(registryRes.data ?? [])] as Row[]) {
    const r = toResult(w);
    const key = `${r.chain}:${r.address.toLowerCase()}:${r.agentId ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(r);
  }

  // A name or id hit is what the user typed for; an address that merely
  // contains the characters is noise. Each relevance group ranks by score.
  // An exact agentId outranks a name hit, which outranks everything else.
  const needle = term.toLowerCase();
  const relevance = (r: WalletSearchRow) =>
    r.agentId != null && r.agentId === asId ? 2 : r.displayName?.toLowerCase().includes(needle) ? 1 : 0;
  return merged
    .sort((a, b) => relevance(b) - relevance(a) || b.score - a.score)
    .slice(0, cap);
}

/**
 * Resolve a single wallet by its ERC-8004 agentId on one chain. Powers the
 * GET /api/v2/agent/[chain]/[id] deep-link / SDK resolver. Returns null (not an
 * error) for Solana (no agentId), out-of-range ids, and unknown ids. The
 * agentId columns aren't UNIQUE (an owner may rotate ids), so we take the
 * highest-scored match deterministically rather than risk a multi-row throw.
 */
export async function getWalletByAgentId(chain: Chain, agentId: number): Promise<Wallet | null> {
  if (chain === 'arc-mainnet' || chain === 'robinhood' || isApiOnlyChain(chain)) {
    if (!Number.isSafeInteger(agentId) || agentId < 0 || agentId > MAX_INT32) return null;
    // Registry identity is per agentId in the view (owner-collapsed `wallets`
    // rows can't carry it). Testnet projects its id into stellar_agent_id;
    // registry-only Robinhood has its own view column.
    const [view, col] = chain === 'arc-mainnet'
      ? ['explore_agents', 'arc_agent_id'] as const
      : chain === 'robinhood'
        ? ['explore_agents', 'robinhood_agent_id'] as const
        : ['stellar_testnet_agents', 'stellar_agent_id'] as const;
    const { data, error } = await supabase.from(view).select('*')
      .eq('chain', chain).eq(col, agentId).limit(1);
    if (error) throw error;
    return ((data ?? [])[0] as Wallet) ?? null;
  }
  const col = agentIdColumn(chain);
  if (!col || !Number.isInteger(agentId) || agentId < 0 || agentId > MAX_INT32) return null;

  const { data, error } = await supabase
    .from('wallets')
    .select('*')
    .eq('chain', chain)
    .eq(col, agentId)
    .order('score', { ascending: false })
    .limit(1);

  if (error) throw error;
  return ((data ?? [])[0] as Wallet) ?? null;
}

// --- ERC-8004 Rater Resolution -----------------------------------------------
//
// A ReputationRegistry feedback record's `client` is just an address. When AK
// already knows that address — as a claimed wallet or an indexed registry agent
// — the feedback list surfaces its name + a link to its AK profile instead of a
// bare hex string. Resolution is best-effort and additive: an unresolved rater
// stays a plain address.

export interface RaterInfo {
  /** Display name: claimed wallet name preferred, else registry registration name. */
  name: string | null;
  /**
   * The rater's own agent_id on this chain, when it is itself a registered agent
   * (matched by agent_wallet, which is 1:1 with an agent_id). Lets the caller
   * build a precise /agent link. null when only a claimed-wallet match exists.
   */
  agentId: number | null;
}

/**
 * Resolve ERC-8004 feedback rater addresses to a name + agent_id for one EVM
 * chain. Two best-effort lookups, merged into one Map:
 *   - `erc8004_agents`: a rater that is itself a registered agent, matched by
 *     agent_wallet (1:1 → a precise agent_id + its registration name). Owner
 *     matches are intentionally NOT resolved — one owner controls many agents,
 *     so an owner address can't map to a single profile without misattribution.
 *   - `wallets`: a claimed rater carries a curated display_name, which takes
 *     precedence over the on-chain registration name.
 * Only addresses we can attach a name OR an agent_id to enter the Map; a bare
 * `wallets` row with no display_name adds no signal and is skipped. Addresses
 * are lowercased to match the stored (lowercase) EVM convention, and the Map is
 * keyed by the lowercased address. Absent key = unknown rater.
 */
export async function resolveRaters(
  addresses: string[],
  chain: 'celo' | 'arc' | 'arc-mainnet' | 'robinhood',
): Promise<Map<string, RaterInfo>> {
  const out = new Map<string, RaterInfo>();
  const unique = [...new Set(addresses.map((a) => a.toLowerCase()))];
  if (unique.length === 0) return out;

  // Chunk to stay under Kong's ~8KB URI cap on .in() filters (ADDRESS_IN_CHUNK).
  // The chunks are independent, so they go out together — a heavily-rated agent
  // (700 raters = 7 chunks) was paying ~7 sequential round-trips before this,
  // which is the single slowest read on an EVM profile.
  const chunks: string[][] = [];
  for (let i = 0; i < unique.length; i += ADDRESS_IN_CHUNK) {
    chunks.push(unique.slice(i, i + ADDRESS_IN_CHUNK));
  }

  const pages = await Promise.all(
    chunks.map((chunk) =>
      Promise.all([
        supabase
          .from('erc8004_agents')
          .select('agent_id, agent_wallet, registration')
          .eq('chain', chain)
          .in('agent_wallet', chunk),
        supabase
          .from('wallets')
          .select('address, display_name')
          .eq('chain', chain)
          .in('address', chunk),
      ]),
    ),
  );

  for (const [agentsRes, walletsRes] of pages) {
    if (agentsRes.error) throw agentsRes.error;
    if (walletsRes.error) throw walletsRes.error;

    // Registry first (always carries an agent_id); a curated wallet name layers
    // on top below without dropping the agent_id.
    for (const row of (agentsRes.data ?? []) as Array<{
      agent_id: number; agent_wallet: string | null; registration: { name?: string } | null;
    }>) {
      const addr = row.agent_wallet?.toLowerCase();
      if (!addr) continue;
      out.set(addr, { name: row.registration?.name ?? null, agentId: Number(row.agent_id) });
    }
    for (const row of (walletsRes.data ?? []) as Array<{ address: string; display_name: string | null }>) {
      if (!row.display_name) continue; // only a curated name adds signal
      const addr = row.address.toLowerCase();
      out.set(addr, { name: row.display_name, agentId: out.get(addr)?.agentId ?? null });
    }
  }

  return out;
}

// --- Agent Claiming ----------------------------------------------------------

export async function claimWallet(
  address: string,
  displayName: string,
  description: string | null,
  website: string | null,
  category: string | null,
  tempoAddress: string | null = null,
  chain: Chain = DEFAULT_CHAIN,
  /**
   * Off-chain proof of ownership (signature + signed challenge). Persisted so
   * the agent page can render a re-verifiable receipt. Spread conditionally:
   * a proof-less claim (seed scripts, legacy callers) must NEVER overwrite an
   * existing stored proof with null.
   */
  proof: { signature: string; message: string } | null = null,
  /**
   * User-supplied logo URL (http(s)). Null-safe like `proof`: a blank claim form
   * must NEVER wipe a logo the registry mirror previously denormalized into
   * image_url. The edit route uses `updateClaimedAgentMetadata` for the
   * full-replace path that CAN clear it.
   */
  imageUrl: string | null = null,
): Promise<void> {
  const proofFields = proof
    ? { claim_signature: proof.signature, claim_message: proof.message }
    : {};
  const imageFields = imageUrl ? { image_url: imageUrl } : {};

  // Ensure the wallet row exists (upsert with minimal data if not). Lookup is
  // chain-scoped so a Stellar claim never matches a Solana row under the same
  // string and vice-versa — (chain,address) is the composite PK.
  const existing = await getWallet(address, chain);
  if (!existing) {
    const { error: insertErr } = await supabase
      .from('wallets')
      .insert({
        chain,
        address,
        score: 0,
        trust_tier: 'Unrated',
        tx_count: 0,
        claimed: true,
        display_name: displayName,
        description,
        website,
        category,
        tempo_address: tempoAddress,
        ...proofFields,
        ...imageFields,
        claimed_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
    if (insertErr) throw insertErr;
    return;
  }

  const { error } = await supabase
    .from('wallets')
    .update({
      chain,
      claimed: true,
      display_name: displayName,
      description,
      website,
      category,
      tempo_address: tempoAddress,
      ...proofFields,
      ...imageFields,
      claimed_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq('chain', chain)
    .eq('address', address);

  if (error) throw error;
}

/**
 * Attach an off-chain ownership proof (signature + signed challenge) to an
 * EXISTING wallet row WITHOUT touching identity metadata. Backs the
 * prove-ownership upgrade for already-claimed agents whose original claim-time
 * signature was never retained. Marks claimed=true defensively and stamps
 * claimed_at only if it was never set. Chain-scoped on the composite PK.
 *
 * Returns false when no row matched (nothing to attach the proof to).
 */
export async function setClaimProof(
  address: string,
  chain: Chain,
  proof: { signature: string; message: string },
): Promise<boolean> {
  const existing = await getWallet(address, chain);
  if (!existing) return false;

  const { error } = await supabase
    .from('wallets')
    .update({
      claimed: true,
      claim_signature: proof.signature,
      claim_message: proof.message,
      claimed_at: existing.claimed_at ?? new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq('chain', chain)
    .eq('address', address);

  if (error) throw error;
  return true;
}

/**
 * Full-replace update of an ALREADY-CLAIMED agent's identity metadata, backing
 * the /api/agent/edit route. Distinct from `claimWallet` (an upsert that flips
 * claimed=true, stamps claimed_at, and carries the Solana claim's
 * succession/scan side-effects) — this is UPDATE-only on an existing CLAIMED
 * row and touches ONLY the editable fields.
 *
 * Full-replace, not null-safe: a field passed as `null` CLEARS it (the form is
 * pre-filled with current values, so a blank field is an explicit clear). Empty
 * logo input must reach here as `null`, never `''` — see `validateImageUrl`.
 * `tempoAddress` is the one exception: `undefined` leaves it unchanged (the
 * non-Solana edit forms omit the field entirely).
 *
 * Deliberately does NOT write claim_signature / claim_message: the edit
 * signature is operation-scoped ("Edit wallet …") and must never be persisted to
 * the publicly-displayed claim receipt, or it would become a replayable
 * edit-authorizer. Refreshing the claim proof is the dedicated /api/agent/prove
 * route's job. Also never touches claimed / claimed_at / score / succession /
 * scan state.
 *
 * Returns a discriminated result so the route can distinguish 404 (no row) from
 * 409 (row exists but isn't claimed — claim it first).
 */
export async function updateClaimedAgentMetadata(
  address: string,
  chain: Chain,
  fields: {
    displayName: string;
    description: string | null;
    website: string | null;
    category: string | null;
    imageUrl: string | null;
    /** undefined → leave tempo_address unchanged (non-Solana forms omit it). */
    tempoAddress?: string | null;
  },
): Promise<{ ok: true } | { ok: false; reason: 'not_found' | 'not_claimed' }> {
  const existing = await getWallet(address, chain);
  if (!existing) return { ok: false, reason: 'not_found' };
  if (!existing.claimed) return { ok: false, reason: 'not_claimed' };

  const tempoFields =
    fields.tempoAddress !== undefined ? { tempo_address: fields.tempoAddress } : {};

  const { error } = await supabase
    .from('wallets')
    .update({
      display_name: fields.displayName,
      description: fields.description,
      website: fields.website,
      category: fields.category,
      image_url: fields.imageUrl,
      ...tempoFields,
      updated_at: new Date().toISOString(),
    })
    .eq('chain', chain)
    .eq('address', address);

  if (error) throw error;
  return { ok: true };
}

/**
 * Set or clear the declared Tempo (MPP) address on a wallet row. Used both by
 * the claim form and by the manifest resolver when an `agentkarma.json` declares
 * a tempoAddress. Tier 3 declared-only — never affects Karma.
 */
export async function setWalletTempoAddress(
  address: string,
  tempoAddress: string | null,
  chain: Chain = DEFAULT_CHAIN,
): Promise<void> {
  const { error } = await supabase
    .from('wallets')
    .update({ tempo_address: tempoAddress, updated_at: new Date().toISOString() })
    .eq('chain', chain)
    .eq('address', address);
  if (error) throw error;
}

// --- Stellar ERC-8004 agentId (single definition; consumed by U3 publish/read
// and U4 claim) -----------------------------------------------------------------
//
// stellar_agent_id is the u32 agentId minted on Stellar's IdentityRegistry
// (trionlabs/stellar-8004). NULL until the agent claims/registers (U4). The
// publish path (U3) is identity-gated on this — no agentId, no on-chain feedback.

/**
 * Read the Stellar ERC-8004 agentId bound to a wallet. Returns null when the
 * wallet row is absent or the column is unset. Scoped to chain='stellar' since
 * the column only carries meaning on that chain.
 */
export async function getStellarAgentId(address: string): Promise<number | null> {
  const { data, error } = await supabase
    .from('wallets')
    .select('stellar_agent_id')
    .eq('chain', 'stellar')
    .eq('address', address)
    .maybeSingle();

  if (error && error.code !== 'PGRST116') throw error;
  if (!data) return null;
  const id = (data as { stellar_agent_id: number | null }).stellar_agent_id;
  return id ?? null;
}

/**
 * Persist the Stellar ERC-8004 agentId on the wallet row after a successful
 * register_with_uri mint (U4). Chain-scoped to 'stellar' — never touches the
 * Solana/Celo rows that may share the address string.
 */
export async function setStellarAgentId(address: string, agentId: number): Promise<void> {
  const { error } = await supabase
    .from('wallets')
    .update({ stellar_agent_id: agentId, updated_at: new Date().toISOString() })
    .eq('chain', 'stellar')
    .eq('address', address);
  if (error) throw error;
}

// --- Transaction Queries -----------------------------------------------------

/**
 * Normalize a counterparty before persistence: empty strings and self-payments
 * (counterparty === the scored wallet) collapse to null, so they never create a
 * phantom counterparty bucket that inflates loyalty / diversity. Applied once at
 * the insert boundary, uniformly across ALL chains (Solana/Celo/Arc/Stellar).
 */
export function normalizeCounterparty(
  counterparty: string | null | undefined,
  walletAddress: string,
): string | null {
  if (!counterparty) return null;
  if (counterparty === walletAddress) return null;
  return counterparty;
}

/** Exact decimal strings avoid rounding mainnet's 18-decimal native transfers. */
export type TransactionInsert = Omit<Transaction, 'id' | 'amount'> & { amount: number | string };

export async function insertTransaction(
  tx: TransactionInsert,
): Promise<void> {
  const { error } = await supabase
    .from('transactions')
    .upsert({
      chain: tx.chain,
      wallet_address: tx.wallet_address,
      facilitator: tx.facilitator,
      counterparty: normalizeCounterparty(tx.counterparty, tx.wallet_address),
      amount: tx.amount,
      timestamp: typeof tx.timestamp === 'string' ? tx.timestamp : new Date(tx.timestamp).toISOString(),
      success: tx.success,
      tx_signature: tx.tx_signature,
    }, { onConflict: 'chain,tx_signature', ignoreDuplicates: true });

  if (error) throw error;
}

export interface InsertedTransactions {
  /** Rows actually written. Duplicates are not counted; see below. */
  count: number;
  /** Distinct `wallet_address` of those rows — the wallets whose score moved. */
  wallets: string[];
}

/**
 * Insert receipts, reporting WHICH wallets received one.
 *
 * `ignoreDuplicates` makes PostgREST emit `ON CONFLICT DO NOTHING … RETURNING`,
 * so the returned rows are exactly the rows inserted — conflicting ones come
 * back empty. That is not an assumption: run 35467107060 logged
 * `Inserted 10/1138`, i.e. 1,138 rows sent and 10 returned. The wallet set is
 * therefore free, and the caller no longer has to treat every FETCHED
 * transaction as a wallet that needs rescoring.
 *
 * Retried: `ignoreDuplicates` makes the statement idempotent, and 57014 cancels
 * + rolls the whole statement back, so a retry re-inserts the same rows rather
 * than a remainder — the returned count stays true. See the withTransientDbRetry
 * header for why the ingest hot path needs this.
 */
export async function insertTransactionsReturningWallets(
  txs: TransactionInsert[],
): Promise<InsertedTransactions> {
  if (txs.length === 0) return { count: 0, wallets: [] };

  const rows = txs.map((tx) => ({
    chain: tx.chain,
    wallet_address: tx.wallet_address,
    facilitator: tx.facilitator,
    counterparty: normalizeCounterparty(tx.counterparty, tx.wallet_address),
    amount: tx.amount,
    timestamp: typeof tx.timestamp === 'string' ? tx.timestamp : new Date(tx.timestamp).toISOString(),
    success: tx.success,
    tx_signature: tx.tx_signature,
    ...(tx.tx_hash != null ? { tx_hash: tx.tx_hash } : {}),
  }));

  return withTransientDbRetry(async () => {
    const { data, error } = await supabase
      .from('transactions')
      .upsert(rows, { onConflict: 'chain,tx_signature', ignoreDuplicates: true })
      .select('id, wallet_address');

    if (error) throw error;
    const inserted = (data ?? []) as { wallet_address?: string }[];
    const wallets = [...new Set(
      inserted.map((row) => row.wallet_address).filter((a): a is string => Boolean(a)),
    )];
    return { count: inserted.length, wallets };
  });
}

/**
 * Insert receipts, returning how many landed.
 *
 * Kept as the shared contract every chain indexer is typed against
 * (`arc-jobs.ts`, `celo-x402.ts`, `stellar-*`, `solana-transfers`, and their
 * test doubles). Only the Solana payments indexer needs the wallet set, so it
 * calls `insertTransactionsReturningWallets` rather than widening this one.
 */
export async function insertTransactions(
  txs: TransactionInsert[],
): Promise<number> {
  return (await insertTransactionsReturningWallets(txs)).count;
}

export async function getTransactions(
  walletAddress: string,
  limit = 50,
  offset = 0,
  chain: Chain = DEFAULT_CHAIN,
): Promise<Transaction[]> {
  const { data, error } = await supabase
    .from('transactions')
    .select('*')
    .eq('chain', chain)
    .eq('wallet_address', walletAddress)
    .order('timestamp', { ascending: false })
    .range(offset, offset + limit - 1);

  if (error) throw error;
  return (data ?? []) as Transaction[];
}

// --- Received payments (API-only chains) -------------------------------

export type PaymentDirection = 'received' | 'sent';
/** `?direction=` values accepted by the payments route; `all` = both directions. */
export type PaymentDirectionFilter = PaymentDirection | 'all';

/**
 * One USDC payment leg of a registry agent, as served by
 * /api/v2/agent/[chain]/[id]/payments: inbound (`from` is the payer) or, for
 * `direction: 'sent'`, paid by the agent's own address (`to` is the payee).
 */
export interface AgentPayment {
  /** 'received' = paid to the agent's address; 'sent' = paid by it. */
  direction: PaymentDirection;
  /** Payee account (`transactions.counterparty`). */
  to: string;
  /** Stable unique row id, "<operationId>:<transferIndex>" (one tx may carry several payments). */
  id: string;
  /** On-chain transaction hash; shared by every payment leg of that transaction. */
  txHash: string;
  /** Payer account (`transactions.wallet_address`). */
  from: string;
  /** USDC in whole units, fixed 7 decimals (Stellar's USDC precision), e.g. "0.0010000". */
  amount: string;
  timestamp: string;
  success: boolean;
  /** True when the payment is in the agent's received totals: successful and not excluded. */
  counted: boolean;
  /**
   * Why a payment is not counted as revenue: 'self' (the agent paid itself),
   * 'owner' (top-up from the registry owner, who is a different account from the
   * agent's address) or 'listed' (payer is in stellar_testnet_excluded_payers).
   * null for counted payments and for failed ones.
   */
  excludedReason: ExcludedPaymentReason | null;
}

export type ExcludedPaymentReason = 'self' | 'owner' | 'listed';
const EXCLUDED_REASONS: readonly string[] = ['self', 'owner', 'listed'];

export interface PaymentsCursor { timestamp: string; id: string }

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function encodePaymentsCursor(c: PaymentsCursor): string {
  return Buffer.from(`${c.timestamp}|${c.id}`).toString('base64url');
}

/**
 * Parse an opaque cursor. Both halves are shape-validated because they are
 * interpolated into a PostgREST `or` filter — anything else is rejected.
 */
export function decodePaymentsCursor(raw: string): PaymentsCursor | null {
  const decoded = Buffer.from(raw, 'base64url').toString('utf8');
  const [timestamp, id, ...rest] = decoded.split('|');
  if (rest.length || !timestamp || !id || !UUID_RE.test(id) || !/^[0-9T:.+\-Z ]+$/.test(timestamp)
    || Number.isNaN(Date.parse(timestamp))) return null;
  return { timestamp, id };
}

/**
 * `transactions.amount` (numeric(38,18), read as text so no float ever touches
 * it) → USDC with exactly 7 decimals. Stellar USDC has 7-decimal precision, so
 * a nonzero 8th+ digit means the row is not a Stellar USDC amount: fail loud
 * rather than truncate money.
 */
export function formatUsdc7(text: string): string {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(text.trim());
  if (!m) throw new Error(`formatUsdc7: not a decimal amount: ${text}`);
  const frac = m[2] ?? '';
  if (/[1-9]/.test(frac.slice(7))) throw new Error(`formatUsdc7: more than 7 decimals: ${text}`);
  return `${m[1]}.${frac.slice(0, 7).padEnd(7, '0')}`;
}

/**
 * Payments of one API-only registry agent, newest first, each flagged with
 * whether it is counted in the agent's totals (see the
 * stellar_testnet_payments view). Excluded rows are returned, not hidden, so a
 * reader can reproduce the total. `direction` defaults to 'received' (the
 * original behaviour). Keyset-paginated on (timestamp, id) — stable under
 * concurrent inserts, unlike offset paging; a transaction row is listed at most
 * once per agent, so the id is unique within any direction filter.
 */
export async function getAgentPayments(
  chain: Chain,
  agentId: number,
  opts: { limit: number; cursor?: PaymentsCursor | null; direction?: PaymentDirectionFilter },
): Promise<{ payments: AgentPayment[]; nextCursor: string | null }> {
  const direction = opts.direction ?? 'received';
  let q = supabase
    .from('stellar_testnet_payments')
    .select('direction, id, tx_signature, tx_hash, wallet_address, counterparty, amount::text, timestamp, success, counted, excluded_reason')
    .eq('chain', chain)
    .eq('agent_id', agentId);
  if (direction !== 'all') q = q.eq('direction', direction);
  if (opts.cursor) {
    const ts = opts.cursor.timestamp;
    q = q.or(`timestamp.lt."${ts}",and(timestamp.eq."${ts}",id.lt.${opts.cursor.id})`);
  }
  const { data, error } = await q
    .order('timestamp', { ascending: false })
    .order('id', { ascending: false })
    .limit(opts.limit + 1);
  if (error) throw error;

  const rows = (data ?? []) as unknown as Array<{ direction: PaymentDirection; id: string; tx_signature: string; tx_hash: string | null;
    wallet_address: string; counterparty: string;
    amount: string; timestamp: string; success: boolean; counted: boolean; excluded_reason: string | null }>;
  const page = rows.slice(0, opts.limit);
  const last = page.at(-1);
  return {
    payments: page.map((r) => {
      const reason = r.excluded_reason ?? null;
      if (reason !== null && !EXCLUDED_REASONS.includes(reason)) {
        throw new Error(`unknown excluded_reason '${reason}'`);
      }
      return {
        direction: r.direction, to: r.counterparty,
        id: r.tx_signature, txHash: r.tx_hash ?? r.tx_signature, from: r.wallet_address, amount: formatUsdc7(String(r.amount)),
        timestamp: r.timestamp, success: r.success, counted: r.counted,
        excludedReason: reason as ExcludedPaymentReason | null,
      };
    }),
    nextCursor: rows.length > opts.limit && last ? encodePaymentsCursor({ timestamp: last.timestamp, id: last.id }) : null,
  };
}

/** One raw USDC transfer leg of the API-only payment feed (no revenue classification). */
export interface PaymentFeedLeg {
  /** "<operationId>:<legIndex>", the row's stable unique key. */
  id: string;
  txHash: string;
  from: string;
  to: string;
  /** USDC, exactly 7 decimals. */
  amount: string;
  timestamp: string;
  success: boolean;
}

/**
 * Rows younger than this are held back. `ingested_at` is the inserting
 * transaction's start time, so a row can commit after a later-stamped one a
 * reader already passed; the margin outlasts any single insert statement.
 */
export const PAYMENT_FEED_SETTLE_MS = 120_000;

/**
 * Every stored transfer leg of an API-only chain, in ingest order
 * (`ingested_at`, then `id`), keyset-paged. Unlike getAgentPayments this is
 * not per agent and carries no counted/excluded judgement: it is the raw index,
 * for consumers that apply their own rules. `cursor` is the position after the
 * last row returned, or the caller's cursor when the page is empty.
 */
export async function getPaymentFeed(
  chain: Chain,
  opts: { limit: number; cursor?: PaymentsCursor | null; now?: Date },
): Promise<{ payments: PaymentFeedLeg[]; cursor: string | null; done: boolean }> {
  const settled = new Date((opts.now ?? new Date()).getTime() - PAYMENT_FEED_SETTLE_MS).toISOString();
  let q = supabase
    .from('transactions')
    .select('id, tx_signature, tx_hash, wallet_address, counterparty, amount::text, timestamp, success, ingested_at')
    .eq('chain', chain)
    .not('ingested_at', 'is', null)
    .lt('ingested_at', settled);
  if (opts.cursor) {
    const ts = opts.cursor.timestamp;
    q = q.or(`ingested_at.gt."${ts}",and(ingested_at.eq."${ts}",id.gt.${opts.cursor.id})`);
  }
  const { data, error } = await q
    .order('ingested_at', { ascending: true })
    .order('id', { ascending: true })
    .limit(opts.limit + 1);
  if (error) throw error;

  const rows = (data ?? []) as unknown as Array<{ id: string; tx_signature: string; tx_hash: string | null; wallet_address: string;
    counterparty: string | null; amount: string; timestamp: string; success: boolean; ingested_at: string }>;
  const page = rows.slice(0, opts.limit);
  const last = page.at(-1);
  const given = opts.cursor ? encodePaymentsCursor(opts.cursor) : null;
  return {
    payments: page.flatMap((r) => r.counterparty ? [{
      id: r.tx_signature, txHash: r.tx_hash ?? r.tx_signature, from: r.wallet_address, to: r.counterparty,
      amount: formatUsdc7(String(r.amount)), timestamp: r.timestamp, success: r.success,
    }] : []),
    // A page whose rows were all filtered still moves the cursor past them.
    cursor: last ? encodePaymentsCursor({ timestamp: last.ingested_at, id: last.id }) : given,
    done: rows.length <= opts.limit,
  };
}

export async function getTransactionCount(walletAddress: string, chain: Chain = DEFAULT_CHAIN): Promise<number> {
  const { count, error } = await supabase
    .from('transactions')
    .select('*', { count: 'exact', head: true })
    .eq('chain', chain)
    .eq('wallet_address', walletAddress);

  if (error) throw error;
  return count ?? 0;
}

/**
 * Recent transaction history for a set of wallets, bounded PER WALLET.
 *
 * The bound is not optional. This previously issued
 * `.in(wallet_address, chunk).order(timestamp)` with no limit — unbounded full
 * history for every affected wallet. Once ingest resumed on 2026-07-22 and the
 * table passed ~786k rows, that reliably hit Postgres `57014 statement
 * timeout`, aborting runIndexer after transactions were inserted but before
 * scoring: rows landed, scores silently did not.
 *
 * The cap is per wallet rather than one global `.limit()` because a single
 * high-frequency wallet would otherwise consume the whole budget and leave
 * every other wallet in the batch scoring off zero transactions.
 *
 * Rows come back grouped by wallet, newest-first within each group. Callers
 * (calculateScores, the indexer's txByWallet map) group by wallet before use,
 * so cross-wallet ordering carries no meaning.
 */
export async function getTransactionsForWallets(
  walletAddresses: string[],
  txWindow: number = DEFAULT_TX_WINDOW,
  chain: Chain = DEFAULT_CHAIN,
): Promise<Transaction[]> {
  if (walletAddresses.length === 0) return [];

  const all: Transaction[] = [];
  // Bounded concurrency — don't saturate Postgres connections (same shape as
  // rescore-dirty's drain loop).
  for (let i = 0; i < walletAddresses.length; i += WALLET_HISTORY_CONCURRENCY) {
    const slice = walletAddresses.slice(i, i + WALLET_HISTORY_CONCURRENCY);
    const results = await Promise.all(
      slice.map((address) => getRecentTransactionsForWallet(address, txWindow, chain)),
    );
    for (const rows of results) all.push(...rows);
  }

  return all;
}

/**
 * Whole-table transaction read, explicitly bounded.
 *
 * The bound is a required argument, not a default: this previously ran
 * `select('*').order(timestamp)` with no limit whatsoever, which at 786k rows
 * (2026-07-22) either times out or comes back trimmed by PostgREST's row cap.
 * A trimmed "all transactions" is not a smaller answer, it is wrong data — every
 * caller derives per-wallet history from it — so filling the bound raises rather
 * than returning quietly.
 *
 * Prefer the per-wallet reads (getRecentTransactionsForWallet /
 * getTransactionsForWallets) for anything that scores wallets. This exists for
 * one-off whole-history backfills, and at current table size those need paging.
 */
export async function getAllTransactions(limit: number, chain: Chain = DEFAULT_CHAIN): Promise<Transaction[]> {
  const { data, error } = await supabase
    .from('transactions')
    .select('*')
    .eq('chain', chain)
    .order('timestamp', { ascending: false })
    .limit(limit);

  if (error) throw error;
  const rows = (data ?? []) as Transaction[];

  if (rows.length >= limit) {
    throw new Error(
      `getAllTransactions filled its ${limit}-row bound — the result is truncated ` +
      'and any per-wallet history derived from it would be wrong. Page the read, ' +
      'or use getTransactionsForWallets/getRecentTransactionsForWallet instead.',
    );
  }

  return rows;
}

// Bounded history fetch for a single wallet. Used by the rescore worker so
// cadence/autonomy/score compute stays O(limit) no matter how large the
// wallet's lifetime tx count is. Default 5000 ≫ MIN_TX_FOR_CADENCE (10) and
// is enough to reflect automation patterns for whale wallets.
export async function getRecentTransactionsForWallet(
  address: string,
  limit = DEFAULT_TX_WINDOW,
  chain: Chain = DEFAULT_CHAIN,
): Promise<Transaction[]> {
  // Reads are idempotent by construction, and this one runs once per affected
  // wallet against the largest table in the schema — the 2026-08-11 keep-fresh
  // failure was cancelled here, after the writes had already landed.
  return withTransientDbRetry(async () => {
    const { data, error } = await supabase
      .from('transactions')
      .select('*')
      .eq('chain', chain)
      .eq('wallet_address', address)
      .order('timestamp', { ascending: false })
      .limit(limit);

    if (error) throw error;
    return (data ?? []) as Transaction[];
  });
}

// --- Deferred Scoring Queue --------------------------------------------------
//
// The webhook hot path marks wallets dirty; a cron worker drains the queue.
// Keeps webhook response time bounded so Helius never auto-disables the
// webhook on 24h failure rate.

/**
 * A queued wallet. The chain is carried explicitly and never inferred from the
 * address shape: `wallets` is keyed on (chain, address), and the 2026-09-14
 * defect was precisely a queue that dropped the chain and let every downstream
 * read fall back to 'solana'. See
 * docs/superpowers/specs/2026-09-14-rescore-chain-threading.md.
 */
export interface DirtyWallet {
  chain: Chain;
  address: string;
}

export async function markWalletsDirty(wallets: DirtyWallet[]): Promise<void> {
  if (wallets.length === 0) return;
  const now = new Date().toISOString();
  // Group by chain so the UPDATE matches the composite key, then chunk to
  // respect Kong's ~8KB URI cap on .in() filters (see ADDRESS_IN_CHUNK).
  const byChain = new Map<Chain, string[]>();
  for (const w of wallets) {
    // Mainnet scores are refreshed under its transfer lease using its own model.
    if (w.chain === 'arc-mainnet' || w.chain === 'arc') continue;
    const list = byChain.get(w.chain) ?? [];
    list.push(w.address);
    byChain.set(w.chain, list);
  }
  for (const [chain, addresses] of byChain) {
    for (let i = 0; i < addresses.length; i += ADDRESS_IN_CHUNK) {
      const chunk = addresses.slice(i, i + ADDRESS_IN_CHUNK);
      const { error } = await supabase
        .from('wallets')
        .update({ scoring_dirty_at: now })
        .eq('chain', chain)
        .in('address', chunk);
      if (error) throw error;
    }
  }
}

/**
 * Enqueue EVERY wallet for rescoring, in one statement.
 *
 * The full-rescore path (`POST /api/score/refresh` with no wallet) used to do
 * the work inline: read every transaction, then loop feedback + upsert +
 * snapshot over ~105k wallets serially — roughly 315k sequential round-trips,
 * which cannot finish inside a request. Marking dirty hands the work to the
 * scoring worker that already drains this queue at a bounded rate with a
 * bounded per-wallet window, so the request returns immediately and the rescore
 * happens under backpressure it was designed for.
 *
 * The `.not(address, is, null)` filter is load-bearing: PostgREST rejects an
 * UPDATE with no filter, and it matches every row.
 */
export async function markAllWalletsDirty(): Promise<number> {
  const { count, error } = await supabase
    .from('wallets')
    .update({ scoring_dirty_at: new Date().toISOString() }, { count: 'exact' })
    .neq('chain', 'arc-mainnet')
    .neq('chain', 'arc')
    .not('address', 'is', null);

  if (error) throw error;
  return count ?? 0;
}

/**
 * Pop up to `limit` oldest dirty wallet addresses and clear their dirty flag.
 * Not strictly atomic — two concurrent workers could claim the same wallet —
 * but scoring is idempotent (upsert + snapshot), so the cost of a collision
 * is a duplicate snapshot row, not corrupt state. `--skip-running` on the
 * Servel cron prevents overlap in practice.
 */
export async function claimDirtyWallets(limit = 100): Promise<DirtyWallet[]> {
  const { data, error } = await supabase
    .from('wallets')
    // `chain` is selected, not assumed: the caller scores against (chain,
    // address), and a claim that returns bare addresses silently becomes a
    // solana-only queue.
    .select('chain, address')
    .neq('chain', 'arc-mainnet')
    .neq('chain', 'arc')
    .not('scoring_dirty_at', 'is', null)
    .order('scoring_dirty_at', { ascending: true })
    .limit(limit);

  if (error) throw error;
  const claimed = ((data ?? []) as DirtyWallet[]).filter(w => w.chain !== 'arc');
  if (claimed.length === 0) return [];

  // Clear the dirty flag grouped by chain (composite key) and in URI-safe
  // chunks. A single unchunked `.in()` over the full claimed batch (up to 200)
  // overflowed Kong's ~8KB URI cap → "URI too long" → the whole drain threw
  // before scoring anything, and since the rows stayed dirty the next tick
  // re-claimed them: a self-perpetuating stall.
  const byChain = new Map<Chain, string[]>();
  for (const w of claimed) {
    const list = byChain.get(w.chain) ?? [];
    list.push(w.address);
    byChain.set(w.chain, list);
  }
  for (const [chain, addresses] of byChain) {
    for (let i = 0; i < addresses.length; i += ADDRESS_IN_CHUNK) {
      const chunk = addresses.slice(i, i + ADDRESS_IN_CHUNK);
      const { error: clearError } = await supabase
        .from('wallets')
        .update({ scoring_dirty_at: null })
        .eq('chain', chain)
        .in('address', chunk);
      if (clearError) throw clearError;
    }
  }

  return claimed;
}

export async function countDirtyWallets(): Promise<number> {
  const { count, error } = await supabase
    .from('wallets')
    .select('address', { count: 'exact', head: true })
    .neq('chain', 'arc-mainnet')
    .neq('chain', 'arc')
    .not('scoring_dirty_at', 'is', null);
  if (error) throw error;
  return count ?? 0;
}

// --- Wallet-Scan Queue (Phase H+) -------------------------------------------
//
// Regressive history scans pull a wallet's full Helius signature stream so we
// can backfill x402 receipts the facilitator-side indexer never saw (e.g. when
// a brand-new agent is queried before our cursors have caught up to its
// genesis block). Decoupled from the dirty-queue: scans are heavier than
// rescoring, throttled per wallet, and tolerate stale workers via crash
// recovery. Idempotent throughout — `insertTransactions` and `signal_events`
// dedupe on natural unique keys.

export interface WalletScanInfo {
  state: WalletScanState | null;
  requestedAt: string | null;
  completedAt: string | null;
  attempts: number;
  hitCount: number;
  partial: boolean;
  lastError: string | null;
}

export interface EnqueueWalletScanResult {
  enqueued: boolean;
  reason?: 'invalid' | 'in_progress' | 'cooldown' | 'already_indexed';
}

const SCAN_COOLDOWN_MS = 24 * 60 * 60 * 1000;

/**
 * Enqueue a wallet for regressive history scan. Idempotent. Cooldown rules:
 * - already pending/scanning → no-op (reason: 'in_progress')
 * - completed within last 24h → no-op (reason: 'cooldown')
 * - wallet has tx_count > 0 (already indexed via facilitator-side scan) → no-op (reason: 'already_indexed')
 * Otherwise upsert wallet stub with scan_state='pending', scan_requested_at=now().
 */
export async function enqueueWalletScan(
  address: string,
  chain: Chain = DEFAULT_CHAIN,
): Promise<EnqueueWalletScanResult> {
  if (chain === 'arc') throw new Error('arc_testnet_retired');
  // No chain adapter scans testnet history; its data comes from the indexer.
  if (isApiOnlyChain(chain)) throw new Error('api_only_chain');
  if (!address || typeof address !== 'string') {
    return { enqueued: false, reason: 'invalid' };
  }

  const { data, error } = await supabase
    .from('wallets')
    .select('tx_count, scan_state, scan_completed_at')
    .eq('chain', chain)
    .eq('address', address)
    .maybeSingle();

  if (error && error.code !== 'PGRST116') throw error;

  if (data) {
    const row = data as { tx_count: number | null; scan_state: WalletScanState | null; scan_completed_at: string | null };
    if (row.scan_state === 'pending' || row.scan_state === 'scanning') {
      return { enqueued: false, reason: 'in_progress' };
    }
    if ((row.tx_count ?? 0) > 0) {
      return { enqueued: false, reason: 'already_indexed' };
    }
    // Cooldown applies only to successful scans. Failed scans are eligible
    // for immediate retry — the worker's per-tick recoverStuckScans handles
    // genuinely-stuck rows; here we let the operator/UI re-enqueue freely.
    if (row.scan_state === 'done' && row.scan_completed_at) {
      const completedMs = new Date(row.scan_completed_at).getTime();
      if (Date.now() - completedMs < SCAN_COOLDOWN_MS) {
        return { enqueued: false, reason: 'cooldown' };
      }
    }
  }

  const now = new Date().toISOString();
  const row: Record<string, unknown> = {
    chain,
    address,
    scan_state: 'pending',
    scan_requested_at: now,
    updated_at: now,
  };
  // Insert-only defaults for first-time stubs; existing rows preserve these.
  if (!data) {
    row.score = 0;
    row.trust_tier = 'Unrated';
    row.tx_count = 0;
  }

  const { error: upsertError } = await supabase
    .from('wallets')
    .upsert(row, { onConflict: 'chain,address' });
  if (upsertError) throw upsertError;

  return { enqueued: true };
}

/**
 * Atomically claim up to `limit` pending scans, flipping their state to 'scanning'
 * and incrementing scan_attempts. Mirrors claimDirtyWallets — non-atomic across
 * concurrent workers but scan body is idempotent (insertTransactions / signal_events
 * have unique constraints), so collisions are tolerable. Order by scan_requested_at ASC.
 */
export async function claimWalletScans(limit = 5): Promise<string[]> {
  const { data, error } = await supabase
    .from('wallets')
    .select('address, scan_attempts, scan_requested_at')
    .eq('scan_state', 'pending')
    .order('scan_requested_at', { ascending: true, nullsFirst: true })
    .limit(limit);

  if (error) throw error;
  const rows = (data ?? []) as { address: string; scan_attempts: number | null; scan_requested_at: string | null }[];
  if (rows.length === 0) return [];

  const now = new Date().toISOString();
  const claimed: string[] = [];
  // Per-row update so we can preserve existing scan_requested_at and bump
  // attempts atomically against the pre-read value.
  for (const row of rows) {
    const update: Record<string, unknown> = {
      scan_state: 'scanning',
      scan_attempts: (row.scan_attempts ?? 0) + 1,
      updated_at: now,
    };
    if (!row.scan_requested_at) update.scan_requested_at = now;

    const { error: updateError } = await supabase
      .from('wallets')
      .update(update)
      .eq('address', row.address);
    if (updateError) throw updateError;
    claimed.push(row.address);
  }

  return claimed;
}

/**
 * Mark scan complete. Sets scan_state='done', scan_completed_at=now(),
 * scan_hit_count=hits, scan_partial=partial, scan_last_error=null.
 */
export async function markWalletScanComplete(
  address: string,
  hits: number,
  partial: boolean,
): Promise<void> {
  const now = new Date().toISOString();
  const { error } = await supabase
    .from('wallets')
    .update({
      scan_state: 'done',
      scan_completed_at: now,
      scan_hit_count: hits,
      scan_partial: partial,
      scan_last_error: null,
      updated_at: now,
    })
    .eq('address', address);
  if (error) throw error;
}

/**
 * Mark scan failed. Sets scan_state='failed', scan_completed_at=now(),
 * scan_last_error=err. Preserves scan_attempts for retry visibility.
 */
export async function markWalletScanFailed(address: string, err: string): Promise<void> {
  const now = new Date().toISOString();
  const { error } = await supabase
    .from('wallets')
    .update({
      scan_state: 'failed',
      scan_completed_at: now,
      scan_last_error: err,
      updated_at: now,
    })
    .eq('address', address);
  if (error) throw error;
}

/**
 * Read current scan state for a single wallet. Returns null if wallet row absent.
 */
export async function getWalletScanState(address: string): Promise<WalletScanInfo | null> {
  const { data, error } = await supabase
    .from('wallets')
    .select('scan_state, scan_requested_at, scan_completed_at, scan_attempts, scan_hit_count, scan_partial, scan_last_error')
    .eq('address', address)
    .maybeSingle();

  if (error && error.code !== 'PGRST116') throw error;
  if (!data) return null;

  const row = data as {
    scan_state: WalletScanState | null;
    scan_requested_at: string | null;
    scan_completed_at: string | null;
    scan_attempts: number | null;
    scan_hit_count: number | null;
    scan_partial: boolean | null;
    scan_last_error: string | null;
  };

  return {
    state:       row.scan_state,
    requestedAt: row.scan_requested_at,
    completedAt: row.scan_completed_at,
    attempts:    row.scan_attempts ?? 0,
    hitCount:    row.scan_hit_count ?? 0,
    partial:     row.scan_partial ?? false,
    lastError:   row.scan_last_error,
  };
}

/**
 * Sweep orphaned 'scanning' rows older than `staleMs` ms back to 'pending'.
 * Recovers from worker crashes mid-scan. Call at top of every worker tick.
 * Returns count of rows recovered.
 */
export async function recoverStuckScans(staleMs: number): Promise<number> {
  const cutoff = new Date(Date.now() - staleMs).toISOString();
  const now = new Date().toISOString();
  const { data, error } = await supabase
    .from('wallets')
    .update({ scan_state: 'pending', updated_at: now })
    .eq('scan_state', 'scanning')
    .neq('chain', 'arc')
    .lt('scan_requested_at', cutoff)
    .select('address');
  if (error) throw error;
  return data?.length ?? 0;
}

// --- Score Snapshots ---------------------------------------------------------

export async function insertScoreSnapshot(
  walletAddress: string,
  score: number,
  successRate: number,
  diversity: number,
  volume: number,
  age: number,
  chain: Chain = DEFAULT_CHAIN,
): Promise<void> {
  const { error } = await supabase
    .from('scores')
    .insert({
      // `scores` carries a composite FK to (chain, wallet_address) — inserting
      // a non-solana wallet without its chain fails the constraint outright.
      chain,
      wallet_address: walletAddress,
      score,
      success_rate: successRate,
      diversity,
      volume,
      age: Math.round(age * 180), // denormalize 0-1 back to days (cap 180)
    });

  if (error) throw error;
}

export async function getScoreHistory(
  walletAddress: string,
  limit = 30,
  chain: Chain = DEFAULT_CHAIN,
): Promise<{ score: number; calculated_at: string }[]> {
  const { data, error } = await supabase
    .from('scores')
    .select('score, calculated_at')
    .eq('chain', chain)
    .eq('wallet_address', walletAddress)
    .order('calculated_at', { ascending: true })
    .limit(limit);

  if (error) throw error;
  return (data ?? []).map((r: { score: number; calculated_at: string }) => ({
    score: Number(r.score),
    calculated_at: r.calculated_at,
  }));
}

export async function cleanupOldScoreSnapshots(days = 90): Promise<number> {
  const { data, error } = await supabase.rpc('cleanup_score_snapshots', { retention_days: days });
  if (error) {
    // SQL function not deployed yet — skip silently
    console.warn('[db] cleanup_score_snapshots function not available, skipping');
    return 0;
  }
  return Number(data ?? 0);
}

// --- Stats Queries -----------------------------------------------------------

// Last successful getStats figures, per block. A transient aggregate-RPC
// failure (statement timeout under load — the 2026-07-29 incident) must serve
// these instead of fabricating 0s: a zero with HTTP 200 poisons the CDN cache,
// fires the external "counters regressed" monitor, and is indistinguishable
// from real data. Reset when the client is swapped (test seam).
let staleStats: {
  tx?: { totalTransactions: number; totalVolumeUsdc: number; updatedAt: string };
  agents?: { totalAgents: number; tierDistribution: Record<string, number>; updatedAt: string };
  registries?: { chain: string; agents: number; feedbacks: number }[];
} = {};

async function readStatsSnapshot(): Promise<StatsSnapshotPayload | null> {
  // A deploy can briefly run before the migration reaches the database. Keep
  // that rollout state compatible with the legacy reader, but once a valid
  // snapshot exists never run the expensive aggregate on a request.
  const query = supabase.from('stats_snapshots').select('scope,payload,as_of,completed_at');
  if (!query || typeof (query as { eq?: unknown }).eq !== 'function') return null;
  const builder = query as unknown as {
    eq: (column: string, value: string) => {
      maybeSingle: () => Promise<{ data: unknown; error: { message?: string } | null }>;
    };
  };
  const { data, error } = await builder.eq('scope', 'core').maybeSingle();
  const row = data as Partial<StatsSnapshotRow> | null;
  if (error || !row || !row.completed_at || !row.payload || !row.as_of) return null;
  try {
    return statsFromSnapshot(row as Parameters<typeof statsFromSnapshot>[0]);
  } catch (err) {
    console.error('[db] invalid stats snapshot ignored:', err instanceof Error ? err.message : err);
    return null;
  }
}

/**
 * Live aggregate used only by the off-band snapshot worker and as a migration
 * fallback before the first successful snapshot is published.
 */
export async function getLiveStats() {
  let countsStale = false;
  let transactionsUpdatedAt: string | null = null;
  let agentsUpdatedAt: string | null = null;
  // Every figure comes from a SQL aggregate RPC — NEVER from streaming the full
  // transactions (~850k) or agent (~103k) tables. The old row-streaming
  // fallbacks (`select amount` / `select trust_tier`) blew the 8s statement
  // timeout as the tables grew and 500'd /api/stats (2026-06-18). Each block
  // degrades independently — to its last-known-good figures, never to invented
  // ones. A cold failure with nothing good to serve THROWS: every caller
  // already degrades honestly (pages .catch(() => null), /api/stats → 503,
  // MCP runTool → tool_error).
  let totalTransactions: number;
  let totalVolumeUsdc: number;
  const txStatsRes = await supabase.rpc('get_transaction_stats').single();
  if (!txStatsRes.error && txStatsRes.data) {
    const stats = txStatsRes.data as Record<string, unknown>;
    totalTransactions = Number(stats.total_count ?? 0);
    totalVolumeUsdc = Number(stats.total_volume ?? 0);
    transactionsUpdatedAt = new Date().toISOString();
    staleStats.tx = { totalTransactions, totalVolumeUsdc, updatedAt: transactionsUpdatedAt };
  } else if (staleStats.tx) {
    countsStale = true;
    transactionsUpdatedAt = staleStats.tx.updatedAt;
    console.warn('[db] get_transaction_stats failed, serving stale figures:', txStatsRes.error?.message);
    ({ totalTransactions, totalVolumeUsdc } = staleStats.tx);
  } else {
    throw new Error(`get_transaction_stats failed with no stale figures to serve: ${txStatsRes.error?.message}`);
  }

  // totalAgents + tierDistribution count the canonical agent population — the
  // `explore_agents` view (score-gated Solana/Stellar wallets UNIONed with the
  // per-agent Celo/Arc registry mirror). This is the SAME set the Explore "All"
  // count reads, so the homepage counter and Explore never disagree. Counting
  // raw `wallets` instead double-faults: it keeps score=0 noise and represents
  // Celo/Arc as a handful of owner rows rather than their per-agent population.
  let totalAgents = 0;
  let tierDistribution: Record<string, number> = {};
  const tierRes = await supabase.rpc('get_tier_distribution');
  if (!tierRes.error && Array.isArray(tierRes.data)) {
    for (const row of tierRes.data as { trust_tier: string; count: number }[]) {
      const n = Number(row.count);
      tierDistribution[row.trust_tier] = n;
      totalAgents += n;
    }
    agentsUpdatedAt = new Date().toISOString();
    staleStats.agents = { totalAgents, tierDistribution, updatedAt: agentsUpdatedAt };
  } else {
    if (tierRes.error) console.warn('[db] get_tier_distribution unavailable:', tierRes.error.message);
    // Cheap degradation: a HEAD count (no row scan) so totalAgents survives —
    // over the same view, so the degraded number stays consistent with Explore.
    const headRes = await supabase.from('explore_agents').select('*', { count: 'exact', head: true });
    if (headRes.count != null) {
      totalAgents = headRes.count;
      agentsUpdatedAt = new Date().toISOString();
    } else if (staleStats.agents) {
      countsStale = true;
      agentsUpdatedAt = staleStats.agents.updatedAt;
      ({ totalAgents, tierDistribution } = staleStats.agents);
    } else {
      throw new Error(`agent count failed with no stale figures to serve: ${headRes.error?.message}`);
    }
  }

  // Per-chain ERC-8004 registry mirror totals (agents + feedback records) so
  // the public stats match 8004scan's per-network cards. Best-effort + additive
  // — a failure here never takes down the existing figures above.
  let registries: { chain: string; agents: number; feedbacks: number }[] = [];
  try {
    registries = await getRegistryStats();
    staleStats.registries = registries;
  } catch (err) {
    console.warn('[db] getRegistryStats unavailable:', err instanceof Error ? err.message : err);
    registries = staleStats.registries ?? [];
  }

  return { totalAgents, totalTransactions, totalVolumeUsdc, tierDistribution, registries,
    freshness: { stale: countsStale, transactionsUpdatedAt, agentsUpdatedAt } };
}

export async function getStats() {
  const snapshot = await readStatsSnapshot();
  return snapshot ?? getLiveStats();
}

// --- Explore Queries ---------------------------------------------------------

export async function getFacilitatorStats(): Promise<{
  facilitator: string;
  txCount: number;
  uniqueAgents: number;
  totalVolume: number;
  lastActive: string | null;
}[]> {
  // Try SQL function first, fall back to JS aggregation if not deployed
  const rpcRes = await supabase.rpc('get_facilitator_stats');

  if (!rpcRes.error && rpcRes.data) {
    return (rpcRes.data as { facilitator: string; tx_count: number; unique_agents: number; total_volume: number; last_active: string | null }[]).map((row) => ({
      facilitator: row.facilitator,
      txCount: Number(row.tx_count),
      uniqueAgents: Number(row.unique_agents),
      totalVolume: Number(row.total_volume),
      lastActive: row.last_active,
    }));
  }

  // Fallback: JS aggregation (bounded to recent activity to avoid full-table scans)
  const { data, error } = await publicChainsOnly(supabase
    .from('transactions')
    .select('facilitator, wallet_address, amount, timestamp'))
    .order('timestamp', { ascending: false })
    .limit(5000);

  if (error) throw error;

  const map = new Map<string, {
    txCount: number;
    agents: Set<string>;
    volume: number;
    lastTs: string;
  }>();

  for (const tx of (data ?? []) as { facilitator: string; wallet_address: string; amount: number; timestamp: string }[]) {
    const entry = map.get(tx.facilitator) ?? {
      txCount: 0,
      agents: new Set<string>(),
      volume: 0,
      lastTs: tx.timestamp,
    };
    entry.txCount++;
    entry.agents.add(tx.wallet_address);
    entry.volume += Number(tx.amount);
    if (tx.timestamp > entry.lastTs) entry.lastTs = tx.timestamp;
    map.set(tx.facilitator, entry);
  }

  return Array.from(map.entries())
    .map(([facilitator, s]) => ({
      facilitator,
      txCount: s.txCount,
      uniqueAgents: s.agents.size,
      totalVolume: s.volume,
      lastActive: s.lastTs,
    }))
    .sort((a, b) => b.txCount - a.txCount);
}

export async function getRecentTransactions(
  facilitator?: string,
  limit = 30,
  since?: Date,
): Promise<Transaction[]> {
  let query = publicChainsOnly(supabase
    .from('transactions')
    .select('*'))
    .order('timestamp', { ascending: false })
    .limit(limit);

  if (facilitator) {
    query = query.eq('facilitator', facilitator);
  }
  if (since) {
    query = query.gte('timestamp', since.toISOString());
  }

  const { data, error } = await query;
  if (error) throw error;
  return (data ?? []) as Transaction[];
}

export async function getWalletTiers(
  addresses: string[],
): Promise<Map<string, TrustTier>> {
  const out = new Map<string, TrustTier>();
  if (addresses.length === 0) return out;

  for (let i = 0; i < addresses.length; i += ADDRESS_IN_CHUNK) {
    const chunk = addresses.slice(i, i + ADDRESS_IN_CHUNK);
    const { data, error } = await supabase
      .from('wallets')
      .select('address, trust_tier')
      .in('address', chunk);

    if (error) throw error;
    for (const row of (data ?? []) as { address: string; trust_tier: TrustTier }[]) {
      out.set(row.address, row.trust_tier);
    }
  }
  return out;
}

// --- Deck Views --------------------------------------------------------------

export interface InsertDeckViewInput {
  email: string;
  isReturning?: boolean;
  ip?: string | null;
  userAgent?: string | null;
  referrer?: string | null;
}

export async function insertDeckView(input: InsertDeckViewInput): Promise<void> {
  const { error } = await supabase
    .from('deck_views')
    .insert({
      email:        input.email,
      is_returning: input.isReturning ?? false,
      ip:           input.ip ?? null,
      user_agent:   input.userAgent ?? null,
      referrer:     input.referrer ?? null,
    });
  if (error) throw error;
}

/**
 * Total deck-view count — every visit counts (HEAD-only count query, cheap).
 */
export async function getDeckViewCount(): Promise<number> {
  const { count, error } = await supabase
    .from('deck_views')
    .select('*', { count: 'exact', head: true });
  if (error) throw error;
  return count ?? 0;
}

// --- Indexer Cursors ----------------------------------------------------------

export async function getCursor(
  facilitator: string,
  chain: Chain = DEFAULT_CHAIN,
): Promise<IndexerCursor | null> {
  const { data, error } = await supabase
    .from('indexer_cursors')
    .select('*')
    .eq('chain', chain)
    .eq('facilitator', facilitator)
    .single();

  if (error && error.code === 'PGRST116') return null;
  if (error) throw error;
  return data as IndexerCursor;
}

export async function upsertCursor(
  facilitator: string,
  lastSignature: string,
  lastSlot?: number,
  chain: Chain = DEFAULT_CHAIN,
): Promise<void> {
  const { error } = await supabase
    .from('indexer_cursors')
    .upsert({
      chain,
      facilitator,
      last_signature: lastSignature,
      last_slot: lastSlot ?? null,
      updated_at: new Date().toISOString(),
    }, { onConflict: 'chain,facilitator' });

  if (error) throw error;
}

// --- ERC-8004 registry-scan cursor -------------------------------------------
// The registry mirror's incremental scanner persists the last-scanned tip in the
// generic indexer_cursors table under the synthetic facilitator key 'registry'
// (composite PK ⇒ one row per chain, i.e. `celo:registry`). The tip is an
// agentId, stored in last_slot (integer); last_signature is a NOT-NULL column so
// it carries a constant marker. This reuses the table rather than adding a new
// one — same shape, same migration surface.
export const REGISTRY_CURSOR_KEY = 'registry';

/** Last agentId scanned by the registry mirror for a chain (0 = never scanned). */
export async function getRegistryCursorTip(chain: Chain): Promise<number> {
  const cursor = await getCursor(REGISTRY_CURSOR_KEY, chain);
  return cursor?.last_slot ?? 0;
}

/** Persist the tip a successful registry scan reached, for the next incremental run. */
export async function setRegistryCursorTip(chain: Chain, tip: number): Promise<void> {
  await upsertCursor(REGISTRY_CURSOR_KEY, 'registry-scan', tip, chain);
}

// --- ERC-8004 feedback comments ----------------------------------------------
// The feedback-URI scanner (src/indexer/erc8004-feedback-uri.ts) backfills the
// inline review carried in a NewFeedback event's feedbackURI. These columns are
// additive on erc8004_feedback (migration 0014); the row itself is created by
// the registry scanner, so this is UPDATE-only and never clobbers value/revoked.

/** Structural shape of a decoded comment record (matches indexer ScannedComment). */
export interface FeedbackCommentUpdate {
  agentId: number;
  client: string;
  feedbackIndex: number;
  feedbackUri: string;
  feedbackHash: string;
  comment: string | null;
  commentVerified: boolean;
}

/**
 * UPDATE comment columns on existing erc8004_feedback rows, keyed by the full
 * (chain, agent_id, client, feedback_index) PK. Returns the number of rows
 * actually touched — a record whose registry row hasn't been inserted yet
 * updates nothing (it lands on the next pass, by design). Per-row because
 * comment-bearing feedback is sparse.
 */
export async function updateFeedbackComments<T extends FeedbackCommentUpdate>(
  chain: Chain,
  rows: T[],
): Promise<{ updated: number; unmatched: T[] }> {
  let updated = 0;
  const unmatched: T[] = [];
  for (const r of rows) {
    const { error, count } = await supabase
      .from('erc8004_feedback')
      .update(
        {
          feedback_uri: r.feedbackUri,
          feedback_hash: r.feedbackHash,
          comment: r.comment,
          comment_verified: r.commentVerified,
        },
        { count: 'exact' },
      )
      .eq('chain', chain)
      .eq('agent_id', r.agentId)
      .eq('client', r.client)
      .eq('feedback_index', r.feedbackIndex);
    if (error) throw error;
    // 0 rows matched → the registry scanner hasn't inserted this feedback row
    // yet. Report it so the scanner can rewind its cursor and retry next run,
    // instead of advancing past it and losing the comment.
    if ((count ?? 0) === 0) unmatched.push(r);
    else updated += count ?? 0;
  }
  return { updated, unmatched };
}

/**
 * Comments for an agent's feedback, keyed by `${lowercasedClient}-${index}` so
 * the profile can merge them onto the live readAllFeedback records (whose client
 * is a checksum address — look up with `.toLowerCase()`). Only rows with a
 * decoded comment are returned.
 */
export async function getFeedbackComments(
  chain: Chain,
  agentId: number,
): Promise<Map<string, { comment: string; verified: boolean }>> {
  const { data, error } = await supabase
    .from('erc8004_feedback')
    .select('client, feedback_index, comment, comment_verified')
    .eq('chain', chain)
    .eq('agent_id', agentId)
    .not('comment', 'is', null);

  if (error) throw error;
  const out = new Map<string, { comment: string; verified: boolean }>();
  for (const r of (data ?? []) as Array<{ client: string; feedback_index: number; comment: string; comment_verified: boolean }>) {
    out.set(`${r.client.toLowerCase()}-${r.feedback_index}`, { comment: r.comment, verified: r.comment_verified });
  }
  return out;
}

// --- Signal Events (Phase F) -------------------------------------------------

export interface InsertSignalEventInput {
  agentWallet: string;
  /**
   * Owning chain for the (chain, agent_wallet) FK + dedup index. Optional for
   * back-compat: omitted = DB default 'solana' (every pre-existing caller). NEW
   * multi-chain callers (heartbeat worker, future chain indexers) MUST set it so
   * the signal row keys to the right wallet — never auto-detect from address.
   */
  chain?: Chain;
  tier: SignalTier;
  kind: string;
  face?: KarmaFace;
  weight?: number;
  value?: number | null;
  payload?: Record<string, unknown> | null;
  signedBy?: string | null;
  txRef?: string | null;
  observedAt?: string | Date;
}

function toSignalRow(input: InsertSignalEventInput): Record<string, unknown> {
  const row: Record<string, unknown> = {
    agent_wallet: input.agentWallet,
    tier: input.tier,
    kind: input.kind,
    face: input.face ?? 'provider',
    weight: input.weight ?? 1.0,
  };
  if (input.chain !== undefined) row.chain = input.chain;
  if (input.value !== undefined) row.value = input.value;
  if (input.payload !== undefined) row.payload = input.payload;
  if (input.signedBy !== undefined) row.signed_by = input.signedBy;
  if (input.txRef !== undefined) row.tx_ref = input.txRef;
  if (input.observedAt !== undefined) {
    row.observed_at = typeof input.observedAt === 'string'
      ? input.observedAt
      : input.observedAt.toISOString();
  }
  return row;
}

export interface InsertSignalEventOpts {
  /**
   * When true, overwrite the existing row on conflict (use for aggregate
   * signals like cadence that summarize current state). When false (default),
   * skip duplicates (use for per-event signals keyed by tx_signature).
   */
  overwrite?: boolean;
}

export async function insertSignalEvent(
  input: InsertSignalEventInput,
  opts: InsertSignalEventOpts = {},
): Promise<void> {
  const { error } = await supabase
    .from('signal_events')
    .upsert(toSignalRow(input), {
      onConflict: 'chain,agent_wallet,kind,tx_ref',
      ignoreDuplicates: !opts.overwrite,
    });

  if (error) throw error;
}

export async function insertSignalEvents(
  inputs: InsertSignalEventInput[],
  opts: InsertSignalEventOpts = {},
): Promise<number> {
  if (inputs.length === 0) return 0;

  let total = 0;
  for (let i = 0; i < inputs.length; i += 500) {
    const rows = inputs.slice(i, i + 500).map(toSignalRow);
    // Retried per chunk — same idempotent-upsert reasoning as
    // insertTransactions, and this is the statement that runs immediately
    // after it on the same contended tables.
    total += await withTransientDbRetry(async () => {
      const { data, error } = await supabase
        .from('signal_events')
        .upsert(rows, {
          onConflict: 'chain,agent_wallet,kind,tx_ref',
          ignoreDuplicates: !opts.overwrite,
        })
        .select('id');
      if (error) throw error;
      return data?.length ?? 0;
    });
  }
  return total;
}

export async function getSignalEventsForWallet(
  agentWallet: string,
  limit = 200,
  chain: Chain = DEFAULT_CHAIN,
): Promise<SignalEvent[]> {
  const { data, error } = await supabase
    .from('signal_events')
    .select('*')
    .eq('chain', chain)
    .eq('agent_wallet', agentWallet)
    .order('observed_at', { ascending: false })
    .limit(limit);

  if (error) throw error;
  return (data ?? []) as SignalEvent[];
}

/** Actual bounded mainnet receipt window, beyond PostgREST's per-response cap.
 * Keyset pagination keeps tied timestamps stable and avoids offset shifts from
 * new inserts. One lookahead distinguishes an exact-size window from truncation.
 * A page error invalidates the whole read rather than presenting a partial score. */
export async function getArcMainnetReceiptEvents(
  agentWallet: string, limit = 10_000,
): Promise<{ events: SignalEvent[]; saturated: boolean }> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) throw new Error('invalid_receipt_window_limit');
  const events: SignalEvent[] = [];
  let cursor: { observedAt: string; id: string } | null = null;
  while (events.length <= limit) {
    const take = Math.min(1000, limit + 1 - events.length);
    let query = supabase.from('signal_events').select('*')
      .eq('chain', 'arc-mainnet').eq('agent_wallet', agentWallet)
      .eq('kind', 'usdc_transfer_settled')
      .order('observed_at', { ascending: false }).order('id', { ascending: false });
    if (cursor) query = query.or(`observed_at.lt.${cursor.observedAt},and(observed_at.eq.${cursor.observedAt},id.lt.${cursor.id})`);
    const { data, error } = await query.range(0, take - 1);
    if (error) throw error;
    const page = (data ?? []) as SignalEvent[];
    events.push(...page);
    if (events.length > limit) return { events: events.slice(0, limit), saturated: true };
    if (page.length < take) return { events, saturated: false };
    const last = page[page.length - 1];
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(last.id)
      || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(last.observed_at)
      || !Number.isFinite(Date.parse(last.observed_at))) throw new Error('invalid_receipt_window_cursor');
    // Preserve PostgreSQL microseconds; Date.toISOString would truncate them
    // and skip rows sharing the actual cursor timestamp on the following page.
    cursor = { observedAt: last.observed_at, id: last.id };
  }
  return { events, saturated: false };
}

/**
 * Fetch the most-recent signal `value` per wallet for a given kind.
 * Used by scoring to read aggregate signals (cadence, breadth) when present.
 * Returns a plain map wallet → numeric value.
 */
export async function getLatestSignalValues(
  agentWallets: string[],
  kind: string,
  chain: Chain = DEFAULT_CHAIN,
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (agentWallets.length === 0) return out;

  // Chunk size kept low because PostgREST encodes the filter list in the URL
  // as ?agent_wallet=in.(a,b,c,…) and base58 wallet addresses are ~44 chars
  // each — 500 would exceed Supabase's 8KB URI limit on fleet-wide backfills.
  for (let i = 0; i < agentWallets.length; i += 100) {
    const chunk = agentWallets.slice(i, i + 100);
    const { data, error } = await supabase
      .from('signal_events')
      .select('agent_wallet, value, observed_at')
      .eq('chain', chain)
      .eq('kind', kind)
      .in('agent_wallet', chunk)
      .order('observed_at', { ascending: false });

    if (error) throw error;

    for (const row of (data ?? []) as { agent_wallet: string; value: number | null; observed_at: string }[]) {
      if (out.has(row.agent_wallet)) continue; // keep only the most recent per wallet
      if (row.value != null) out.set(row.agent_wallet, Number(row.value));
    }
  }
  return out;
}

/**
 * Count signal_events of a given kind, grouped by wallet. Used by scoring
 * to know how many pay.sh-routed receipts a wallet has accumulated.
 */
export async function countSignalEventsByKind(
  agentWallets: string[],
  kind: string,
  chain: Chain = DEFAULT_CHAIN,
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (agentWallets.length === 0) return out;

  for (let i = 0; i < agentWallets.length; i += 100) {
    const chunk = agentWallets.slice(i, i + 100);
    const { data, error } = await supabase
      .from('signal_events')
      .select('agent_wallet')
      .eq('chain', chain)
      .eq('kind', kind)
      .in('agent_wallet', chunk);

    if (error) throw error;
    for (const row of (data ?? []) as { agent_wallet: string }[]) {
      out.set(row.agent_wallet, (out.get(row.agent_wallet) ?? 0) + 1);
    }
  }
  return out;
}

/**
 * Aggregate pay.sh `paysh_routed` provider-face signal_events for a set of
 * operator addresses. Used by the indexer's operator-scoring pass to derive
 * Provider Karma for gateway operators (who have no `transactions` rows and
 * cannot be scored by the main scoring engine).
 *
 * Returns per operator: receipt count, unique-payer count (extracted from
 * `payload.payer`), and most-recent `observed_at`. Operators absent from the
 * input list never appear in the result; operators with zero matching
 * signals also do not appear.
 */
export async function getPayshOperatorReceiptStats(
  operatorAddresses: string[],
): Promise<Map<string, { receiptCount: number; uniquePayerCount: number; lastSeen: string | null }>> {
  const out = new Map<string, { receiptCount: number; uniquePayerCount: number; lastSeen: string | null }>();
  if (operatorAddresses.length === 0) return out;

  const payersByOperator = new Map<string, Set<string>>();

  for (let i = 0; i < operatorAddresses.length; i += 100) {
    const chunk = operatorAddresses.slice(i, i + 100);
    const { data, error } = await supabase
      .from('signal_events')
      .select('agent_wallet, payload, observed_at')
      .eq('kind', 'paysh_routed')
      .eq('face', 'provider')
      .in('agent_wallet', chunk);

    if (error) throw error;

    for (const row of (data ?? []) as Array<{
      agent_wallet: string;
      payload: Record<string, unknown> | null;
      observed_at: string;
    }>) {
      const existing = out.get(row.agent_wallet);
      const lastSeen = existing?.lastSeen && existing.lastSeen >= row.observed_at
        ? existing.lastSeen
        : row.observed_at;
      const next = {
        receiptCount: (existing?.receiptCount ?? 0) + 1,
        uniquePayerCount: 0,
        lastSeen,
      };
      out.set(row.agent_wallet, next);

      const payer = row.payload && typeof row.payload === 'object'
        ? (row.payload as { payer?: unknown }).payer
        : null;
      if (typeof payer === 'string' && payer.length > 0) {
        const set = payersByOperator.get(row.agent_wallet) ?? new Set<string>();
        set.add(payer);
        payersByOperator.set(row.agent_wallet, set);
      }
    }
  }

  for (const [operator, stats] of out) {
    stats.uniquePayerCount = payersByOperator.get(operator)?.size ?? 0;
  }

  return out;
}

export async function getSignalEventsForWallets(
  agentWallets: string[],
  chain: Chain = DEFAULT_CHAIN,
): Promise<Map<string, SignalEvent[]>> {
  const out = new Map<string, SignalEvent[]>();
  if (agentWallets.length === 0) return out;

  for (let i = 0; i < agentWallets.length; i += 100) {
    const chunk = agentWallets.slice(i, i + 100);
    const { data, error } = await supabase
      .from('signal_events')
      .select('*')
      .eq('chain', chain)
      .in('agent_wallet', chunk)
      .order('observed_at', { ascending: false });

    if (error) throw error;
    for (const row of (data ?? []) as SignalEvent[]) {
      const list = out.get(row.agent_wallet) ?? [];
      list.push(row);
      out.set(row.agent_wallet, list);
    }
  }
  return out;
}

// --- Organizations (Enterprise fleet view) ----------------------------------

export interface UpsertOrganizationInput {
  slug: string;
  name: string;
  description?: string | null;
  website?: string | null;
  logoUrl?: string | null;
  verified?: boolean;
}

export async function upsertOrganization(input: UpsertOrganizationInput): Promise<void> {
  const { error } = await supabase
    .from('organizations')
    .upsert({
      slug:        input.slug,
      name:        input.name,
      description: input.description ?? null,
      website:     input.website ?? null,
      logo_url:    input.logoUrl ?? null,
      verified:    input.verified ?? false,
    }, { onConflict: 'slug' });

  if (error) throw error;
}

export async function getOrganization(slug: string): Promise<Organization | null> {
  const { data, error } = await supabase
    .from('organizations')
    .select('*')
    .eq('slug', slug)
    .single();
  if (error && error.code === 'PGRST116') return null;
  if (error) throw error;
  return data as Organization;
}

export async function listOrganizations(): Promise<Array<Organization & { memberCount: number }>> {
  const { data, error } = await supabase
    .from('organizations')
    .select('*, organization_members(count)')
    .order('created_at', { ascending: false });
  if (error) throw error;
  return ((data ?? []) as (Organization & { organization_members?: { count: number }[] })[]).map((o) => ({
    ...o,
    memberCount: o.organization_members?.[0]?.count ?? 0,
  }));
}

export async function addOrganizationMember(
  slug: string, agentWallet: string, role: string | null = null,
): Promise<void> {
  const { error } = await supabase
    .from('organization_members')
    .upsert({
      organization_slug: slug,
      agent_wallet:      agentWallet,
      role,
    }, { onConflict: 'organization_slug,agent_wallet' });
  if (error) throw error;
}

export async function getOrganizationMembers(slug: string): Promise<OrganizationMember[]> {
  const { data, error } = await supabase
    .from('organization_members')
    .select('*')
    .eq('organization_slug', slug)
    .order('added_at', { ascending: true });
  if (error) throw error;
  return (data ?? []) as OrganizationMember[];
}

export async function getOrganizationForWallet(agentWallet: string): Promise<Organization | null> {
  const { data, error } = await supabase
    .from('organization_members')
    .select('organization_slug, organizations(*)')
    .eq('agent_wallet', agentWallet)
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  if (!data) return null;
  const orgs = (data as unknown as { organizations: Organization | null }).organizations;
  return orgs ?? null;
}

// --- Agent Manifests (Phase H1) ---------------------------------------------

export interface UpsertAgentManifestInput {
  agentWallet: string;
  chain?: Chain;
  sourceType: ManifestSourceType;
  url: string | null;
  raw: Record<string, unknown> | null;
  parsed: ParsedManifest | null;
  verified: boolean;
}

export async function upsertAgentManifest(input: UpsertAgentManifestInput): Promise<void> {
  const { error } = await supabase
    .from('agent_manifests')
    .upsert({
      agent_wallet: input.agentWallet,
      chain: input.chain ?? DEFAULT_CHAIN,
      source_type:  input.sourceType,
      url:          input.url,
      raw:          input.raw,
      parsed:       input.parsed,
      verified:     input.verified,
      fetched_at:   new Date().toISOString(),
    }, { onConflict: 'chain,agent_wallet,source_type' });

  if (error) throw error;
}

export async function getAgentManifestsForWallet(
  agentWallet: string,
  chain: Chain = DEFAULT_CHAIN,
): Promise<AgentManifest[]> {
  const { data, error } = await supabase
    .from('agent_manifests')
    .select('*')
    .eq('chain', chain)
    .eq('agent_wallet', agentWallet)
    .order('fetched_at', { ascending: false });

  if (error) throw error;
  return (data ?? []) as AgentManifest[];
}

export async function getAgentManifestsForWallets(
  agentWallets: string[],
  chain: Chain = DEFAULT_CHAIN,
): Promise<Map<string, AgentManifest[]>> {
  const out = new Map<string, AgentManifest[]>();
  if (agentWallets.length === 0) return out;

  for (let i = 0; i < agentWallets.length; i += ADDRESS_IN_CHUNK) {
    const chunk = agentWallets.slice(i, i + ADDRESS_IN_CHUNK);
    const { data, error } = await supabase
      .from('agent_manifests')
      .select('*')
      .eq('chain', chain)
      .in('agent_wallet', chunk);

    if (error) throw error;
    for (const row of (data ?? []) as AgentManifest[]) {
      const list = out.get(row.agent_wallet) ?? [];
      list.push(row);
      out.set(row.agent_wallet, list);
    }
  }
  return out;
}

// --- Consumer Feedback -------------------------------------------------------

export async function insertFeedback(
  agentWallet: string,
  consumerWallet: string,
  rating: FeedbackRating,
  txSignature: string,
): Promise<void> {
  const { error } = await supabase
    .from('feedback')
    .insert({
      chain: 'solana',
      agent_wallet: agentWallet,
      consumer_wallet: consumerWallet,
      rating,
      tx_signature: txSignature,
    });

  if (error) throw error;
}

/**
 * Keep only feedback rows whose referenced transaction paid the rated agent
 * from the rating consumer (src/lib/feedback-eligibility.ts). Rows written
 * before /api/feedback checked the payee, or by the demo seeder, stay in the
 * table but never reach a summary or a score.
 */
async function keepPayeeVerifiedFeedback<
  T extends { agent_wallet: string; consumer_wallet: string; tx_signature: string },
>(rows: T[], chain: Chain): Promise<T[]> {
  if (rows.length === 0) return rows;
  const sigs = [...new Set(rows.map((r) => r.tx_signature))];
  const txs = new Map<string, { wallet_address: string; counterparty: string | null }>();
  for (let i = 0; i < sigs.length; i += SIGNATURE_IN_CHUNK) {
    const { data, error } = await supabase
      .from('transactions')
      .select('tx_signature, wallet_address, counterparty')
      .eq('chain', chain)
      .in('tx_signature', sigs.slice(i, i + SIGNATURE_IN_CHUNK));
    if (error) throw error;
    for (const tx of (data ?? []) as { tx_signature: string; wallet_address: string; counterparty: string | null }[]) {
      txs.set(tx.tx_signature, tx);
    }
  }
  return rows.filter((r) => {
    const tx = txs.get(r.tx_signature);
    return tx != null
      && feedbackIneligibility(tx, { agentWallet: r.agent_wallet, consumerWallet: r.consumer_wallet }) == null;
  });
}

export async function getFeedbackForAgent(
  agentWallet: string,
  limit = 50,
  chain: Chain = DEFAULT_CHAIN,
): Promise<Feedback[]> {
  const { data, error } = await supabase
    .from('feedback')
    .select('*')
    .eq('chain', chain)
    .eq('agent_wallet', agentWallet)
    .order('created_at', { ascending: false })
    .limit(limit);

  if (error) throw error;
  return keepPayeeVerifiedFeedback((data ?? []) as Feedback[], chain);
}

export async function getFeedbackSummary(
  agentWallet: string,
  chain: Chain = DEFAULT_CHAIN,
): Promise<{ total: number; delivered: number; failed: number; deliveryRate: number }> {
  const { data, error } = await supabase
    .from('feedback')
    .select('rating, agent_wallet, consumer_wallet, tx_signature, created_at')
    .eq('chain', chain)
    .eq('agent_wallet', agentWallet);

  if (error) throw error;

  const rows = onePerPayer(await keepPayeeVerifiedFeedback(
    (data ?? []) as { rating: string; agent_wallet: string; consumer_wallet: string; tx_signature: string; created_at: string }[],
    chain,
  ));
  const total = rows.length;
  const delivered = rows.filter((r) => r.rating === 'delivered').length;
  const failed = total - delivered;
  const deliveryRate = total > 0 ? delivered / total : 0;

  return { total, delivered, failed, deliveryRate };
}

export async function getFeedbackRatingsForSignatures(
  txSignatures: string[],
  chain: Chain = DEFAULT_CHAIN,
): Promise<Map<string, 'delivered' | 'failed'>> {
  const out = new Map<string, 'delivered' | 'failed'>();
  if (txSignatures.length === 0) return out;

  for (let i = 0; i < txSignatures.length; i += SIGNATURE_IN_CHUNK) {
    const chunk = txSignatures.slice(i, i + SIGNATURE_IN_CHUNK);
    const { data, error } = await supabase
      .from('feedback')
      .select('tx_signature, rating, agent_wallet, consumer_wallet')
      .eq('chain', chain)
      .in('tx_signature', chunk);

    if (error) throw error;
    const verified = await keepPayeeVerifiedFeedback(
      (data ?? []) as { tx_signature: string; rating: string; agent_wallet: string; consumer_wallet: string }[],
      chain,
    );
    for (const row of verified) {
      if (row.rating === 'delivered' || row.rating === 'failed') {
        out.set(row.tx_signature, row.rating);
      }
    }
  }
  return out;
}

export async function getFeedbackSummariesForWallets(
  agentWallets: string[],
  chain: Chain = DEFAULT_CHAIN,
): Promise<Map<string, { total: number; delivered: number; failed: number; deliveryRate: number }>> {
  const out = new Map<string, { total: number; delivered: number; failed: number; deliveryRate: number }>();
  if (agentWallets.length === 0) return out;

  for (let i = 0; i < agentWallets.length; i += ADDRESS_IN_CHUNK) {
    const chunk = agentWallets.slice(i, i + ADDRESS_IN_CHUNK);
    const { data, error } = await supabase
      .from('feedback')
      .select('agent_wallet, rating, consumer_wallet, tx_signature, created_at')
      .eq('chain', chain)
      .in('agent_wallet', chunk);

    if (error) throw error;
    const verified = onePerPayer(await keepPayeeVerifiedFeedback(
      (data ?? []) as { agent_wallet: string; rating: string; consumer_wallet: string; tx_signature: string; created_at: string }[],
      chain,
    ));
    for (const row of verified) {
      const current = out.get(row.agent_wallet) ?? { total: 0, delivered: 0, failed: 0, deliveryRate: 0 };
      current.total++;
      if (row.rating === 'delivered') current.delivered++;
      else current.failed++;
      current.deliveryRate = current.delivered / current.total;
      out.set(row.agent_wallet, current);
    }
  }
  return out;
}

export async function getScoreHistoriesForWallets(
  walletAddresses: string[],
  sincesDaysAgo = 30,
  maxPerWallet = 30,
  chain: Chain = DEFAULT_CHAIN,
): Promise<Map<string, { score: number; calculated_at: string }[]>> {
  const out = new Map<string, { score: number; calculated_at: string }[]>();
  if (walletAddresses.length === 0) return out;

  const since = new Date(Date.now() - sincesDaysAgo * 24 * 60 * 60 * 1000).toISOString();

  for (let i = 0; i < walletAddresses.length; i += ADDRESS_IN_CHUNK) {
    const chunk = walletAddresses.slice(i, i + ADDRESS_IN_CHUNK);
    const { data, error } = await supabase
      .from('scores')
      .select('wallet_address, score, calculated_at')
      .eq('chain', chain)
      .in('wallet_address', chunk)
      .gte('calculated_at', since)
      .order('calculated_at', { ascending: true });

    if (error) throw error;

    for (const row of (data ?? []) as { wallet_address: string; score: number; calculated_at: string }[]) {
      const list = out.get(row.wallet_address) ?? [];
      list.push({ score: Number(row.score), calculated_at: row.calculated_at });
      out.set(row.wallet_address, list);
    }
  }

  // Trim each list to maxPerWallet (keep last N)
  for (const [addr, list] of out) {
    if (list.length > maxPerWallet) {
      out.set(addr, list.slice(-maxPerWallet));
    }
  }
  return out;
}

export async function hasFeedbackForTx(txSignature: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('feedback')
    .select('id')
    .eq('chain', 'solana')
    .eq('tx_signature', txSignature)
    .limit(1);

  if (error) throw error;
  return (data?.length ?? 0) > 0;
}

export async function getTransactionBySig(txSignature: string, chain: Chain = DEFAULT_CHAIN): Promise<Transaction | null> {
  const { data, error } = await supabase
    .from('transactions')
    .select('*')
    .eq('chain', chain)
    .eq('tx_signature', txSignature)
    .single();

  if (error && error.code === 'PGRST116') return null;
  if (error) throw error;
  return data as Transaction;
}

// --- Successions / Dead Man's Switch (Agent Wills) ---------------------------
//
// AK is read-only over the succession lifecycle (RFC §12 Non-Custody). These
// helpers project the `successions` table for the public Agent Estates feed and
// the per-agent succession endpoint. NEVER write/execute a will here.

/**
 * Read the declared succession plan for one agent. Chain-scoped — (chain,
 * agent_wallet) is the composite PK. Returns null when no will is declared.
 */
export async function getSuccession(
  agentWallet: string,
  chain: Chain = DEFAULT_CHAIN,
): Promise<Succession | null> {
  const { data, error } = await supabase
    .from('successions')
    .select('*')
    .eq('chain', chain)
    .eq('agent_wallet', agentWallet)
    .maybeSingle();

  if (error && error.code !== 'PGRST116') throw error;
  if (!data) return null;
  return data as Succession;
}

export interface ReapableFilters {
  chain?: Chain;
  /** Statuses to include; defaults to the "reapable" set below. */
  statuses?: SuccessionStatus[];
}

export interface ReapablePage {
  successions: Succession[];
  total: number;
}

/** Statuses surfaced in the public Agent Estates feed (estate is claimable). */
export const REAPABLE_STATUSES: SuccessionStatus[] = ['lapsing', 'lapsed', 'executed'];

/**
 * Page the public Agent Estates feed: declared wills whose status is in the
 * reapable set (lapsing/lapsed/executed by default). Ordered by last_heartbeat
 * ascending (most-stale first) so the freshest reapable estates surface up top.
 * Optionally chain-filtered.
 */
export async function getReapableSuccessions(
  limit = 25,
  offset = 0,
  filters: ReapableFilters = {},
): Promise<ReapablePage> {
  if (isHiddenChain(filters.chain)) return { successions: [], total: 0 };
  const statuses = filters.statuses?.length ? filters.statuses : REAPABLE_STATUSES;

  let q = publicChainsOnly(supabase
    .from('successions')
    .select('*', { count: 'exact' })
    .in('status', statuses));

  if (filters.chain) q = q.eq('chain', filters.chain);

  const { data, error, count } = await q
    // NULLs (never any heartbeat) first — those are the stalest of all.
    .order('last_heartbeat_at', { ascending: true, nullsFirst: true })
    .order('agent_wallet', { ascending: true })
    .range(offset, offset + limit - 1);

  if (error) throw error;
  return { successions: (data ?? []) as Succession[], total: count ?? 0 };
}

/**
 * Upsert a declared succession plan. (chain, agent_wallet) is the composite PK,
 * so re-declaring OVERWRITES the prior will (matches the manifest resolver's
 * overwrite-on-refresh convention). On first declaration the status seeds to
 * 'declared'; on re-declaration a non-terminal status is reset to 'declared'
 * (a fresh plan restarts liveness derivation), while terminal states
 * (executed/revoked) are NOT silently re-opened — the caller must clear them.
 *
 * FK pre-create: the wallet row MUST exist (the claim/declare write-path ensures
 * it). This helper does not create the wallet — callers that might race ahead of
 * a wallet row should claim/upsert it first.
 */
export interface UpsertSuccessionInput {
  agentWallet: string;
  chain?: Chain;
  sourceType: SuccessionSourceType;
  intervalSeconds: number;
  heirs: SuccessionHeir[];
  willHash?: string | null;
}

export async function upsertSuccession(input: UpsertSuccessionInput): Promise<void> {
  const chain = input.chain ?? DEFAULT_CHAIN;
  const now = new Date().toISOString();

  // Read prior row to preserve declared_at + first-heartbeat history and to
  // refuse re-opening a terminal will via a plain re-declare.
  const existing = await getSuccession(input.agentWallet, chain);

  const row: Record<string, unknown> = {
    chain,
    agent_wallet: input.agentWallet,
    source_type: input.sourceType,
    interval_seconds: input.intervalSeconds,
    heirs: input.heirs,
    will_hash: input.willHash ?? null,
    status: 'declared' as SuccessionStatus,
    updated_at: now,
  };

  if (!existing) {
    row.declared_at = now;
  } else if (existing.status === 'executed' || existing.status === 'revoked') {
    // Don't resurrect a terminal will through a re-declare; keep the terminal
    // status + its timestamp. The plan fields still update (new heirs/interval).
    row.status = existing.status;
  }

  const { error } = await supabase
    .from('successions')
    .upsert(row, { onConflict: 'chain,agent_wallet' });

  if (error) throw error;

  // Denormalize interval onto the wallet so the Explore filter can read cadence
  // without joining. status/heartbeat_last_at are written by the heartbeat
  // worker; on first declaration seed status='declared' so the badge/feed react
  // immediately.
  const walletPatch: Record<string, unknown> = {
    heartbeat_interval_seconds: input.intervalSeconds,
    updated_at: now,
  };
  if (!existing) walletPatch.succession_status = 'declared';

  const { error: wErr } = await supabase
    .from('wallets')
    .update(walletPatch)
    .eq('chain', chain)
    .eq('address', input.agentWallet);
  if (wErr) throw wErr;
}

/**
 * List declared successions the heartbeat worker should re-evaluate. Excludes
 * terminal states (executed/revoked) — their status is a settled fact and never
 * changes from liveness derivation. Ordered by last_heartbeat ascending (NULLs
 * first) so the stalest agents are processed first under a bounded batch.
 */
export async function listSuccessionsForHeartbeat(
  limit = 500,
  chain?: Chain,
): Promise<Succession[]> {
  if (chain === 'arc') return [];
  let q = supabase
    .from('successions')
    .select('*')
    .not('status', 'in', '("executed","revoked")')
    .neq('chain', 'arc');

  if (chain) q = q.eq('chain', chain);

  const { data, error } = await q
    .order('last_heartbeat_at', { ascending: true, nullsFirst: true })
    .order('agent_wallet', { ascending: true })
    .limit(limit);

  if (error) throw error;
  return (data ?? []) as Succession[];
}

/**
 * Persist a derived liveness read: writes successions.status +
 * last_heartbeat_at (+ lapsed_at when first entering 'lapsed') AND denormalizes
 * succession_status + heartbeat_last_at onto the wallet row in lockstep. Pure
 * status write — never executes or modifies a will. Idempotent.
 */
export interface ApplySuccessionLivenessInput {
  agentWallet: string;
  chain?: Chain;
  status: SuccessionStatus;
  heartbeatLastAt: string | null;
}

export async function applySuccessionLiveness(
  input: ApplySuccessionLivenessInput,
): Promise<void> {
  const chain = input.chain ?? DEFAULT_CHAIN;
  const now = new Date().toISOString();

  const succPatch: Record<string, unknown> = {
    status: input.status,
    last_heartbeat_at: input.heartbeatLastAt,
    updated_at: now,
  };
  // Stamp lapsed_at the moment we first derive 'lapsed' (observation time of the
  // succession condition being met — not a will execution).
  if (input.status === 'lapsed') succPatch.lapsed_at = now;

  const { error } = await supabase
    .from('successions')
    .update(succPatch)
    .eq('chain', chain)
    .eq('agent_wallet', input.agentWallet);
  if (error) throw error;

  const { error: wErr } = await supabase
    .from('wallets')
    .update({
      succession_status: input.status,
      heartbeat_last_at: input.heartbeatLastAt,
      updated_at: now,
    })
    .eq('chain', chain)
    .eq('address', input.agentWallet);
  if (wErr) throw wErr;
}

/**
 * Chain-scoped "last meaningful tx" timestamp for the heartbeat read. Unlike
 * getRecentTransactionsForWallet (address-only), this pins (chain, wallet) so a
 * Celo address never reads an Arc tx under the same 0x string. Returns the
 * newest tx timestamp (ISO) or null when the agent has no indexed activity.
 */
export async function getLastMeaningfulTxAt(
  agentWallet: string,
  chain: Chain = DEFAULT_CHAIN,
): Promise<string | null> {
  const { data, error } = await supabase
    .from('transactions')
    .select('timestamp')
    .eq('chain', chain)
    .eq('wallet_address', agentWallet)
    .order('timestamp', { ascending: false })
    .limit(1);

  if (error) throw error;
  const row = (data ?? [])[0] as { timestamp: string } | undefined;
  return row ? new Date(row.timestamp).toISOString() : null;
}

// --- Bonds / Agent Bonding (read-only projection) ---------------------------
//
// AK never holds the bond and is NEVER the resolution oracle (RFC §12). These
// helpers project the escrow's public lifecycle. Demo/seeded rows carry
// is_demo=true and MUST stay visibly flagged in any payload.

/**
 * All bonds taken out on an agent (the agent is the bonded party), newest
 * first. Chain-scoped via (chain, bonded_agent_wallet) FK.
 */
export async function getBondsForAgent(
  agentWallet: string,
  chain: Chain = DEFAULT_CHAIN,
): Promise<Bond[]> {
  const { data, error } = await supabase
    .from('bonds')
    .select('*')
    .eq('chain', chain)
    .eq('bonded_agent_wallet', agentWallet)
    .order('opened_at', { ascending: false });

  if (error) throw error;
  return (data ?? []) as Bond[];
}

/**
 * Underwriting positions a wallet holds (it backs OTHER agents' bonds), joined
 * to each bond's status/amount so callers can map them into SuretyPosition and
 * render surety activity. Chain-scoped via (chain, underwriter_wallet) FK.
 */
export async function getUnderwriterPositions(
  underwriterWallet: string,
  chain: Chain = DEFAULT_CHAIN,
): Promise<Array<BondUnderwriter & { bond: Bond | null }>> {
  const { data, error } = await supabase
    .from('bond_underwriters')
    .select('*, bonds(*)')
    .eq('chain', chain)
    .eq('underwriter_wallet', underwriterWallet)
    .order('created_at', { ascending: false });

  if (error) throw error;
  return ((data ?? []) as Array<BondUnderwriter & { bonds: Bond | null }>).map((row) => {
    const { bonds, ...rest } = row;
    return { ...rest, bond: bonds ?? null };
  });
}

/**
 * Lloyd's leaderboard read: wallets ranked by Surety Karma (the orthogonal
 * underwriter-quality axis), highest first. Only wallets that have underwritten
 * at least one bond carry a non-null surety_score, so this naturally excludes
 * everyone else. Optionally chain-filtered. Read-only projection of the
 * denormalized surety columns the bond projector maintains.
 */
export interface SuretyLeaderboardFilters {
  chain?: Chain;
}

export interface SuretyLeaderboardPage {
  wallets: Wallet[];
  total: number;
}

export async function getSuretyLeaderboard(
  limit = 25,
  offset = 0,
  filters: SuretyLeaderboardFilters = {},
): Promise<SuretyLeaderboardPage> {
  if (isHiddenChain(filters.chain)) return { wallets: [], total: 0 };
  let q = publicChainsOnly(supabase
    .from('wallets')
    .select('*', { count: 'exact' })
    .not('surety_score', 'is', null));

  if (filters.chain) q = q.eq('chain', filters.chain);

  const { data, error, count } = await q
    .order('surety_score', { ascending: false })
    .order('address', { ascending: true })
    .range(offset, offset + limit - 1);

  if (error) throw error;
  return { wallets: (data ?? []) as Wallet[], total: count ?? 0 };
}

/**
 * Upsert one projected bond row, keyed on (chain, escrow_ref) — the escrow
 * contract/account id is the durable identity of a bond, so re-indexing the same
 * escrow's events is idempotent (open then later resolve updates one row). Never
 * writes funds or triggers resolution — this is a read-only projection of the
 * escrow's public lifecycle. Returns the row's id (needed to attach
 * underwriters).
 *
 * `isDemo` MUST be true for seeded rows so the UI never implies a real on-chain
 * bond before an escrow is deployed.
 */
export interface UpsertBondInput {
  chain?: Chain;
  bondedAgentWallet: string;
  beneficiary: string;
  escrowRef: string;
  taskRef?: string | null;
  amount: number;
  currency?: string;
  status: BondStatus;
  resolutionProofTx?: string | null;
  isDemo?: boolean;
  openedAt?: string | Date;
  resolvedAt?: string | Date | null;
}

export async function upsertBond(input: UpsertBondInput): Promise<string> {
  const chain = input.chain ?? DEFAULT_CHAIN;
  const row: Record<string, unknown> = {
    chain,
    bonded_agent_wallet: input.bondedAgentWallet,
    beneficiary: input.beneficiary,
    escrow_ref: input.escrowRef,
    task_ref: input.taskRef ?? null,
    amount: input.amount,
    currency: input.currency ?? 'USDC',
    status: input.status,
    resolution_proof_tx: input.resolutionProofTx ?? null,
    is_demo: input.isDemo ?? false,
  };
  if (input.openedAt !== undefined) {
    row.opened_at = typeof input.openedAt === 'string' ? input.openedAt : input.openedAt.toISOString();
  }
  if (input.resolvedAt !== undefined && input.resolvedAt !== null) {
    row.resolved_at = typeof input.resolvedAt === 'string' ? input.resolvedAt : input.resolvedAt.toISOString();
  }

  const { data, error } = await supabase
    .from('bonds')
    .upsert(row, { onConflict: 'chain,escrow_ref' })
    .select('id')
    .single();

  if (error) throw error;
  return (data as { id: string }).id;
}

/**
 * Upsert one underwriter position on a bond, keyed on
 * (bond_id, chain, underwriter_wallet). Idempotent re-index: a later resolve
 * stamps `settled` + `premium_earned` on the same row. Surety Karma derivation
 * reads these outcomes — never the underwriter's own Provider/Consumer face.
 */
export interface UpsertBondUnderwriterInput {
  bondId: string;
  chain?: Chain;
  underwriterWallet: string;
  stakeAmount: number;
  premiumEarned?: number | null;
  settled?: boolean;
}

export async function upsertBondUnderwriter(
  input: UpsertBondUnderwriterInput,
): Promise<void> {
  const chain = input.chain ?? DEFAULT_CHAIN;
  const row: Record<string, unknown> = {
    bond_id: input.bondId,
    chain,
    underwriter_wallet: input.underwriterWallet,
    stake_amount: input.stakeAmount,
    settled: input.settled ?? false,
  };
  if (input.premiumEarned !== undefined) row.premium_earned = input.premiumEarned;

  const { error } = await supabase
    .from('bond_underwriters')
    .upsert(row, { onConflict: 'bond_id,chain,underwriter_wallet' });

  if (error) throw error;
}

// --- ERC-8004 Registry Mirror (per-agent, keyed by agent_id) -----------------
//
// Backs the `erc8004_agents` / `erc8004_feedback` tables that let AK match
// 8004scan's per-network agent + feedback totals. Populated by
// src/indexer/erc8004-registry.ts via the injected persist callbacks. The
// `ScannedAgent`/`ScannedFeedback` shapes are imported type-only above.

const ERC8004_UPSERT_CHUNK = 500;

/**
 * Batch-upsert agent rows. Auto-detects whether to write the denormalized
 * feedback columns: the identity pass passes rows with no `feedback` (so those
 * columns keep their DB default / existing value), the feedback re-upsert
 * passes rows that ALL carry `feedback`. Every row in a single call therefore
 * has an identical column set — required for PostgREST's batch ON CONFLICT.
 */
/**
 * Postgres text and jsonb cannot hold U+0000, so one NUL anywhere in a row
 * rejects the whole upsert batch. Registry data is attacker-controlled
 * (on-chain tokenURI bytes, feedback tags, remote registration JSON), so strip
 * NUL from every string and object key before writing. Celo agent 10220's
 * binary tokenURI froze the Celo registry cursor for days (2026-12-02).
 */
function stripNul<T>(value: T): T {
  if (typeof value === 'string') return value.replace(/\u0000/g, '') as T;
  if (Array.isArray(value)) return value.map(stripNul) as T;
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k.replace(/\u0000/g, ''), stripNul(v)]),
    ) as T;
  }
  return value;
}

export async function upsertErc8004Agents(chain: string, agents: ScannedAgent[]): Promise<number> {
  if (agents.length === 0) return 0;
  const nowIso = new Date().toISOString();
  const withFeedback = agents.every((a) => a.feedback != null);

  // An unreachable registration is this run's failure to read an off-chain
  // metadata host — never evidence that a stored registration disappeared.
  // Read the stored registration block for such rows and write it back, so
  // persisting unreachable members cannot clobber previously fetched metadata.
  const unreachableIds = agents
    .filter((a) => a.registrationStatus === 'unreachable')
    .map((a) => a.agentId);
  const stored = new Map<number, { registration: AgentRegistrationFile | null; registration_status: string; metadata_score: number }>();
  for (let i = 0; i < unreachableIds.length; i += ADDRESS_IN_CHUNK) {
    const chunk = unreachableIds.slice(i, i + ADDRESS_IN_CHUNK);
    const { data, error } = await supabase
      .from('erc8004_agents')
      .select('agent_id, registration, registration_status, metadata_score')
      .eq('chain', chain)
      .in('agent_id', chunk);
    if (error) throw error;
    for (const row of (data ?? []) as Array<{ agent_id: number; registration: AgentRegistrationFile | null; registration_status: string; metadata_score: number | null }>) {
      stored.set(row.agent_id, {
        registration: row.registration, registration_status: row.registration_status,
        metadata_score: row.metadata_score ?? 0,
      });
    }
  }

  const rows = agents.map((a) => {
    const row: Record<string, unknown> = {
      chain,
      agent_id: a.agentId,
      owner: a.owner,
      agent_wallet: a.agentWallet,
      token_uri: a.tokenURI,
      registration: a.registration ?? null,
      registration_status: a.registrationStatus,
      metadata_score: a.metadataScore,
      last_indexed_at: nowIso,
    };
    // Retain the stored registration as one unit (registration + status +
    // metadata_score describe the same saved read); on-chain identity columns
    // stay fresh. Nothing stored to retain → persist the unreachable row as-is.
    const prior = a.registrationStatus === 'unreachable' ? stored.get(a.agentId) : undefined;
    if (prior?.registration != null) {
      row.registration = prior.registration;
      row.registration_status = prior.registration_status;
      row.metadata_score = prior.metadata_score;
    }
    // Only chains that HAVE a distinct identity object (Solana's asset NFT) set
    // this. Writing it unconditionally would blank the column on every
    // Celo/Arc/Stellar re-scan, which is why it is conditional rather than
    // `a.assetAddress ?? null`.
    if (a.assetAddress != null) row.asset_address = a.assetAddress;
    if (withFeedback) {
      row.feedback_count = a.feedback!.count;
      row.feedback_sum = a.feedback!.sum;
      row.feedback_avg = a.feedback!.avg;
    }
    return stripNul(row);
  });

  let written = 0;
  for (let i = 0; i < rows.length; i += ERC8004_UPSERT_CHUNK) {
    const part = rows.slice(i, i + ERC8004_UPSERT_CHUNK);
    const { error } = await supabase
      .from('erc8004_agents')
      .upsert(part, { onConflict: 'chain,agent_id' });
    if (error) throw error;
    written += part.length;
  }
  return written;
}

/** Batch-upsert feedback records (one row per ReputationRegistry record). */
export async function upsertErc8004Feedback(chain: string, feedback: ScannedFeedback[]): Promise<number> {
  if (feedback.length === 0) return 0;
  const nowIso = new Date().toISOString();
  const rows = feedback.map((f) => ({
    chain,
    agent_id: f.agentId,
    client: f.client,
    feedback_index: f.feedbackIndex,
    raw_value: f.rawValue,
    value: f.value,
    value_decimals: f.valueDecimals,
    tag1: f.tag1,
    tag2: f.tag2,
    revoked: f.revoked,
    indexed_at: nowIso,
  })).map(stripNul);

  let written = 0;
  for (let i = 0; i < rows.length; i += ERC8004_UPSERT_CHUNK) {
    const part = rows.slice(i, i + ERC8004_UPSERT_CHUNK);
    const { error } = await supabase
      .from('erc8004_feedback')
      .upsert(part, { onConflict: 'chain,agent_id,client,feedback_index' });
    if (error) throw error;
    written += part.length;
  }
  return written;
}

/**
 * Per-chain registry totals (agents + feedback records) via HEAD counts — no
 * row scan, so it stays cheap as the mirror grows. Returns one entry per chain
 * that has at least one agent row.
 */
export async function getRegistryStats(
  chains: string[] = ['celo', 'stellar', 'arc-mainnet', 'robinhood'],
): Promise<{ chain: string; agents: number; feedbacks: number }[]> {
  const out: { chain: string; agents: number; feedbacks: number }[] = [];
  for (const chain of chains) {
    const [agentsRes, fbRes] = await Promise.all([
      supabase.from('erc8004_agents').select('*', { count: 'exact', head: true }).eq('chain', chain),
      supabase.from('erc8004_feedback').select('*', { count: 'exact', head: true }).eq('chain', chain),
    ]);
    const agents = agentsRes.count ?? 0;
    const feedbacks = fbRes.count ?? 0;
    if (agents > 0 || feedbacks > 0) out.push({ chain, agents, feedbacks });
  }
  return out;
}

// --- Arc grant-demo dashboard -------------------------------------------------
// Pure aggregators live in lib/arc-dashboard-stats.ts. This function only does
// bounded, chain-filtered reads (never full-table scans) and degrades best-effort
// like getStats — a missing table never 500s the /arc page.

/** Cap row streams so a runaway Arc testnet flood cannot blow statement timeout. */
const ARC_DASH_TX_LIMIT = 10_000;
const ARC_DASH_SIGNAL_LIMIT = 5_000;
const ARC_DASH_RECENT_LIMIT = 8;
// Plain-transfer rows scanned to find agent-to-agent payments before the
// registered-payee filter. Bounded: Arc testnet transfer volume is high, but we
// only need the most-recent handful whose payee is a registered agent.
const ARC_DASH_AGENT_PAY_SCAN = 500;
/** Registered-agent addresses pulled from the mirror to filter agent payments. */
const ARC_DASH_MIRROR_LIMIT = 50_000;
/** ERC-8183 escrow facilitator — the marker distinguishing escrow settlements
 *  from plain USDC transfers in the `transactions` table. Hardcoded to avoid a
 *  db/client <-> indexer import cycle. */
const ARC_ESCROW_FACILITATOR = '0x0747EEf0706327138c69792bF28Cd525089e4583';
/** Arc USDC ERC-20 — the facilitator arc-transfers.ts stamps on plain transfers. */
const ARC_USDC_FACILITATOR = '0x3600000000000000000000000000000000000000';

export type { ArcDashboardStats };

/**
 * AK-scored Arc dashboard payload for /arc. Matched ERC-8183 settlements first;
 * registry mirror is secondary (farmed-heavy on testnet). Never throws.
 */
export async function getArcDashboardStats(): Promise<ArcDashboardStats> {
  // Registry secondary — independent failure domain.
  let registry = { agents: 0, feedbacks: 0 };
  try {
    const rows = await getRegistryStats(['arc']);
    if (rows[0]) registry = { agents: rows[0].agents, feedbacks: rows[0].feedbacks };
  } catch (err) {
    console.warn('[db] getArcDashboardStats registry:', err instanceof Error ? err.message : err);
  }

  // Matched settlements = ERC-8183 escrow only. Scoped by facilitator, not just
  // chain='arc' — arc-transfers.ts also writes `transactions` rows (plain USDC
  // transfers, e.g. AgentStack nanopayments) so Tier-2 scoring picks them up;
  // without this filter they'd silently inflate this KPI's meaning.
  let txRows: ArcTxAggRow[] = [];
  try {
    const { data, error } = await supabase
      .from('transactions')
      .select('amount, wallet_address, counterparty')
      .eq('chain', 'arc')
      .eq('facilitator', ARC_ESCROW_FACILITATOR)
      .limit(ARC_DASH_TX_LIMIT);
    if (error) {
      console.warn('[db] getArcDashboardStats transactions:', error.message);
    } else {
      txRows = (data ?? []) as ArcTxAggRow[];
    }
  } catch (err) {
    console.warn('[db] getArcDashboardStats transactions:', err instanceof Error ? err.message : err);
  }

  // Provider-face settlement receipts drive quality + agentsWithReceipts.
  let signalRows: ArcSignalAggRow[] = [];
  try {
    const { data, error } = await supabase
      .from('signal_events')
      .select('agent_wallet, kind, face, signed_by, payload')
      .eq('chain', 'arc')
      .eq('kind', ERC8183_SETTLED_KIND)
      .eq('face', 'provider')
      .limit(ARC_DASH_SIGNAL_LIMIT);
    if (error) {
      console.warn('[db] getArcDashboardStats signals:', error.message);
    } else {
      signalRows = (data ?? []) as ArcSignalAggRow[];
    }
  } catch (err) {
    console.warn('[db] getArcDashboardStats signals:', err instanceof Error ? err.message : err);
  }

  // Recent matched settlements for the activity table — ESCROW ONLY (facilitator
  // scope), so the table matches its "ERC-8183 job escrow" header and the KPIs
  // above. Without the facilitator filter it leaked plain transfers here.
  type RecentRaw = {
    tx_signature: string;
    wallet_address: string;
    counterparty?: string | null;
    amount: number | string;
    timestamp: string;
  };
  let recentRaw: RecentRaw[] = [];
  try {
    const { data, error } = await supabase
      .from('transactions')
      .select('tx_signature, wallet_address, counterparty, amount, timestamp')
      .eq('chain', 'arc')
      .eq('facilitator', ARC_ESCROW_FACILITATOR)
      .order('timestamp', { ascending: false })
      .limit(ARC_DASH_RECENT_LIMIT);
    if (error) {
      console.warn('[db] getArcDashboardStats recent:', error.message);
    } else {
      recentRaw = (data ?? []) as RecentRaw[];
    }
  } catch (err) {
    console.warn('[db] getArcDashboardStats recent:', err instanceof Error ? err.message : err);
  }

  // Recent AGENT-TO-AGENT payments — plain USDC transfers (facilitator = USDC
  // token) whose payee is a registered ERC-8004 agent. Two bounded reads +
  // pure JS filter (filterAgentPayments): the mirror-membership test drops
  // testnet transfer noise (0 noise payees are registered). This is where
  // AgentStack (Circle Wallets) nanopayments surface on /arc.
  const registeredWallets = new Set<string>();
  try {
    const { data, error } = await supabase
      .from('erc8004_agents')
      .select('agent_wallet, owner')
      .eq('chain', 'arc')
      .limit(ARC_DASH_MIRROR_LIMIT);
    if (error) {
      console.warn('[db] getArcDashboardStats mirror:', error.message);
    } else {
      for (const r of data ?? []) {
        const w = (r.agent_wallet as string | null)?.trim().toLowerCase();
        const o = (r.owner as string | null)?.trim().toLowerCase();
        if (w) registeredWallets.add(w);
        if (o) registeredWallets.add(o);
      }
    }
  } catch (err) {
    console.warn('[db] getArcDashboardStats mirror:', err instanceof Error ? err.message : err);
  }

  let agentPayRaw: RecentRaw[] = [];
  if (registeredWallets.size > 0) {
    try {
      const { data, error } = await supabase
        .from('transactions')
        .select('tx_signature, wallet_address, counterparty, amount, timestamp')
        .eq('chain', 'arc')
        .eq('facilitator', ARC_USDC_FACILITATOR)
        .order('timestamp', { ascending: false })
        .limit(ARC_DASH_AGENT_PAY_SCAN);
      if (error) {
        console.warn('[db] getArcDashboardStats agentPayments:', error.message);
      } else {
        agentPayRaw = (data ?? []) as RecentRaw[];
      }
    } catch (err) {
      console.warn('[db] getArcDashboardStats agentPayments:', err instanceof Error ? err.message : err);
    }
  }

  const txAgg = aggregateArcTransactions(txRows);
  const quality = aggregateArcQuality(signalRows);
  // Prefer signal-based provider count; fall back to tx-side distinct if signals
  // empty but txs exist (partial index lag).
  const fromSignals = countAgentsWithReceipts(signalRows);
  const agentsWithReceipts = fromSignals > 0 ? fromSignals : txAgg.distinctAgents;
  const agentPayments = filterAgentPayments(agentPayRaw, registeredWallets, ARC_DASH_RECENT_LIMIT);

  // Empty only when there's NOTHING to show — escrow settlements, receipt
  // signals, AND agent-to-agent payments all absent. Agent payments alone keep
  // the page non-empty (escrow KPIs legitimately stay 0 — they're escrow-scoped).
  if (txAgg.matchedSettlements === 0 && signalRows.length === 0 && agentPayments.length === 0) {
    return emptyArcDashboardStats(registry);
  }

  return {
    matchedSettlements: txAgg.matchedSettlements,
    volumeUsdc: txAgg.volumeUsdc,
    agentsWithReceipts,
    quality,
    recent: mapRecentSettlements(recentRaw),
    agentPayments,
    registry,
    empty: txAgg.matchedSettlements === 0,
  };
}

/** Highest agent_id already mirrored for a chain (0 if none) — drives the
 *  incremental scan that only reads ids past the last sweep. */
export async function getMaxErc8004AgentId(chain: string): Promise<number> {
  const { data, error } = await supabase
    .from('erc8004_agents')
    .select('agent_id')
    .eq('chain', chain)
    .order('agent_id', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data ? Number((data as { agent_id: number }).agent_id) : 0;
}

/** Read a single cached registry agent row (used by the agent-resolve route). */
/**
 * The ONE canonical Solana 8004 agent asset for a wallet: its oldest
 * registration (lowest agent_id) among agents whose agent_wallet — owner when
 * none is set — is the wallet. One asset, not all of them: a wallet can be
 * handed any number of agent NFTs, and each would be another AK write and read.
 * 8004-solana keys feedback on the asset, never on the wallet.
 */
export async function getSolanaAgentAsset(wallet: string): Promise<string | null> {
  const { data, error } = await supabase
    .from('erc8004_agents')
    .select('asset_address')
    .eq('chain', 'solana')
    .eq('agent_wallet', wallet)
    .not('asset_address', 'is', null)
    .order('agent_id', { ascending: true })
    .limit(1);
  if (error) throw error;
  return ((data ?? []) as { asset_address: string | null }[])[0]?.asset_address ?? null;
}

export async function getErc8004Agent(
  chain: string, agentId: number,
): Promise<Record<string, unknown> | null> {
  const { data, error } = await supabase
    .from('erc8004_agents')
    .select('*')
    .eq('chain', chain)
    .eq('agent_id', agentId)
    .maybeSingle();
  if (error) throw error;
  return (data as Record<string, unknown>) ?? null;
}

/**
 * Find the best ERC-8004 registry agent an EVM address controls (as owner or
 * agentWallet) across Celo + Arc, ranked by metadata score. Lets address-only
 * surfaces (the OG image, which never sees `?agentId=`) resolve a registry agent
 * that isn't in `wallets`. Fleet owners control many — we surface the top one.
 */
export async function getErc8004AgentByAddress(
  address: string,
): Promise<{ row: Record<string, unknown>; chain: string } | null> {
  const lc = address.toLowerCase();
  const { data, error } = await supabase
    .from('erc8004_agents')
    .select('*')
    .eq('chain', 'celo')
    .or(`owner.eq.${lc},agent_wallet.eq.${lc}`)
    .order('metadata_score', { ascending: false })
    .limit(1);
  if (error) throw error;
  const row = data?.[0] as Record<string, unknown> | undefined;
  return row ? { row, chain: String(row.chain) } : null;
}

// --- ERC-8004 AK-connected feedback ------------------------------------------
//
// The feedback AgentKarma is directly involved in on an EVM 8004 chain:
//   1. AK's own algorithmic metadata-quality attestations (AK_METADATA_TAG1),
//      signed by an AK rater wallet (AK_RATER_ADDRESSES).
//   2. Independent reviews published through AK's give-feedback UX
//      (AK_REVIEW_TAG1) — any connected wallet; AK-connected by scheme.
// Backs the "feedback AK made" list on /celo. Reads the registry mirror only
// (no live RPC) and joins each target agent to a display name + headline stats.

export interface AkConnectedFeedback {
  agentId: number;
  /** 'metadata' = AK's algorithmic attestation; 'review' = independent rater via AK UX. */
  kind: 'metadata' | 'review';
  /** Scheme tag1 — 'agentkarma_metadata' | 'agentkarma_review'. The open scheme name. */
  tag1: string;
  /** Scheme version tag2 — e.g. 'v0.1'. */
  tag2: string;
  /**
   * Per-(agent, client) sequential counter from readAllFeedback. NOT a tx hash —
   * the contract view returns no hash or block, so this is the only on-chain
   * identifier we can surface per record. Pairs with (agentId, client) to locate
   * the exact attestation in the registry.
   */
  feedbackIndex: number;
  /** Normalized value = raw / 10^valueDecimals. 0–100 scale for both schemes. */
  value: number;
  revoked: boolean;
  /** Rater address — an AK wallet for `metadata`, the third-party rater for `review`. */
  client: string;
  /** Target agent: registry display name + the /agent link address, when mirrored. */
  targetName: string | null;
  targetAddress: string | null;
  /** Target agent's headline metadata score (0–100) and total feedback count. */
  targetMetadataScore: number | null;
  targetFeedbackCount: number | null;
  /**
   * AK's CURRENT (v0.2) metadata-quality assessment, recomputed deterministically
   * from the target's mirrored registration JSON + token_uri. This is the
   * "why did it get this score" breakdown for the /celo per-agent disclosure.
   * It is the LIVE rubric output and may differ from the on-chain `value`
   * (which can be a v0.1 attestation) — that divergence is honest, not a bug.
   * null when the registration isn't mirrored (can't recompute).
   */
  currentAssessment: {
    /** Scheme version of the rubric used to compute `result` (AK_VALIDATOR.scheme.tag2). */
    schemeVersion: string;
    result: MetadataQualityResult;
  } | null;
}

export async function getAkConnectedFeedback(
  chain: 'celo' | 'arc',
): Promise<AkConnectedFeedback[]> {
  const { data, error } = await supabase
    .from('erc8004_feedback')
    .select('agent_id, client, feedback_index, value, value_decimals, tag1, tag2, revoked')
    .eq('chain', chain)
    .in('tag1', [AK_METADATA_TAG1, AK_REVIEW_TAG1]);
  if (error) throw error;

  const akRaters = new Set(AK_RATER_ADDRESSES); // already lowercased
  const rows = ((data ?? []) as Array<{
    agent_id: number; client: string; feedback_index: number | null;
    value: number | string | null;
    value_decimals: number | null; tag1: string; tag2: string; revoked: boolean;
  }>).filter(
    // A metadata record only counts as AK's when an AK wallet signed it; a review
    // is AK-connected by virtue of the scheme, whoever the rater is.
    (r) => r.tag1 === AK_REVIEW_TAG1 || akRaters.has(String(r.client).toLowerCase()),
  );
  if (rows.length === 0) return [];

  // Resolve each target agent's name + display address + headline stats from the
  // mirror. Chunk defensively though AK-rated ids are few (URI cap, ADDRESS_IN_CHUNK).
  const ids = [...new Set(rows.map((r) => r.agent_id))];
  const meta = new Map<number, {
    name: string | null; address: string | null; score: number | null; count: number | null;
    assessment: AkConnectedFeedback['currentAssessment'];
  }>();
  for (let i = 0; i < ids.length; i += ADDRESS_IN_CHUNK) {
    const chunk = ids.slice(i, i + ADDRESS_IN_CHUNK);
    const { data: agents, error: aErr } = await supabase
      .from('erc8004_agents')
      .select('agent_id, owner, agent_wallet, registration, token_uri, metadata_score, feedback_count')
      .eq('chain', chain)
      .in('agent_id', chunk);
    if (aErr) throw aErr;
    for (const a of (agents ?? []) as Array<{
      agent_id: number; owner: string; agent_wallet: string | null;
      registration: AgentRegistrationFile | null; token_uri: string | null;
      metadata_score: number | null; feedback_count: number | null;
    }>) {
      // Same effective-address rule as explore_agents: a never-set agent wallet reads as the
      // zero address — fall back to the owner so we never link 0x000…000.
      const aw = a.agent_wallet;
      const address = aw && aw.toLowerCase() !== ZERO_ADDRESS ? aw : a.owner;
      // Recompute the CURRENT (v0.2) breakdown deterministically from the
      // mirrored registration JSON + token_uri (for tamperResistance). Pure +
      // network-free, so it's safe to do inline server-side per /celo render.
      // No registration mirrored → no recompute (assessment stays null).
      const assessment = a.registration
        ? {
            schemeVersion: AK_VALIDATOR.scheme.tag2,
            result: scoreMetadataQuality({
              registration: a.registration,
              tokenURI: a.token_uri ?? undefined,
            }),
          }
        : null;
      meta.set(Number(a.agent_id), {
        name: a.registration?.name ?? null,
        address: address ?? null,
        score: a.metadata_score ?? null,
        count: a.feedback_count ?? null,
        assessment,
      });
    }
  }

  return rows
    .map((r) => {
      const m = meta.get(r.agent_id);
      return {
        agentId: r.agent_id,
        kind: (r.tag1 === AK_REVIEW_TAG1 ? 'review' : 'metadata') as 'metadata' | 'review',
        tag1: r.tag1,
        tag2: r.tag2,
        feedbackIndex: Number(r.feedback_index ?? 0),
        value: Number(r.value ?? 0) / 10 ** (r.value_decimals ?? 0),
        revoked: r.revoked,
        client: r.client,
        targetName: m?.name ?? null,
        targetAddress: m?.address ?? null,
        targetMetadataScore: m?.score ?? null,
        targetFeedbackCount: m?.count ?? null,
        currentAssessment: m?.assessment ?? null,
      };
    })
    // Live records first, then highest AK score; stable tiebreak on agentId.
    .sort((a, b) =>
      Number(a.revoked) - Number(b.revoked) || b.value - a.value || a.agentId - b.agentId,
    );
}

// --- x402 Payee Discovery (endpoint-driven self-seeder) ----------------------
//
// Backs scripts/celo-x402-discover-payees.ts + the indexer's facilitator-set
// union. See `celo_x402_payees` in schema.ts for the attribution-poisoning
// rationale behind `verified`.

/** One registry agent row reduced to the fields the payee probe needs. */
export interface Erc8004AgentLite {
  agent_id: number;
  owner: string;
  agent_wallet: string | null;
  registration: unknown | null;
}

/**
 * Page through the registry mirror for a chain, agent_id ascending. Selects
 * only the columns the endpoint probe needs (id, owner, agentWallet,
 * registration JSON). `pageSize` rows from `offset`; an empty array ends the
 * walk. ascending by agent_id so a bounded sample is deterministic + resumable.
 */
export async function listErc8004AgentsPage(
  chain: Chain,
  offset: number,
  pageSize: number,
): Promise<Erc8004AgentLite[]> {
  const { data, error } = await supabase
    .from('erc8004_agents')
    .select('agent_id, owner, agent_wallet, registration')
    .eq('chain', chain)
    .order('agent_id', { ascending: true })
    .range(offset, offset + pageSize - 1);
  if (error) throw error;
  return (data as Erc8004AgentLite[]) ?? [];
}

export interface UpsertCeloX402PayeeInput {
  /** EVM payee address (lowercased on write). */
  address: string;
  sourceAgentId: number | null;
  endpoint: string | null;
  /** Resolved Celo stablecoin contract address. */
  asset: string | null;
  /** Raw x402 network value (e.g. eip155:42220). */
  network: string | null;
  /** Self-payee (controlled by the source agent) → indexer-eligible. */
  verified: boolean;
}

/**
 * Upsert one discovered x402 payee, keyed (chain, address). Re-discovery bumps
 * `last_seen_at` and refreshes provenance. `verified` reflects the latest probe:
 * a previously-unverified address that is later self-attested by its controlling
 * agent flips to true (and vice-versa — a victim address re-declared by a
 * different agent stays false). Always writes the lowercased address so the
 * indexer's lowercased match set keys cleanly.
 */
export async function upsertCeloX402Payee(
  input: UpsertCeloX402PayeeInput,
  chain: Chain = 'celo',
): Promise<void> {
  const nowIso = new Date().toISOString();
  const { error } = await supabase
    .from('celo_x402_payees')
    .upsert(
      {
        chain,
        address: input.address.toLowerCase(),
        source_agent_id: input.sourceAgentId,
        endpoint: input.endpoint,
        asset: input.asset ? input.asset.toLowerCase() : null,
        network: input.network,
        verified: input.verified,
        last_seen_at: nowIso,
      },
      { onConflict: 'chain,address' },
    );
  if (error) throw error;
}

/**
 * Lowercased set of VERIFIED (self-payee) discovered payee addresses for a
 * chain — the only rows safe to feed the settlement indexer. Cross-address
 * (verified=false) declarations are excluded so a poisoned `payTo` can never
 * silently make AK index a victim's transfers.
 */
export async function getDiscoveredCeloX402Payees(
  chain: Chain = 'celo',
): Promise<Set<string>> {
  const { data, error } = await supabase
    .from('celo_x402_payees')
    .select('address')
    .eq('chain', chain)
    .eq('verified', true);
  if (error) throw error;
  const set = new Set<string>();
  for (const row of (data as { address: string }[]) ?? []) {
    set.add(row.address.toLowerCase());
  }
  return set;
}

/**
 * Insert relayer-mode Celo x402 settlements into the quarantine table
 * (`celo_x402_settlements`), ON CONFLICT DO NOTHING on (chain, tx_hash,
 * log_index) so a re-scanned window is idempotent. Returns rows submitted.
 */
export async function insertCeloX402Settlements(
  settlements: CeloX402Settlement[],
  chain: Chain = 'celo',
): Promise<number> {
  if (settlements.length === 0) return 0;
  const rows = settlements.map((s) => ({
    chain,
    tx_hash: s.txHash.toLowerCase(),
    log_index: s.logIndex,
    block_number: Number(s.blockNumber),
    block_time: s.blockTime,
    relayer: s.relayer,
    token: s.token,
    symbol: s.symbol,
    payer: s.payer,
    payee: s.payee,
    amount_raw: s.rawValue.toString(),
    amount: s.value,
  }));
  await withTransientDbRetry(async () => {
    const { error } = await supabase
      .from('celo_x402_settlements')
      .upsert(rows, { onConflict: 'chain,tx_hash,log_index', ignoreDuplicates: true });
    if (error) throw error;
  });
  return rows.length;
}

/** Newest `block_time` in the settlement quarantine, or null when it is empty. */
export async function getCeloX402MaxBlockTime(chain: Chain = 'celo'): Promise<string | null> {
  const { data, error } = await supabase
    .from('celo_x402_settlements')
    .select('block_time')
    .eq('chain', chain)
    .order('block_time', { ascending: false })
    .limit(1);
  if (error) throw error;
  return (data as { block_time: string }[] | null)?.[0]?.block_time ?? null;
}

/**
 * Quarantined settlements with `fromExclusive < block_time ≤ toInclusive`
 * (`fromExclusive` null = from the start), oldest first. Paged past PostgREST's
 * response cap; the upper bound is fixed, so offsets cannot shift under new
 * inserts. Feeds the promotion step's cycle graph.
 */
export async function getCeloX402Settlements(
  fromExclusive: string | null,
  toInclusive: string,
  chain: Chain = 'celo',
): Promise<import('@/indexer/celo-x402-promotion').QuarantinedSettlement[]> {
  const pageSize = 1000;
  const rows: import('@/indexer/celo-x402-promotion').QuarantinedSettlement[] = [];
  for (let offset = 0; ; offset += pageSize) {
    const page = await withTransientDbRetry(async () => {
      let query = supabase
        .from('celo_x402_settlements')
        .select('tx_hash, log_index, block_time, relayer, payer, payee, amount')
        .eq('chain', chain)
        .lte('block_time', toInclusive);
      if (fromExclusive != null) query = query.gt('block_time', fromExclusive);
      const { data, error } = await query
        .order('block_time', { ascending: true })
        .order('tx_hash', { ascending: true })
        .order('log_index', { ascending: true })
        .range(offset, offset + pageSize - 1);
      if (error) throw error;
      return (data ?? []) as import('@/indexer/celo-x402-promotion').QuarantinedSettlement[];
    });
    rows.push(...page);
    if (page.length < pageSize) return rows;
  }
}

/** `transactions` rows on one payer → payee edge: promoted settlements a later cycle now flags. */
export async function countCeloX402PromotedOnEdge(
  payer: string,
  payee: string,
  chain: Chain = 'celo',
): Promise<number> {
  const { count, error } = await supabase
    .from('transactions')
    .select('id', { count: 'exact', head: true })
    .eq('chain', chain)
    .eq('wallet_address', payer.toLowerCase())
    .eq('counterparty', payee.toLowerCase());
  if (error) throw error;
  return count ?? 0;
}

/** Saved registry feedback, including revoked records, for read-only archives. */
export async function getErc8004Feedback(
  chain: Chain,
  agentId: number,
): Promise<import('./schema').Erc8004Feedback[]> {
  const rows: import('./schema').Erc8004Feedback[] = [];
  const pageSize = 500;
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await supabase
      .from('erc8004_feedback')
      .select('*')
      .eq('chain', chain)
      .eq('agent_id', agentId)
      .order('client', { ascending: true })
      .order('feedback_index', { ascending: true })
      .range(offset, offset + pageSize - 1);
    if (error) throw error;
    const page = (data ?? []) as import('./schema').Erc8004Feedback[];
    rows.push(...page);
    if (page.length < pageSize) return rows;
  }
}

// --- Agent Bond (slashable self-stake, stellar-testnet) ----------------------
// Written by src/indexer/stellar-agent-bond.ts; read by scoring and
// /api/v2/agent-bond. Scoring reads the event log directly (not the 200-row
// signal window) so an old slash can never fall out of the score.

export async function insertAgentBondEvents(rows: AgentBondEventRow[]): Promise<number> {
  if (rows.length === 0) return 0;
  return withTransientDbRetry(async () => {
    const { data, error } = await supabase
      .from('agent_bond_events')
      .upsert(rows, { onConflict: 'chain,contract_id,event_id', ignoreDuplicates: true })
      .select('event_id');
    if (error) throw error;
    return data?.length ?? 0;
  });
}

export async function upsertAgentBonds(rows: AgentBondRow[]): Promise<void> {
  if (rows.length === 0) return;
  await withTransientDbRetry(async () => {
    const { error } = await supabase
      .from('agent_bonds')
      .upsert(rows.map((r) => ({ ...r, updated_at: new Date().toISOString() })), { onConflict: 'chain,contract_id,agent_id' });
    if (error) throw error;
  });
}

export async function getAgentBondPriors(
  contractId: string,
  agentIds: number[],
): Promise<Map<string, Pick<AgentBondRow, 'unlock_at' | 'slashed_total' | 'first_deposit_at'>>> {
  const out = new Map<string, Pick<AgentBondRow, 'unlock_at' | 'slashed_total' | 'first_deposit_at'>>();
  if (agentIds.length === 0) return out;
  const { data, error } = await supabase
    .from('agent_bonds')
    .select('agent_id, unlock_at, slashed_total, first_deposit_at')
    .eq('chain', 'stellar-testnet')
    .eq('contract_id', contractId)
    .in('agent_id', agentIds);
  if (error) throw error;
  for (const r of data ?? []) {
    out.set(`${contractId}:${r.agent_id}`, {
      unlock_at: r.unlock_at,
      slashed_total: String(r.slashed_total),
      first_deposit_at: r.first_deposit_at,
    });
  }
  return out;
}

/** Every agent_id with a stored bond on this contract (reconcile input), paged. */
export async function getAgentBondIds(contractId: string): Promise<number[]> {
  const PAGE = 500; // under PostgREST max_rows so a full page is never silently cut
  const ids: number[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase.from('agent_bonds').select('agent_id')
      .eq('chain', 'stellar-testnet').eq('contract_id', contractId)
      .order('agent_id', { ascending: true }).range(from, from + PAGE - 1);
    if (error) throw error;
    ids.push(...(data ?? []).map((r) => r.agent_id as number));
    if (!data || data.length < PAGE) return ids;
  }
}

/** Distinct owners with a bond event in the last 31 days (seasoning still moving). */
export async function getAgentBondSeasoningOwners(contractId: string, nowMs: number = Date.now()): Promise<string[]> {
  const since = new Date(nowMs - (AGENT_BOND_SEASON_DAYS + 1) * DAY_MS).toISOString();
  const { data, error } = await supabase.from('agent_bond_events').select('owner_wallet')
    .eq('chain', 'stellar-testnet').eq('contract_id', contractId).gt('ledger_closed_at', since)
    .order('ledger', { ascending: false }).limit(1000);
  if (error) throw error;
  return [...new Set((data ?? []).map((r) => r.owner_wallet as string))];
}

export interface AgentBondView {
  bond: AgentBondRow | null;
  slashes: Pick<AgentBondEventRow, 'amount' | 'evidence' | 'evidence_id' | 'slasher' | 'tx_hash' | 'ledger_closed_at'>[];
}

export async function getAgentBond(contractId: string, agentId: number): Promise<AgentBondView> {
  const [bond, slashes] = await Promise.all([
    // ::text keeps numeric(30,7) as exact 7-decimal strings, the API's contract;
    // PostgREST would otherwise send JSON numbers ("5" instead of "5.0000000").
    supabase.from('agent_bonds')
      .select('chain, contract_id, agent_id, owner_wallet, bonded:bonded::text, unbonding:unbonding::text, unlock_at, slashed_total:slashed_total::text, first_deposit_at, last_ledger')
      .eq('chain', 'stellar-testnet').eq('contract_id', contractId).eq('agent_id', agentId).maybeSingle(),
    supabase.from('agent_bond_events').select('amount:amount::text, evidence, evidence_id, slasher, tx_hash, ledger_closed_at')
      .eq('chain', 'stellar-testnet').eq('contract_id', contractId).eq('agent_id', agentId).eq('kind', 'slashed')
      .order('ledger', { ascending: false }).limit(50),
  ]);
  if (bond.error) throw bond.error;
  if (slashes.error) throw slashes.error;
  return { bond: (bond.data as AgentBondRow | null) ?? null, slashes: slashes.data ?? [] };
}

/**
 * Scoring input for one wallet. Null off stellar-testnet or with no bond.
 * Every read is bounded, and fails CLOSED: the last slash is one row (it can
 * never fall out of a window), and a bond with more than
 * AGENT_BOND_WINDOW_EVENT_CAP events in the seasoning window counts 0.
 */
export async function getAgentBondInput(
  wallet: string,
  chain: Chain,
  contractId: string,
  nowMs: number = Date.now(),
): Promise<AgentBondInput | null> {
  if (chain !== AGENT_BOND_SCORING_CHAIN) return null;
  // ::text keeps numeric(30,7) exact; PostgREST would otherwise send JSON numbers (floats).
  const base = () => supabase.from('agent_bond_events')
    .select('bonded:bonded::text, unbonding:unbonding::text, amount:amount::text')
    .eq('chain', chain).eq('contract_id', contractId);
  const stroops = (r: { bonded: string; unbonding: string; amount: string }) => ({
    bonded: usdcToUnits(r.bonded), unbonding: usdcToUnits(r.unbonding), amount: usdcToUnits(r.amount),
  });

  const { data: bonds, error } = await supabase.from('agent_bonds')
    .select('agent_id, bonded:bonded::text, unbonding:unbonding::text, slashed_total:slashed_total::text')
    .eq('chain', chain).eq('contract_id', contractId).eq('owner_wallet', wallet);
  if (error) throw error;
  if (!bonds || bonds.length === 0) return null;

  const lastSlash = await base().eq('owner_wallet', wallet).eq('kind', 'slashed')
    .order('ledger', { ascending: false }).order('event_id', { ascending: false }).limit(1);
  if (lastSlash.error) throw lastSlash.error;

  const windowStart = new Date(nowMs - AGENT_BOND_SEASON_DAYS * DAY_MS).toISOString();
  let countedStroops = 0n;
  for (const { agent_id } of bonds) {
    const [atStart, inWindow] = await Promise.all([
      base().eq('agent_id', agent_id).lte('ledger_closed_at', windowStart)
        .order('ledger', { ascending: false }).order('event_id', { ascending: false }).limit(1),
      base().eq('agent_id', agent_id).gt('ledger_closed_at', windowStart)
        .order('ledger', { ascending: true }).order('event_id', { ascending: true })
        .limit(AGENT_BOND_WINDOW_EVENT_CAP + 1),
    ]);
    if (atStart.error) throw atStart.error;
    if (inWindow.error) throw inWindow.error;
    if ((inWindow.data?.length ?? 0) > AGENT_BOND_WINDOW_EVENT_CAP) continue; // fail closed
    // The current balance (agent_bonds, also restored by reconcile) is part of
    // the window too: if events were lost, the count can never exceed it.
    const current = usdcToUnits(bonds.find((b) => b.agent_id === agent_id)!.bonded);
    countedStroops += seasonedBalance(
      atStart.data?.[0] ? usdcToUnits(atStart.data[0].bonded) : 0n,
      [...(inWindow.data ?? []).map((r) => usdcToUnits(r.bonded)), current],
    );
  }

  return {
    chain,
    countedStroops,
    ...slashFieldsWithFallback(
      lastSlash.data?.[0] ? stroops(lastSlash.data[0]) : undefined,
      bonds.map((b) => ({ bonded: usdcToUnits(b.bonded), unbonding: usdcToUnits(b.unbonding), slashedTotal: usdcToUnits(b.slashed_total) })),
    ),
  };
}

// --- Stellar receipt display metrics ------------------------------------------
//
// Txs / Active / Diversity for chain 'stellar', read from BOTH directions of the
// transactions ledger (spec 2026-11-19-stellar-inbound-receipt-metrics-design).
// The whole Stellar ledger is small (48 rows on 2026-11-19), so these read it in
// full, keyset-paged. The hard cap fails loudly instead of silently scoring a
// truncated history once the chain grows; at that point this moves to per-wallet
// windowed reads like getRecentTransactionsForWallet.

const STELLAR_RECEIPT_PAGE = 1000;
export const STELLAR_RECEIPT_ROW_CAP = 50_000;

export interface StellarReceiptLedgerRow {
  tx_signature: string;
  wallet_address: string;
  counterparty: string | null;
  timestamp: string;
}

export async function getStellarReceiptRows(): Promise<StellarReceiptLedgerRow[]> {
  const out: StellarReceiptLedgerRow[] = [];
  let after: string | null = null;
  for (;;) {
    const page = await withTransientDbRetry(async () => {
      let q = supabase
        .from('transactions')
        .select('id, tx_signature, wallet_address, counterparty, timestamp')
        .eq('chain', 'stellar')
        .order('id', { ascending: true })
        .limit(STELLAR_RECEIPT_PAGE);
      if (after != null) q = q.gt('id', after);
      const { data, error } = await q;
      if (error) throw error;
      return (data ?? []) as Array<StellarReceiptLedgerRow & { id: string }>;
    });
    for (const { id: _id, ...row } of page) out.push(row);
    if (out.length > STELLAR_RECEIPT_ROW_CAP) throw new Error('stellar_receipt_rows_over_cap');
    if (page.length < STELLAR_RECEIPT_PAGE) return out;
    after = page[page.length - 1].id;
  }
}

export async function getStellarRegistryOwners(): Promise<Array<{ owner: string; agent_wallet: string | null }>> {
  return withTransientDbRetry(async () => {
    const { data, error } = await supabase
      .from('erc8004_agents')
      .select('owner, agent_wallet')
      .eq('chain', 'stellar');
    if (error) throw error;
    return (data ?? []) as Array<{ owner: string; agent_wallet: string | null }>;
  });
}

export interface StellarWalletDisplayRow {
  address: string;
  tx_count: number | null;
  last_seen: string | null;
  metric_diversity: number | string | null;
  metric_success_rate: number | string | null;
}

export async function getStellarWalletDisplayRows(): Promise<StellarWalletDisplayRow[]> {
  const out: StellarWalletDisplayRow[] = [];
  let after = '';
  for (;;) {
    const page = await withTransientDbRetry(async () => {
      const { data, error } = await supabase
        .from('wallets')
        .select('address, tx_count, last_seen, metric_diversity, metric_success_rate')
        .eq('chain', 'stellar')
        .gt('address', after)
        .order('address', { ascending: true })
        .limit(STELLAR_RECEIPT_PAGE);
      if (error) throw error;
      return (data ?? []) as StellarWalletDisplayRow[];
    });
    out.push(...page);
    if (page.length < STELLAR_RECEIPT_PAGE) return out;
    after = page[page.length - 1].address;
  }
}

/**
 * Targeted UPDATE of the display columns only. Never score / provider_score /
 * trust_tier / confidence_badge (upsertWallet writes those). The registry view
 * keeps Stellar declared, and the profile, badge and v2 score routes read those
 * columns from `wallets`. Exactly one row must match; zero means the wallet row
 * is gone, which is reported, not swallowed.
 */
export async function updateStellarDisplayMetrics(
  address: string,
  patch: { tx_count: number; last_seen: string | null; metric_diversity: number | null; metric_success_rate: null },
): Promise<void> {
  // Idempotent absolute write, so a transient retry is safe; one DB blip must not
  // fail the whole transfers tick.
  const data = await withTransientDbRetry(async () => {
    const { data, error } = await supabase
      .from('wallets')
      .update({ ...patch, updated_at: new Date().toISOString() })
      .eq('chain', 'stellar')
      .eq('address', address)
      .select('address');
    if (error) throw error;
    return data ?? [];
  });
  if (data.length !== 1) throw new Error(`stellar_display_update_matched_${data.length}`);
}
