// Carries validated drawing ops from the script runtime to the viewport(s).
// It remembers the CURRENT picture, so a viewport that mounts late catches up.
import { Op, validOp } from './protocol';

const MAX_STATE = 40_000;
const state = new Map<string, Op>();
const listeners = new Set<(op: Op) => void>();

function forget(id: string) {
  const gone = [id];
  for (let i = 0; i < gone.length; i++) {
    for (const [key, op] of state) {
      const child = (op[0] === 'node' && op[3] === gone[i]) || (op[0] === 'parent' && op[2] === gone[i]);
      if (child && !gone.includes(op[1] as string)) gone.push(op[1] as string);
      if (key.slice(key.indexOf(':') + 1).split('/')[0] === gone[i]) state.delete(key);
    }
  }
}

export const visualBus = {
  push(op: unknown): boolean {
    if (!validOp(op)) return false;
    if (typeof window === 'undefined') return true; // game host: nothing to draw
    const [n, a, b] = op as [string, unknown, unknown];
    if (n === 'del') forget(a as string);
    else if (n === 'hudclear') { for (const k of state.keys()) if (k.startsWith('hud')) state.delete(k); }
    else {
      const key = `${n}:${String(a)}${n === 'hudset' ? '/' + String(b) : ''}`;
      if (n === 'parent') state.delete(key); // order matters for re-parenting
      if (state.size < MAX_STATE || state.has(key)) state.set(key, op);
    }
    listeners.forEach((l) => l(op));
    return true;
  },
  subscribe(listener: (op: Op) => void) {
    state.forEach(listener);
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  clear() {
    state.clear();
    listeners.forEach((l) => l(['reset']));
  },
};
