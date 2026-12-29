// WeLua 2 inside the Studio runtime: the `wb` library, plus part access.
import { LuaInterpreter, LuaTable, LuaError, LuaValue } from '../welu/lua-interpreter';
import { parseLua } from '../welu/lua-parser';
import { visualBus, env, hostWindow } from '../welu/sandbox/env';
import { LIBS } from './libs';

const MAX_OPS_PER_FRAME = 30_000;

/** `wb` is a superset of the older `welu` table (parts, players, events...). */
const BRIDGE = `
wb = host.use("wb")
use = host.use
wb.wait = host.wait
wb.save = host.save
wb.load = host.load
local hud = welu.hud
if hud then setmetatable(wb.hud, { __index = hud }) end
wb.env = function() end
wb.camera = welu.camera
if wb.camera then setmetatable(wb.camera, { __call = function() end }) end
local live = { gravity = true, timeOfDay = true, weather = true }
setmetatable(wb, {
  __index = welu,
  __newindex = function(t, k, v) if live[k] then welu[k] = v else rawset(t, k, v) end end,
})
`;

export interface StudioHost {
  spawn(fn: LuaValue, args: LuaValue[]): void;
  /** Source of a game script with this name, or null. */
  source(name: string): string | null;
  log(message: string): void;
}

export function installWeLua2(ip: LuaInterpreter, host: StudioHost) {
  let ops = 0;
  let numbers = 0;
  const modules = new Map<string, LuaValue>();

  function plain(v: LuaValue, depth = 0): unknown {
    if (v === null || typeof v === 'boolean') return v;
    if (typeof v === 'string') { if (v.length > 2000) throw new LuaError('text too long'); return v; }
    if (typeof v === 'number') { if (++numbers > 500_000) throw new LuaError('too much drawing data in one frame'); return v; }
    if (!(v instanceof LuaTable) || depth > 3) throw new LuaError('this value cannot be drawn');
    const n = v.length();
    if (n > 0) {
      const list: unknown[] = [];
      for (let i = 1; i <= n; i++) list.push(plain(v.get(i), depth + 1));
      return list;
    }
    return Object.fromEntries(v.entries().filter(([k]) => typeof k === 'string' && k !== '__proto__').map(([k, x]) => [k, plain(x, depth + 1)]));
  }

  const table = new LuaTable();
  const def = (name: string, fn: (args: LuaValue[]) => void) =>
    table.set(name, { native: (_ip: LuaInterpreter, args: LuaValue[]) => { fn(args); return null; } });
  def('op', (args) => {
    if (++ops > MAX_OPS_PER_FRAME) throw new LuaError('too many drawing operations in one frame');
    if (!visualBus.push(args.map((a) => plain(a)))) throw new LuaError(`invalid drawing operation "${String(args[0])}"`);
  });
  def('spawn', ([fn, ...args]) => host.spawn(fn, args));
  def('log', ([m]) => host.log(ip.toString(m)));
  table.set('wait', { nativeGen: function* (_ip: LuaInterpreter, [s]: LuaValue[]) {
    yield { type: 'wait' as const, seconds: typeof s === 'number' ? s : 0 };
  } });
  table.set('use', { nativeGen: function* (_ip: LuaInterpreter, [name]: LuaValue[]) {
    const key = String(name);
    if (modules.has(key)) return modules.get(key)!;
    const source = host.source(key) ?? (Object.prototype.hasOwnProperty.call(LIBS, key) ? LIBS[key] : null);
    if (source === null) throw new LuaError(`no module named "${key}"`);
    modules.set(key, null);
    const chunk = parseLua(source);
    const out = yield* ip.startCall({ body: { params: [], isVararg: false, body: chunk.body, line: 0, name: key }, closure: null }, []);
    modules.set(key, out[0] ?? true);
    return modules.get(key)!;
  } });
  const saveKey = (k: LuaValue) => { const key = ip.toString(k); if (!/^[A-Za-z0-9_.-]{1,40}$/.test(key)) throw new LuaError('save names use letters, numbers, _ . -'); return key; };
  def('save', ([k, v]) => {
    const key = saveKey(k);
    if (v !== null && typeof v !== 'string' && typeof v !== 'boolean' && !(typeof v === 'number' && Number.isFinite(v))) throw new LuaError('only text, numbers and true/false can be saved');
    if (typeof v === 'string' && v.length > 4000) throw new LuaError('saved text is too long');
    if (v !== null && !(key in env.saved) && Object.keys(env.saved).length >= 64) throw new LuaError('a game can save at most 64 values');
    env.save(key, v as string | number | boolean | null);
  });
  table.set('load', { native: (_ip: LuaInterpreter, [k]: LuaValue[]) => env.saved[saveKey(k)] ?? null });
  ip.globals.set('host', table);
  ip.globals.set('INPUT', LuaInterpreter.tableFrom({ w: 1280, h: 720, still: false }));
  ip.beginSlice();
  const boot = ip.runChunk(parseLua(BRIDGE));
  while (!boot.next().done) { /* the library never waits while loading */ }

  return {
    /** Called once per runtime tick: drives wb.onUpdate and HUD clicks. */
    frame(dt: number, clicks: string[]) {
      ops = 0;
      numbers = 0;
      // null inside a worker: fall back to a default viewport size there.
      const win = hostWindow();
      const still = !!win?.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      const w = win ? win.innerWidth : 1280;
      const h = win ? win.innerHeight : 720;
      const events = new LuaTable();
      clicks.forEach((id, i) => events.set(i + 1, LuaInterpreter.tableFrom({ type: 'click', id })));
      const i = env.input;
      const input = LuaInterpreter.tableFrom({ w: i.w || w, h: i.h || h, px: i.px, py: i.py, down: i.down, still: i.still || still });
      const keys = new LuaTable();
      i.keys.forEach((k) => keys.set(k, true));
      input.set('keys', keys);
      host.spawn(ip.globals.get('__frame'), [dt, input, events]);
    },
  };
}
