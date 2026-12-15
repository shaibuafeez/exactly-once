import { Keypair, SystemProgram, Transaction } from '@solana/web3.js';
import bs58 from 'bs58';
import { describe, expect, it } from 'vitest';
import { signatureOf } from '../../chaos/proxy.js';
import { assertOrderId, fuseAddress, fuseInstruction, isFuseRejection, newOrderId } from '../../src/index.js';

describe('the fuse', () => {
  it('has one address per payer and order id', async () => {
    const [p, q] = [Keypair.generate().publicKey, Keypair.generate().publicKey];
    expect((await fuseAddress(p, 'order-1')).equals(await fuseAddress(p, 'order-1'))).toBe(true);
    expect((await fuseAddress(p, 'order-1')).equals(await fuseAddress(p, 'order-2'))).toBe(false);
    expect((await fuseAddress(p, 'order-1')).equals(await fuseAddress(q, 'order-1'))).toBe(false);
  });

  it('is a System Program instruction and nothing else', async () => {
    const p = Keypair.generate().publicKey;
    const ix = fuseInstruction(p, await fuseAddress(p, 'order-1'), 'order-1', 890_880);
    expect(ix.programId.equals(SystemProgram.programId)).toBe(true);
  });

  it('recognises only its own rejection', () => {
    expect(isFuseRejection({ InstructionError: [2, { Custom: 0 }] }, 2)).toBe(true);
    expect(isFuseRejection({ InstructionError: [3, { Custom: 0 }] }, 2)).toBe(false);   // another instruction
    expect(isFuseRejection({ InstructionError: [2, { Custom: 1 }] }, 2)).toBe(false);   // out of funds, not a duplicate
    expect(isFuseRejection({ InstructionError: [2, 'InvalidArgument'] }, 2)).toBe(false);
    expect(isFuseRejection('BlockhashNotFound', 2)).toBe(false);
    expect(isFuseRejection(null, 2)).toBe(false);
  });

  it('makes ids that fit a seed and cannot be guessed', () => {
    const ids = new Set(Array.from({ length: 1000 }, newOrderId));
    expect(ids.size).toBe(1000);
    for (const id of ids) { expect(id).toHaveLength(32); assertOrderId(id); }
    expect(() => assertOrderId('')).toThrow();
    expect(() => assertOrderId('x'.repeat(33))).toThrow();
    expect(() => assertOrderId('has space')).toThrow();
  });
});

describe('the chaos proxy', () => {
  it('reads a transaction\'s signature from its bytes', () => {
    const payer = Keypair.generate();
    const tx = new Transaction({ feePayer: payer.publicKey, blockhash: bs58.encode(new Uint8Array(32).fill(7)), lastValidBlockHeight: 1 });
    tx.add(SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: payer.publicKey, lamports: 1 }));
    tx.sign(payer);
    expect(signatureOf(tx.serialize().toString('base64'))).toBe(bs58.encode(tx.signature!));
  });
});
