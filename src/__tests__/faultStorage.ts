import { MemoryStorage, type Storage } from "@earendil-works/pi-durable";

export type InstrumentedStorageHandle = {
  readonly storage: Storage;
  readonly getCommitCount: () => number;
  readonly getBatchCount: () => number;
};

/**
 * Wraps any Pi Durable `Storage` to count exact durable `commit()` invocations and write batches
 * without altering storage semantics.
 */
export function instrumentStorage(inner: Storage = new MemoryStorage()): InstrumentedStorageHandle {
  let commitCount = 0;
  let batchCount = 0;

  const storage = new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === "commit") {
        return (
          batches: Parameters<Storage["commit"]>[0],
          receive: Parameters<Storage["commit"]>[1],
          context: Parameters<Storage["commit"]>[2],
        ) => {
          commitCount += 1;
          batchCount += batches.length;
          return target.commit(batches, receive, context);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  return {
    storage,
    getCommitCount: () => commitCount,
    getBatchCount: () => batchCount,
  };
}
