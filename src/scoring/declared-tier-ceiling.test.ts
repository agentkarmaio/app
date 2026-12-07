/**
 * A declared-only score (registry metadata quality, zero observed activity)
 * never reads above the thin-file, no-receipt ceiling. Before this, 135 agents
 * with no transactions were labelled "Excellent" on metadata alone.
 *
 * The label is derived in TypeScript (profile, card, A2A) and again in SQL (the
 * explore and stellar-testnet views behind the lists and /api/stats). They must
 * agree, so the SQL is checked here too.
 */

import { describe, expect, test } from 'bun:test';
import { DECLARED_TIER_CEILING, declaredTrustTier, evidenceGatedTier } from './index';

describe('declaredTrustTier', () => {
  test('caps a perfect declared score at the ceiling', () => {
    expect(DECLARED_TIER_CEILING).toBe('Fair');
    for (const score of [61, 76, 91, 100]) expect(declaredTrustTier(score)).toBe('Fair');
  });

  test('keeps a low declared score at its numeric label', () => {
    expect(declaredTrustTier(0)).toBe('Unrated');
    expect(declaredTrustTier(20)).toBe('Unrated');
    expect(declaredTrustTier(40)).toBe('Poor');
    expect(declaredTrustTier(41)).toBe('Fair');
  });

  test('matches the evidence table for a thin wallet with no receipts', () => {
    const thin = { txCount: 1, counterparties: 1, daysActive: 1, hasTier1Receipts: false, tier1Strong: false };
    expect(evidenceGatedTier(100, thin)).toBe(DECLARED_TIER_CEILING);
  });
});

describe('SQL views label declared registry rows the same way', () => {
  for (const file of ['src/db/sql/explore-agents-view.sql', 'src/db/sql/stellar-testnet-agents-view.sql']) {
    test(`${file}: the metadata_score CASE never emits a label above the ceiling`, async () => {
      const sql = await Bun.file(file).text();
      const start = sql.indexOf("WHEN r.metadata_score <= 20 THEN 'Unrated'");
      expect(start).toBeGreaterThan(-1);
      const tierCase = sql.slice(start, sql.indexOf('AS trust_tier', start));

      expect(tierCase).toContain("WHEN r.metadata_score <= 40 THEN 'Poor'");
      expect(tierCase).toContain(`ELSE '${DECLARED_TIER_CEILING}'`);
      for (const above of ['Good', 'Very Good', 'Excellent']) expect(tierCase).not.toContain(`'${above}'`);
      // one declared CASE per view: a second copy would escape this guard
      expect(sql.split('r.metadata_score <= 20').length).toBe(2);
    });
  }
});
