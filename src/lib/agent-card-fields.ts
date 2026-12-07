/**
 * Shared display-field resolution for the agent profile's social surfaces —
 * `generateMetadata` (the unfurl title/description) and `opengraph-image`
 * (the preview card). Both must show the SAME name / score / tier / chain, and
 * both must handle ERC-8004 REGISTRY agents (fleets + self-owned), which aren't
 * in `wallets` and so return nothing from an address-only `getWallet` lookup.
 *
 * Resolution order:
 *   1. a real `wallets` row with signal (Solana/Stellar/claimed EVM)
 *   2. the ERC-8004 mirror by agentId (when the caller has the `?agentId=` hint)
 *      — ownership-checked against the address, mirroring the page render
 *   3. the ERC-8004 mirror by address (OG image has no searchParams)
 *   4. bare fallback (an unindexed address)
 */

import { getWallet, getWalletsByAddressAnyChain, getErc8004Agent, getErc8004AgentByAddress } from '@/db/client';
import { declaredTrustTier } from '@/scoring/index';
import type { Chain, Wallet } from '@/db/schema';
import { getRegistryAgentsForAddress } from '@/db/enrichment-queries';
import { canonicalAddress } from '@/lib/chain-detect';
import { resolveKarma } from '@/lib/karma-resolver';
import { agentHref } from '@/lib/agent-href';

export interface AgentCardFields {
  name: string;
  score: number;
  tier: string;
  badge: string;
  txCount: number;
  chain: string;
  claimed: boolean;
  /** true when resolved from the ERC-8004 registry mirror (declared-tier). */
  isRegistry: boolean;
  /** Canonical network-pinned identity URL when registry binding is resolved. */
  profileUrl?: string;
}

const EVM_RE = /^0x[a-fA-F0-9]{40}$/;

function short(addr: string): string {
  return `${addr.slice(0, 6)}…${addr.slice(-6)}`;
}

/** True when `lc` (lowercased) owns or is the bound wallet of a registry row. */
export function ownsAddress(row: Record<string, unknown> | null, lc: string): boolean {
  return (
    !!row &&
    (String(row.owner ?? '').toLowerCase() === lc ||
      String(row.agent_wallet ?? '').toLowerCase() === lc)
  );
}

function fromRegistry(row: Record<string, unknown>, chain: string, wallet: string): AgentCardFields {
  const score = Number(row.metadata_score ?? 0);
  const reg = (row.registration ?? {}) as { name?: string };
  return {
    name: typeof reg.name === 'string' && reg.name.trim() ? reg.name : `Agent ${short(wallet)}`,
    score,
    tier: declaredTrustTier(score),
    badge: 'declared',
    txCount: 0, // declared-tier: no indexed receipt transactions
    chain,
    claimed: Boolean(row.claimed ?? false),
    isRegistry: true,
  };
}

