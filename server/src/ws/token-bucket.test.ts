import { describe, expect, it } from "vitest";
import { TokenBucket } from "./token-bucket.js";

// A fake clock we control by hand, so these tests never actually wait.
function setup(capacity: number, refillPerSecond: number) {
  let now = 0;
  const bucket = new TokenBucket(capacity, refillPerSecond, () => now);
  return { bucket, advance: (ms: number) => (now += ms) };
}

describe("TokenBucket", () => {
  it("allows a burst up to its capacity, then says no", () => {
    const { bucket } = setup(3, 1);
    expect([bucket.tryTake(), bucket.tryTake(), bucket.tryTake()]).toEqual([true, true, true]);
    expect(bucket.tryTake()).toBe(false);
  });

  it("refills over time", () => {
    const { bucket, advance } = setup(2, 1); // 1 token per second
    bucket.tryTake();
    bucket.tryTake();
    expect(bucket.tryTake()).toBe(false);

    advance(500); // half a token: not enough yet
    expect(bucket.tryTake()).toBe(false);

    advance(500); // now a whole one
    expect(bucket.tryTake()).toBe(true);
    expect(bucket.tryTake()).toBe(false);
  });

  it("never holds more than its capacity, however long it rests", () => {
    const { bucket, advance } = setup(2, 1);
    advance(60_000); // a whole minute of resting
    expect([bucket.tryTake(), bucket.tryTake(), bucket.tryTake()]).toEqual([true, true, false]);
  });
});
