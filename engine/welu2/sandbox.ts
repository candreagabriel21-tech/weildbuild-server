// WeLua 2 - page side: starts the worker, feeds it frames, watches for hangs
// and passes only VALIDATED ops to the renderer.
import { validOp, Input, GameEvent, Op, LIMITS } from './protocol';
import type { Result } from './machine';

export interface Port { postMessage(m: unknown): void; terminate(): void; onmessage: ((e: any) => void) | null; onerror?: ((e: any) => void) | null }

export function runSandbox(o: {
  port: Port; files: Record<string, string>; entry: string;
  input: () => Input; apply: (op: Op) => void; log?: (m: string) => void;
}) {
  const events: GameEvent[] = [];
  let busy = true, dead = false, last = 0, raf = 0, watchdog: ReturnType<typeof setTimeout>;
  const log = o.log ?? ((m: string) => console.log('[WeLua2]', m));
  const stop = () => { dead = true; cancelAnimationFrame(raf); clearTimeout(watchdog); o.port.terminate(); };
  const arm = (ms: number) => {
    clearTimeout(watchdog);
    watchdog = setTimeout(() => { log('script stopped: it took too long'); stop(); }, ms);
  };
  o.port.onmessage = ({ data }: { data: Result }) => {
    clearTimeout(watchdog);
    if (dead) return;
    let bad = 0;
    for (const op of Array.isArray(data?.ops) ? data.ops.slice(0, LIMITS.opsPerFrame) : []) {
      if (!validOp(op)) bad++;
      else { try { o.apply(op); } catch { bad++; } }
    }
    if (bad) log(`${bad} invalid operation(s) ignored`);
    (data?.logs ?? []).slice(0, 50).forEach((m) => log(String(m)));
    busy = false;
  };
  o.port.onerror = () => { log('script worker crashed'); stop(); };
  const loop = (ms: number) => {
    if (dead) return;
    if (!busy) {
      busy = true;
      const dt = Math.min((ms - last) / 1000, 0.05) || 0.016;
      last = ms;
      arm(4000);
      o.port.postMessage({ type: 'frame', dt, input: o.input(), events: events.splice(0) });
    }
    raf = requestAnimationFrame(loop);
  };
  arm(15000);
  o.port.postMessage({ type: 'start', files: o.files, entry: o.entry, input: o.input() });
  raf = requestAnimationFrame(loop);
  return { stop, emit: (e: GameEvent) => { if (events.length < 20) events.push(e); } };
}