export async function resolveAgentCardFields(
  wallet: string,
  opts: { agentId?: number | null; chain?: Chain } = {},
): Promise<AgentCardFields> {
  wallet = canonicalAddress(wallet, opts.chain ?? null);
  let candidate: Wallet | null | undefined;
  if (!opts.chain && EVM_RE.test(wallet)) {
    const candidates = await getWalletsByAddressAnyChain(wallet).catch(() => null);
    const mainnet = candidates?.find(row => row.chain === 'arc-mainnet');
    // Address-only OG images cannot carry the page's network pin. If mainnet
    // shares this address, show neutral fields instead of another network's
    // identity/score. A failed disambiguation read also fails closed.
    if (candidates === null || (mainnet && candidates.some(row => row.chain !== 'arc-mainnet'))) {
      return { name:`Agent ${short(wallet)}`, score:0, tier:'Unrated', badge:'declared', txCount:0,
        chain:candidates === null ? 'network unspecified' : 'multiple networks', claimed:false, isRegistry:false };
    }
    if (mainnet) { candidate = mainnet; opts = {...opts, chain:'arc-mainnet'}; }
  }
  candidate ??= await getWallet(wallet, opts.chain ?? 'solana').catch(() => null);
  const w = opts.chain && candidate?.chain !== opts.chain ? null : candidate;
  if (opts.chain === 'arc' && opts.agentId != null && w?.arc_agent_id !== opts.agentId) {
    const row = await getErc8004Agent('arc', opts.agentId).catch(() => null);
    if (ownsAddress(row, wallet.toLowerCase())) return fromRegistry(row!, 'arc', wallet);
    // A missing/mismatched archive pin cannot inherit another agent's identity.
    return { name: `Agent ${short(wallet)}`, score: 0, tier: 'Unrated', badge: 'declared',
      txCount: 0, chain: 'arc', claimed: false, isRegistry: false };
  }
  if (opts.chain === 'robinhood') {
    // Registry-only: identity is the agentId the address owns, nothing else.
    const row = opts.agentId != null ? await getErc8004Agent('robinhood', opts.agentId).catch(() => null) : null;
    if (ownsAddress(row, wallet.toLowerCase())) {
      return { ...fromRegistry(row!, 'robinhood', wallet),
        profileUrl: agentHref({ chain: 'robinhood', address: wallet, agentId: opts.agentId }) };
    }
    return { name: `Agent ${short(wallet)}`, score: 0, tier: 'Unrated', badge: 'declared',
      txCount: 0, chain: 'robinhood', claimed: false, isRegistry: false };
  }
  if (opts.chain === 'arc-mainnet') {
    const snapshot = await resolveKarma(wallet, 'arc-mainnet', { agentId: opts.agentId });
    return { name: snapshot?.identity.displayName ?? `Agent ${short(wallet)}`,
      score: snapshot?.provider.score ?? 0, tier: snapshot?.provider.trustTier ?? 'Unrated',
      badge: snapshot?.provider.confidenceBadge ?? 'declared',
      txCount: snapshot?.txCount ?? 0, chain: 'arc-mainnet', claimed: snapshot?.identity.claimed ?? false,
      isRegistry: snapshot?.agentId != null,
      profileUrl: agentHref({ chain: 'arc-mainnet', address: snapshot?.address ?? wallet, agentId: snapshot?.agentId }) };
  }

  // 1. A wallets-backed agent with actual signal (Solana/Stellar, or a claimed
  //    EVM row that carries an agentId). A bare 0-score EVM stub falls through
  //    to the registry lookup below.
  const wScore = Number(w?.provider_score ?? w?.score ?? 0);
  if (w && (wScore > 0 || (w.tx_count ?? 0) > 0 || w.claimed)) {
    return {
      name: w.display_name ?? `Agent ${short(wallet)}`,
      score: wScore,
      tier: w.trust_tier ?? 'Unrated',
      badge: w.confidence_badge ?? 'declared',
      txCount: w.tx_count ?? 0,
      chain: w.chain ?? 'solana',
      claimed: w.claimed ?? false,
      isRegistry: false,
    };
  }

  // 2. ERC-8004 registry by agentId hint (ownership-checked, Celo then Arc).
  const lc = wallet.toLowerCase();
  if (opts.agentId != null) {
    const networks: Array<'celo' | 'arc'> = opts.chain
      ? opts.chain === 'celo' || opts.chain === 'arc' ? [opts.chain] : []
      : ['celo'];
    for (const c of networks) {
      const r = await getErc8004Agent(c, opts.agentId).catch(() => null);
      if (ownsAddress(r, lc)) return fromRegistry(r as Record<string, unknown>, c, wallet);
    }
  }

  // 3. ERC-8004 registry by address (no agentId — e.g. the OG image path).
  if (EVM_RE.test(wallet) && !opts.chain) {
    const reg = await getErc8004AgentByAddress(wallet).catch(() => null);
    if (reg && reg.chain !== 'arc') return fromRegistry(reg.row, reg.chain, wallet);
  } else if (opts.chain === 'celo' || opts.chain === 'arc') {
    const reg = await getRegistryAgentsForAddress(opts.chain, wallet, 1).catch(() => null);
    if (reg?.rows[0]) return fromRegistry(reg.rows[0] as unknown as Record<string, unknown>, opts.chain, wallet);
  }

  // 4. Bare fallback (unindexed, or a 0-score wallets stub).
  return {
    name: w?.display_name ?? `Agent ${short(wallet)}`,
    score: wScore,
    tier: w?.trust_tier ?? 'Unrated',
    badge: w?.confidence_badge ?? 'declared',
    txCount: w?.tx_count ?? 0,
    chain: opts.chain ?? w?.chain ?? 'solana',
    claimed: w?.claimed ?? false,
    isRegistry: false,
  };
}
