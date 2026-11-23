import { Redis } from "ioredis";

type Logger = { error: (obj: object, msg?: string) => void; warn: (obj: object, msg?: string) => void };
type Handler = (topic: string, payload: string) => void;

// A "topic" is one walkie-talkie channel. Two kinds exist:
//   room:<roomId>  everyone in a room hears its messages
//   user:<userId>  one person's personal mailbox ("you were added to a group", ...)
export const roomTopic = (roomId: string) => `room:${roomId}`;
export const userTopic = (userId: string) => `user:${userId}`;

export type BusOptions = {
  // Pub/Sub ignores Redis database numbers, so tests and a running dev server would hear each
  // other. A different prefix per environment keeps their channels apart ("test:" or "").
  channelPrefix: string;
  log: Logger;
};

// The "walkie-talkie network" between servers. Every server shouts into a room's channel and
// listens to the channels of rooms that have local users.
//
// Two connections on purpose: once a Redis connection subscribes, it can ONLY listen.
export class RoomBus {
  private readonly pub: Redis;
  private readonly sub: Redis;
  private handler: Handler = () => {};

  constructor(
    redisUrl: string,
    private readonly opts: BusOptions,
  ) {
    // commandTimeout: a stuck Redis must become an error we can handle, not a hang.
    this.pub = new Redis(redisUrl, { commandTimeout: 3000 });
    this.sub = new Redis(redisUrl, { commandTimeout: 3000 });

    // Without these, a connection error would crash the whole process.
    this.pub.on("error", (err) => opts.log.error({ err }, "redis publisher error"));
    this.sub.on("error", (err) => opts.log.error({ err }, "redis subscriber error"));

    this.sub.on("message", (channel, text) => {
      if (!channel.startsWith(opts.channelPrefix)) return;
      this.handler(channel.slice(opts.channelPrefix.length), text);
    });
  }

  private channel(topic: string) {
    return this.opts.channelPrefix + topic;
  }

  onMessage(handler: Handler) {
    this.handler = handler;
  }

  // Throws if it fails: a user who joined but isn't really listening must be told.
  async subscribe(topic: string) {
    await this.sub.subscribe(this.channel(topic));
  }

  // Never throws: failing to stop listening only costs a little wasted traffic.
  async unsubscribe(topic: string) {
    try {
      await this.sub.unsubscribe(this.channel(topic));
    } catch (err) {
      this.opts.log.warn({ err, topic }, "redis unsubscribe failed");
    }
  }

  async publish(topic: string, payload: unknown) {
    await this.pub.publish(this.channel(topic), JSON.stringify(payload));
  }

  // Used at startup: crash NOW if Redis is unreachable, not on the first message.
  async ping() {
    await this.pub.ping();
    await this.sub.ping();
  }

  async close() {
    await Promise.allSettled([this.pub.quit(), this.sub.quit()]);
    this.pub.disconnect();
    this.sub.disconnect();
  }
}
