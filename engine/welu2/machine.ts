// WeLua 2 - the virtual machine. Pure logic: no DOM, no network.
// Runs inside a Web Worker (worker.ts), and in Node for tests.
import { LuaInterpreter, LuaTable, LuaError, LuaValue, YieldSignal, setPrintSink } from '../welu/lua-interpreter';
import { parseLua } from '../welu/lua-parser';
import { LIMITS, Op, Value, Input, GameEvent } from './protocol';

interface Thread { gen: Generator<YieldSignal, unknown, unknown>; wake: number }
export interface Result { ops: Op[]; logs: string[] }

const MAX_THREADS = 200;
const MAX_QUEUE = 600;

export function createMachine(files: Record<string, string>) {
  let ops: Op[] = [];
  let logs: string[] = [];
  let time = 0;
  let threads: Thread[] = [];
  let queue: { fn: LuaValue; args: LuaValue[] }[] = [];
  let numbers = 0;
  const seen = new Set<string>();
  const modules = new Map<string, LuaValue>();
  const ip = new LuaInterpreter({ sliceMs: 4000, maxSteps: 30_000_000 });

  const log = (m: string) => { if (logs.length < 50) logs.push(m.slice(0, 300)); };
  setPrintSink(log);

  /** Lua -> plain data, with depth and size limits (cycles cannot hang it). */
  function plain(v: LuaValue, depth = 0): Value {
    if (v === null || typeof v === 'boolean') return v;
    if (typeof v === 'string' && v.length > 2000) throw new LuaError('text too long to send to the host');
    if (typeof v === 'number') { if (++numbers > LIMITS.numbers * 2) throw new LuaError('too much data in one frame'); return v; }
    if (typeof v === 'string') return v;
    if (!(v instanceof LuaTable) || depth > 3) throw new LuaError('this value cannot be sent to the host');
    const n = v.length();
    if (n > 0) {
      const list: Value[] = [];
      for (let i = 1; i <= n; i++) list.push(plain(v.get(i), depth + 1));
      return list;
    }
    const out: { [k: string]: Value } = Object.create(null);
    for (const [k, val] of v.entries()) if (typeof k === 'string' && k !== '__proto__') out[k] = plain(val, depth + 1);
    return { ...out };
  }

  function resume(t: Thread) {
    ip.beginSlice();
    try {
      const r = t.gen.next();
      if (r.done) return;
      t.wake = time + Math.max(0, Number(r.value.seconds) || 0);
      if (threads.length < MAX_THREADS) threads.push(t);
      else log('too many waiting tasks - one was dropped');
    } catch (e) {
      const msg = e instanceof LuaError ? `line ${e.line}: ${ip.toString(e.value)}` : String((e as Error)?.message ?? e);
      if (!seen.has(msg) && seen.size < 40) { seen.add(msg); log('error: ' + msg); }
    }
  }
  // Tasks are QUEUED, never run inside the caller: running them inline would
  // give the caller a fresh step budget and let a spawn loop live forever.
  const spawn = (fn: LuaValue, args: LuaValue[]) => {
    if (queue.length >= MAX_QUEUE) throw new LuaError('too many tasks started at once');
    queue.push({ fn, args });
  };
  /** Run queued tasks, with a ceiling on tasks and on total time. */
  function drain(ms: number) {
    const end = performance.now() + ms;
    let n = 0;
    while (queue.length && n++ < MAX_QUEUE && performance.now() < end) {
      const next = queue.shift()!;
      resume({ gen: ip.startCall(next.fn, next.args), wake: 0 });
    }
    if (queue.length) { queue = []; log('frame overloaded - some tasks were skipped'); }
  }

  // ── the whole kernel: five functions. Everything else is written in Lua. ──
  const host = new LuaTable();
  const def = (name: string, native: (args: LuaValue[]) => LuaValue | void) =>
    host.set(name, { native: (_ip: LuaInterpreter, args: LuaValue[]) => native(args) ?? null });
  def('op', (args) => {
    if (ops.length >= LIMITS.opsPerFrame) throw new LuaError('too many drawing operations in one frame');
    ops.push(args.map((a) => plain(a)) as unknown as Op);
  });
  def('spawn', ([fn, ...args]) => { spawn(fn, args); });
  def('log', ([m]) => log(ip.toString(m)));
  host.set('wait', { nativeGen: function* (_ip: LuaInterpreter, [s]: LuaValue[]) {
    yield { type: 'wait' as const, seconds: typeof s === 'number' ? s : 0 };
  } });
  host.set('use', { nativeGen: function* (_ip: LuaInterpreter, [name]: LuaValue[]) {
    const key = String(name);
    if (modules.has(key)) return modules.get(key)!;
    if (!Object.prototype.hasOwnProperty.call(files, key)) throw new LuaError(`no module named "${key}"`);
    modules.set(key, null);
    const chunk = parseLua(files[key]);
    const out = yield* ip.startCall({ body: { params: [], isVararg: false, body: chunk.body, line: 0, name: key }, closure: null }, []);
    modules.set(key, out[0] ?? true);
    return modules.get(key)!;
  } });
  ip.globals.set('host', host);
  ip.globals.set('load', null);

  let onFrame: LuaValue = null;
  const table = (o: Record<string, LuaValue>) => LuaInterpreter.tableFrom(o);
  const flush = (): Result => { const r = { ops, logs }; ops = []; logs = []; numbers = 0; return r; };

  return {
    /** Load the prelude (module "wb") and then the entry script. */
    start(entry: string, input: Input): Result {
      try {
        ip.globals.set('INPUT', table({ w: input.w, h: input.h, still: input.still }));
        const chunk = parseLua(`wb = host.use("wb")\nuse = host.use\nhost.use(${JSON.stringify(entry)})`);
        resume({ gen: ip.runChunk(chunk) as Thread['gen'], wake: 0 });
        drain(5000);
        onFrame = ip.globals.get('__frame');
      } catch (e) { log('error: ' + String((e as Error).message)); }
      return flush();
    },
    frame(dt: number, input: Input, events: GameEvent[]): Result {
      time += dt;
      (ip as unknown as { sliceMs: number }).sliceMs = 100;
      const due = threads.filter((t) => t.wake <= time);
      threads = threads.filter((t) => t.wake > time);
      due.forEach(resume);
      if (onFrame !== null) {
        const keys = new LuaTable();
        input.keys.slice(0, 16).forEach((k) => keys.set(k, true));
        const ev = new LuaTable();
        events.slice(0, 20).forEach((e, i) => ev.set(i + 1, table({ type: e.type, id: e.id })));
        queue.push({ fn: onFrame, args: [dt, table({ w: input.w, h: input.h, px: input.px, py: input.py, down: input.down, still: input.still, keys }), ev] });
      }
      drain(500);
      return flush();
    },
  };
}
