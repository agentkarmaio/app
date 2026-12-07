-- Repeatable migration (idempotent CREATE OR REPLACE) — re-applied on every
-- deploy via `bun run db:functions`. Trailing NOTIFY reloads PostgREST.
--
-- `stellar_testnet_agents`: the API-only stellar-testnet population.
-- Deliberately a SEPARATE view, never a branch of
-- `explore_agents`: that view feeds the public "All chains" list, its count and
-- get_tier_distribution(), so a testnet branch there would leak into every
-- public total. Only getAgents/getWalletByAgentId read this view, and only for
-- an explicit chain=stellar-testnet.
--
-- Same column projection as explore_agents, so the API serializer is shared,
-- plus six trailing payment-total columns (payments_received,
-- payments_usdc_received, payments_last_received_at and their sent twins
-- payments_sent, payments_usdc_sent, payments_last_sent_at) aggregated in SQL
-- from stellar_testnet_received_payments / stellar_testnet_sent_payments
-- (defined first in this file): the rows
-- GET /api/v2/agent/stellar-testnet/{id}/payments pages through, restricted to
-- `counted` ones. One row per transfer leg, so the count equals the number of
-- counted payment rows. The sums are cast to text: PostgREST would otherwise
-- return a JSON number and lose decimals.
--
-- What counts as revenue: a successful USDC payment to the agent's address that
-- did not come from (1) the agent's registry owner, when the owner is a
-- different account from the address (an owner top-up), (2) the agent's own
-- address (self-payment), or (3) an address listed in
-- stellar_testnet_excluded_payers. Excluded rows stay visible in the payments
-- view with the reason, so a reader can reproduce every total.
-- SENT payments (legs the agent's own address paid to another agent) carry the
-- payee's classification: they count exactly when the payee counts them.
-- One row per registry agentId (erc8004_agents, PK (chain, agent_id)); the
-- agent's address is its bound wallet, else the owner (Soroban NULL = unset).
--
-- Score semantics ("observed when present"): once the rescore queue has scored
-- the agent's wallet from indexed USDC receipts (badge receipt-backed or
-- behavior-inferred), that observed Karma is served. Until then the declared
-- registration-metadata score is served under the 'declared' badge — the same
-- formula and tier bands as the mainnet Stellar branch of explore_agents.

-- Per-agent inbound USDC legs with the revenue classification. Keyed by
-- registry agent_id (two agents may share an address, e.g. both unbound), so a
-- leg is never duplicated across agents. Reads only chain = 'stellar-testnet'.
-- Reason precedence: self, owner, listed. `counted` is true only for successful
-- legs with no reason; a failed leg has counted = false and reason NULL.
CREATE OR REPLACE VIEW stellar_testnet_received_payments AS
  SELECT
    t.chain,
    r.agent_id::bigint                   AS agent_id,
    t.id,
    t.tx_signature,
    t.tx_hash,
    t.wallet_address,
    t.amount,
    t.timestamp,
    t.success,
    x.reason IS NULL AND t.success       AS counted,
    x.reason                             AS excluded_reason,
    t.counterparty
  FROM erc8004_agents r
  JOIN transactions t ON t.chain = r.chain
    AND t.counterparty = COALESCE(r.agent_wallet, r.owner)
  CROSS JOIN LATERAL (
    SELECT CASE
      WHEN t.wallet_address = COALESCE(r.agent_wallet, r.owner) THEN 'self'
      WHEN t.wallet_address = r.owner THEN 'owner'
      WHEN EXISTS (SELECT 1 FROM stellar_testnet_excluded_payers e WHERE e.address = t.wallet_address) THEN 'listed'
    END AS reason
  ) x
  WHERE r.chain = 'stellar-testnet';

GRANT SELECT ON stellar_testnet_received_payments TO anon, authenticated, service_role;

-- Per-agent outbound USDC legs: a leg is "sent" by agent X when its payer is X's
-- address AND the payee is another registry agent. Exactly the received view
-- seen from the payer: counted / excluded_reason are the PAYEE's judgement
-- (failed leg, payee's owner top-up, payee's listed payer), so an agent's sent
-- total equals the sum of its counted legs in the payees' received views and
-- both sides always agree. Payments to accounts that are not registry agents
-- are not listed. Self legs (reason 'self') are received-only: the same leg is
-- never both sent and received for one agent.
CREATE OR REPLACE VIEW stellar_testnet_sent_payments AS
  SELECT
    p.chain,
    x.agent_id::bigint                   AS agent_id,
    p.id,
    p.tx_signature,
    p.tx_hash,
    p.wallet_address,
    p.amount,
    p.timestamp,
    p.success,
    p.counted,
    p.excluded_reason,
    p.counterparty
  FROM stellar_testnet_received_payments p
  JOIN erc8004_agents x ON x.chain = p.chain
    AND COALESCE(x.agent_wallet, x.owner) = p.wallet_address
  WHERE p.excluded_reason IS DISTINCT FROM 'self';

