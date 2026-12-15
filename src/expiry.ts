/**
 * When is a transaction provably dead?
 *
 * A transaction can be included only in a block whose height is at most its lastValidBlockHeight. "My RPC says the
 * height has passed" is not proof: the node may be on a fork that is later abandoned, it may be lying or broken,
 * and a different node may already have seen the transaction land. Calling an order expired too early is how a
 * retry becomes a double buy.
 *
 * So an attempt is expired only when `quorum` independent nodes each say all of:
 *   1. their FINALIZED block height is past lastValidBlockHeight (no surviving fork can still include it),
 *   2. they do not know the signature, searching history, not just the recent cache,
 *   3. that signature lookup was answered at or after the slot of the height reading (so a load balancer cannot
 *      pair a fresh height from one backend with a stale lookup from another),
 * and no node at all reports the signature. One node that has seen it outvotes any number that have not.
 */
export interface ExpiryObservation {
  node: string;
  finalizedHeight: number;
  /** The slot the finalized height was read at. */
  heightSlot: number;
  /** True when this node returned a status for the signature, at any commitment. */
  found: boolean;
  /** The context slot of the signature lookup. */
  statusSlot: number;
}

export interface ExpiryDecision {
  expired: boolean;
  votes: string[];
  why: string;
}

export function decideExpiry(lastValidBlockHeight: number, observations: ExpiryObservation[], quorum: number): ExpiryDecision {
  if (!Number.isInteger(quorum) || quorum < 1) throw new Error('quorum must be a whole number of at least 1.');
  const seenBy = observations.filter((o) => o.found).map((o) => o.node);
  if (seenBy.length) return { expired: false, votes: [], why: `seen by ${seenBy.join(', ')}` };
  const votes = observations
    .filter((o) => o.finalizedHeight > lastValidBlockHeight && o.statusSlot >= o.heightSlot)
    .map((o) => o.node);
  const unique = [...new Set(votes)];
  if (unique.length >= quorum) return { expired: true, votes: unique, why: `finalized height past ${lastValidBlockHeight} and signature unknown on ${unique.join(', ')}` };
  return { expired: false, votes: unique, why: `${unique.length} of ${quorum} nodes prove expiry` };
}
