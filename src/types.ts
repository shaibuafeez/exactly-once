import type { TransactionInstruction } from '@solana/web3.js';

export type Commitment = 'processed' | 'confirmed' | 'finalized';
export const RANK: Record<Commitment, number> = { processed: 0, confirmed: 1, finalized: 2 };

/** An entry opens a position. An exit closes one, and must always be able to pay for its own landing. */
export type Side = 'entry' | 'exit';

/** What the trader wants, once. The id is the idempotency key: it is written on chain by the fuse. */
export interface OrderIntent {
  /** 1 to 32 characters of A-Z a-z 0-9 _ -. Never reuse an id for a different order. */
  id: string;
  side: Side;
  /** The position this order opens or closes. */
  positionId: string;
  /** Whatever the venue needs to build the trade (size, limits). Plain JSON, so it survives a restart. */
  params: Record<string, string | number>;
}

/** Turns an intent into the trade's instructions. The engine adds the fee and the fuse around them. */
export type Venue = (intent: OrderIntent, attempt: number) => TransactionInstruction[];

/**
 * signed     written to the journal, not yet accepted by any RPC
 * sent       accepted by at least one RPC, not yet seen in a block
 * pending    seen in a block, below the target commitment
 * landed     at the target commitment, succeeded
 * failed     at the target commitment, the trade itself errored
 * duplicate  at the target commitment, stopped by the fuse because another attempt already ran
 * expired    proven unable to land (see expiry.ts)
 */
export type AttemptState = 'signed' | 'sent' | 'pending' | 'landed' | 'failed' | 'duplicate' | 'expired';
export const IN_FLIGHT: readonly AttemptState[] = ['signed', 'sent', 'pending'];

export interface Attempt {
  n: number;
  signature: string;
  /** The signed transaction, base64. Journalled before it is sent. */
  raw: string;
  blockhash: string;
  lastValidBlockHeight: number;
  microLamportsPerCu: number;
  feeLamports: number;
  /** The slot the blockhash was read at: the start of the slots-to-land clock. */
  signedSlot: number;
  state: AttemptState;
  signedAtMs: number;
  lastBroadcastMs: number;
  landedSlot?: number;
  error?: string;
}

/**
 * open      still trying
 * landed    exactly one attempt executed
 * failed    an attempt reached the chain and the trade errored, or the id was already used
 * expired   every attempt is proven unable to land; nothing executed
 * rejected  never signed (the fee budget refused it)
 */
export type OrderState = 'open' | 'landed' | 'failed' | 'expired' | 'rejected';

export interface Order {
  intent: OrderIntent;
  state: OrderState;
  /** True once every signed attempt is resolved. Only then is nothing of this order left in flight. */
  settled: boolean;
  /** Set when an attempt failed on chain: stop signing new ones. */
  halted: boolean;
  attempts: Attempt[];
  reason?: string;
  createdAtMs: number;
}

/** One line of the decision log. The journal is these, appended, and nothing else. */
export type Entry =
  | { t: 'order'; ms: number; intent: OrderIntent }
  | { t: 'attempt'; ms: number; order: string; attempt: Omit<Attempt, 'state' | 'lastBroadcastMs'> }
  | { t: 'attempt_state'; ms: number; order: string; n: number; state: AttemptState; slot?: number; why: string }
  | { t: 'order_state'; ms: number; order: string; state: OrderState; why: string }
  | { t: 'note'; ms: number; order?: string; msg: string };
