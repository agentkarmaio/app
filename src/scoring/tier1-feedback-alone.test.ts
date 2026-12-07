/**
 * Tier-1 from delivery feedback when no on-chain attestation is present.
 *
 * RFC §4: an attestation and local feedback combine as 0.4 / 0.6 only when
 * BOTH are present; otherwise the present source stands alone. The score path
 * passes attestation = 0 on every chain, so the 0.4 share used to be spent on
 * nothing: Tier-1 topped out at 0.6 and ten perfect ratings LOWERED a score.
 *
 * Feedback alone still never earns "Excellent": one vote per paying wallet is
 * cheap to manufacture, so the strong-receipt axis needs a source a payer
 * cannot write for itself (RFC §4, feedback-only ceiling).
 */

import { describe, expect, test } from 'bun:test';
import { calculateScore } from './index';
import { SIGNAL_KINDS } from './signals';

const DAY = 86_400_000;
const AS_OF = new Date('2026-12-07T00:00:00Z');

/** 200 payments to 10 counterparties over 30 days: behaviourally "thick". */
function thickTxs(amount = 0.001) {
  const start = AS_OF.getTime() - 30 * DAY;
  const step = (30 * DAY - 3_600_000) / 200;
  return Array.from({ length: 200 }, (_, i) => ({
    wallet_address: 'agent',
    facilitator: 'fac',
    amount,
    timestamp: new Date(start + i * step).toISOString(),
    success: true,
    tx_signature: `sig-${i}`,
    counterparty: `cp-${i % 10}`,
  }));
}

const score = (o: {
  attestation?: number;
  rate?: number;
  count?: number;
  paysh?: number;
  events?: Parameters<typeof calculateScore>[7];
}) =>
  calculateScore(thickTxs(), o.attestation ?? 0, o.rate, o.count, null, null, o.paysh ?? null, o.events ?? [], null, { asOf: AS_OF });

const bond = (value: number) =>
  [{ kind: SIGNAL_KINDS.BOND_OPENED, tier: 1, face: 'provider', value: String(value), payload: null }] as unknown as NonNullable<
    Parameters<typeof calculateScore>[7]
  >;

describe('feedback stands alone when there is no attestation', () => {
  test('ten perfect ratings give a full Tier-1 aggregate', () => {
    expect(score({ rate: 1, count: 10 }).tierAggregates.tier1).toBe(1);
  });

  test('ten perfect ratings never lower the score', () => {
    const without = score({});
    const withFeedback = score({ rate: 1, count: 10 });
    expect(withFeedback.providerScore).toBeGreaterThan(without.providerScore);
  });

  test('ten failed ratings still pull the score down', () => {
    expect(score({ rate: 0, count: 10 }).providerScore).toBeLessThan(score({}).providerScore);
  });

  test('with an attestation present the 0.4 / 0.6 blend is unchanged', () => {
    expect(score({ attestation: 0.5, rate: 1, count: 10 }).tierAggregates.tier1).toBeCloseTo(0.4 * 0.5 + 0.6 * 1, 10);
  });
});

describe('feedback alone never earns Excellent', () => {
  test('a thick wallet with ten perfect ratings scores above 90 and reads Very Good', () => {
    const s = score({ rate: 1, count: 10 });
    expect(s.providerScore).toBeGreaterThan(90);
    expect(s.trustTier).toBe('Very Good');
    expect(s.confidenceBadge).toBe('receipt-backed');
  });

  test('a bond on top of a single rating does not lift the ceiling either', () => {
    expect(score({ rate: 1, count: 1, events: bond(1) }).trustTier).not.toBe('Excellent');
    expect(score({ rate: 1, count: 10, events: bond(1) }).trustTier).not.toBe('Excellent');
  });

  test('a strong attestation still earns Excellent (control)', () => {
    expect(score({ attestation: 1 }).trustTier).toBe('Excellent');
    expect(score({ attestation: 1, rate: 1, count: 10 }).trustTier).toBe('Excellent');
  });

  test('operator-attested receipts still earn Excellent (control)', () => {
    expect(score({ paysh: 3 }).trustTier).toBe('Excellent');
  });
});
