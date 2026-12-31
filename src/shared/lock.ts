// In-memory per-player queue (the Main Server runs as one instance).
const tails = new Map<string, Promise<unknown>>();

export async function withUserLock<T>(names: string[], work: () => Promise<T>): Promise<T> {
  const keys = [...new Set(names.filter(Boolean))].sort();
  const waits = keys.map((k) => tails.get(k));
  let release!: () => void;
  const mine = new Promise<void>((r) => (release = r));
  for (const k of keys) tails.set(k, mine);
  await Promise.all(waits);
  try {
    return await work();
  } finally {
    release();
    for (const k of keys) if (tails.get(k) === mine) tails.delete(k);
  }
}
