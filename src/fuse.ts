/**
 * The fuse: an idempotency key the chain itself enforces.
 *
 * Every attempt of an order starts by creating the same small account, whose address is derived from the payer and
 * the order id. The System Program refuses to create an account that already holds lamports, and a transaction is
 * atomic, so the second attempt to reach a block fails before its trade runs. Two attempts of one order can be in
 * flight at once, signed with different blockhashes and different fees, and at most one can execute.
 *
 * That turns "is it safe to retry yet?" from a timing question into a property of the transaction. It needs no
 * program of its own: only System Program instructions.
 *
 * Costs and limits, stated plainly:
 * - A duplicate that reaches a block still pays its base fee and priority fee (a failed transaction is charged).
 * - The account holds the rent-exempt minimum for 0 bytes until `reclaimInstruction` takes it back.
 * - Anyone who can guess an order id can send lamports to its fuse address first, and that order then never
 *   executes. It cannot move the trader's money, only block one order. So ids must be unguessable: use `newOrderId`.
 */
import { randomBytes } from 'node:crypto';
import { PublicKey, SystemProgram, type TransactionInstruction } from '@solana/web3.js';

/** SystemError::AccountAlreadyInUse. The fuse instruction fails with this when the order already executed. */
export const ACCOUNT_ALREADY_IN_USE = 0;

const ID = /^[A-Za-z0-9_-]{1,32}$/;

export function assertOrderId(id: string): void {
  if (!ID.test(id)) throw new Error('An order id is 1 to 32 characters of A-Z a-z 0-9 _ -.');
}

/** A random 32-character id (192 bits). Unguessable, so nobody can fund its fuse address ahead of the order. */
export function newOrderId(): string {
  return randomBytes(24).toString('base64url');
}

export function fuseAddress(payer: PublicKey, orderId: string): Promise<PublicKey> {
  assertOrderId(orderId);
  return PublicKey.createWithSeed(payer, orderId, SystemProgram.programId);
}

export function fuseInstruction(payer: PublicKey, fuse: PublicKey, orderId: string, rentLamports: number): TransactionInstruction {
  return SystemProgram.createAccountWithSeed({
    fromPubkey: payer, basePubkey: payer, seed: orderId, newAccountPubkey: fuse,
    lamports: rentLamports, space: 0, programId: SystemProgram.programId,
  });
}

/** Takes the rent back. Only safe once no attempt of the order can still land (the engine checks). */
export function reclaimInstruction(payer: PublicKey, fuse: PublicKey, orderId: string, lamports: number): TransactionInstruction {
  return SystemProgram.transfer({
    fromPubkey: fuse, basePubkey: payer, toPubkey: payer, lamports, seed: orderId, programId: SystemProgram.programId,
  });
}

/** True when a transaction error is the fuse refusing a second execution, and nothing else. */
export function isFuseRejection(err: unknown, fuseIndex: number): boolean {
  const ie = (err as { InstructionError?: [number, unknown] } | null)?.InstructionError;
  if (!Array.isArray(ie) || ie[0] !== fuseIndex) return false;
  return (ie[1] as { Custom?: number } | null)?.Custom === ACCOUNT_ALREADY_IN_USE;
}