GRANT SELECT ON stellar_testnet_sent_payments TO anon, authenticated, service_role;

-- Both directions in one keyset-pageable relation, for
-- GET /api/v2/agent/stellar-testnet/{id}/payments?direction=all.
CREATE OR REPLACE VIEW stellar_testnet_payments AS
  SELECT 'received'::text AS direction, p.chain, p.agent_id, p.id, p.tx_signature, p.tx_hash,
         p.wallet_address, p.counterparty, p.amount, p.timestamp, p.success, p.counted, p.excluded_reason
  FROM stellar_testnet_received_payments p
  UNION ALL
  SELECT 'sent'::text, p.chain, p.agent_id, p.id, p.tx_signature, p.tx_hash,
         p.wallet_address, p.counterparty, p.amount, p.timestamp, p.success, p.counted, p.excluded_reason
  FROM stellar_testnet_sent_payments p;

GRANT SELECT ON stellar_testnet_payments TO anon, authenticated, service_role;

CREATE OR REPLACE VIEW stellar_testnet_agents AS
  SELECT
    r.chain,
    COALESCE(r.agent_wallet, r.owner)    AS address,
    r.registration->>'name'              AS display_name,
    COALESCE(w.claimed, false)           AS claimed,
    CASE WHEN o.observed THEN w.provider_score::numeric ELSE r.metadata_score::numeric END AS provider_score,
    CASE WHEN o.observed THEN w.consumer_score::numeric END AS consumer_score,
    CASE
      WHEN o.observed THEN w.trust_tier
      WHEN r.metadata_score <= 20 THEN 'Unrated'
      WHEN r.metadata_score <= 40 THEN 'Poor'
      -- Declared-only ceiling: metadata quality with no observed activity never
      -- reads above 'Fair' (DECLARED_TIER_CEILING in src/scoring/index.ts).
      ELSE 'Fair'
    END                                  AS trust_tier,
    CASE WHEN o.observed THEN w.confidence_badge ELSE 'declared' END AS confidence_badge,
    w.autonomy_score::numeric            AS autonomy_score,
    w.autonomy_label,
    COALESCE(w.tx_count, 0)              AS tx_count,
    w.last_seen,
    w.metric_success_rate::numeric       AS metric_success_rate,
    w.metric_diversity::numeric          AS metric_diversity,
    w.metric_volume::numeric             AS metric_volume,
    w.metric_age::numeric                AS metric_age,
    w.metric_cadence::numeric            AS metric_cadence,
    NULL::bigint                         AS celo_agent_id,
    NULL::bigint                         AS arc_agent_id,
    r.agent_id::bigint                   AS stellar_agent_id,
    CASE WHEN o.observed THEN w.score::numeric ELSE r.metadata_score::numeric END AS score,
    r.registration->>'image'             AS image_url,
    CASE WHEN o.observed THEN w.rank_score::numeric ELSE r.metadata_score::numeric * 0.7 END AS rank_score,
    r.owner                              AS registry_owner,
    COALESCE(p.received, 0)              AS payments_received,
    COALESCE(p.usdc, 0)::text            AS payments_usdc_received,
    p.last_at                            AS payments_last_received_at,
    COALESCE(s.sent, 0)                  AS payments_sent,
    COALESCE(s.usdc, 0)::text            AS payments_usdc_sent,
    s.last_at                            AS payments_last_sent_at,
    -- Appended last to keep the projection aligned with explore_agents.
    NULL::bigint                         AS robinhood_agent_id
  FROM erc8004_agents r
  LEFT JOIN wallets w ON w.chain = r.chain
    AND w.address = COALESCE(r.agent_wallet, r.owner)
  LEFT JOIN LATERAL (
    SELECT COUNT(*)::bigint AS received, SUM(t.amount) AS usdc, MAX(t.timestamp) AS last_at
    FROM stellar_testnet_received_payments t
    WHERE t.agent_id = r.agent_id
      AND t.counted
  ) p ON true
  LEFT JOIN LATERAL (
    SELECT COUNT(*)::bigint AS sent, SUM(t.amount) AS usdc, MAX(t.timestamp) AS last_at
    FROM stellar_testnet_sent_payments t
    WHERE t.agent_id = r.agent_id
      AND t.counted
  ) s ON true
  CROSS JOIN LATERAL (
    SELECT COALESCE(w.confidence_badge IN ('receipt-backed', 'behavior-inferred'), false) AS observed
  ) o
  WHERE r.chain = 'stellar-testnet';

GRANT SELECT ON stellar_testnet_agents TO anon, authenticated, service_role;

NOTIFY pgrst, 'reload schema';
