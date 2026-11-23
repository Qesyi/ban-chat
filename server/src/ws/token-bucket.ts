// A "token bucket": a cup that holds `capacity` tokens and refills slowly.
// Every message costs one token. A full cup allows a quick burst; an empty cup means wait.
export class TokenBucket {
  private tokens: number;
  private lastRefill: number;

  constructor(
    private readonly capacity: number,
    private readonly refillPerSecond: number,
    private readonly now: () => number = Date.now, // injectable clock, so tests needn't sleep
  ) {
    this.tokens = capacity;
    this.lastRefill = now();
  }

  // Returns true (and uses a token) if allowed, false if the cup is empty.
  tryTake(): boolean {
    const t = this.now();
    const refilled = ((t - this.lastRefill) / 1000) * this.refillPerSecond;
    this.tokens = Math.min(this.capacity, this.tokens + refilled);
    this.lastRefill = t;

    if (this.tokens >= 1) {
      this.tokens -= 1;
      return true;
    }
    return false;
  }
}

export type MessageLimit = {
  capacity: number; // biggest burst allowed
  refillPerSecond: number; // sustained speed allowed
  maxStrikes: number; // this many rejected messages IN A ROW = disconnect
};

export const DEFAULT_MESSAGE_LIMIT: MessageLimit = {
  capacity: 10,
  refillPerSecond: 2,
  maxStrikes: 20,
};
