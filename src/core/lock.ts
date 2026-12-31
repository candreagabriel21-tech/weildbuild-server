// WeildBuild server, keyed async lock.
// Serialises async work per key (for example "friends:alice:bob") so two simultaneous
// clicks cannot interleave. Locks are released even when the task throws, and the map
// never keeps an entry after the last waiter is done.

const chains = new Map<string, Promise<void>>();

/** Run `task` after every earlier task with the same key has finished. Tasks with different keys run in parallel. */
export function withLock<T>(keys: string[], task: () => Promise<T>): Promise<T> {
  const sorted = [...new Set(keys)].sort();
  const key = sorted.join("\u0000");
  const previous = chains.get(key) || Promise.resolve();
  const run = previous.catch(() => undefined).then(task);
  const release = run.then(
    () => undefined,
    () => undefined
  );
  chains.set(key, release);
  void release.then(() => {
    if (chains.get(key) === release) chains.delete(key);
  });
  return run;
}

/** Tests only: number of keys currently locked. */
export function lockSize(): number {
  return chains.size;
}
