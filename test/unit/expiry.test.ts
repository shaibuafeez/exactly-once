import { describe, expect, it } from 'vitest';
import { decideExpiry, type ExpiryObservation } from '../../src/index.js';

const LVBH = 1000;
const obs = (node: string, over: Partial<ExpiryObservation> = {}): ExpiryObservation => ({ node, finalizedHeight: LVBH + 1, heightSlot: 5000, found: false, statusSlot: 5001, ...over });

describe('decideExpiry', () => {
  it('needs a quorum of nodes past the last valid height', () => {
    expect(decideExpiry(LVBH, [obs('a'), obs('b')], 2).expired).toBe(true);
    expect(decideExpiry(LVBH, [obs('a'), obs('b', { finalizedHeight: LVBH })], 2).expired).toBe(false);
    expect(decideExpiry(LVBH, [obs('a')], 2).expired).toBe(false);
  });

  it('treats the last valid height itself as still valid', () => {
    expect(decideExpiry(LVBH, [obs('a', { finalizedHeight: LVBH }), obs('b', { finalizedHeight: LVBH })], 2).expired).toBe(false);
  });

  it('one node that has seen the signature outvotes any number that have not', () => {
    const d = decideExpiry(LVBH, [obs('a'), obs('b'), obs('c'), obs('d', { found: true, finalizedHeight: LVBH - 50 })], 2);
    expect(d.expired).toBe(false);
    expect(d.why).toBe('seen by d');
  });

  it('ignores a signature lookup older than the height it is paired with', () => {
    const stale = obs('a', { heightSlot: 5000, statusSlot: 4990 });
    expect(decideExpiry(LVBH, [stale, obs('b')], 2).expired).toBe(false);
    expect(decideExpiry(LVBH, [stale, obs('b'), obs('c')], 2).expired).toBe(true);
  });

  it('does not let one node vote twice', () => {
    expect(decideExpiry(LVBH, [obs('a'), obs('a')], 2).expired).toBe(false);
  });

  it('rejects a quorum below one', () => {
    expect(() => decideExpiry(LVBH, [obs('a')], 0)).toThrow(/quorum/);
  });
});
