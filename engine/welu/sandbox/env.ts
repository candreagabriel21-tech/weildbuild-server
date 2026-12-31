// The sandbox's view of the game: a COPY of the state. Reads are local; every
// write is applied to the copy AND sent to the host, which checks it.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { validOp } from '../../welu2/protocol';

export type Command = [string, ...unknown[]];

/** The page's window, or null inside a sandbox worker. Deliberately NOT
 *  `typeof window`: the browser bundler folds that expression to "always
 *  true" in app builds, which is wrong inside a worker and crashed every
 *  script on start. A property read on globalThis is never folded. */
export function hostWindow(): (Window & typeof globalThis) | null {
  const w = (globalThis as any).window;
  return w && typeof w.addEventListener === 'function' ? w : null;
}

export const env = {
  commands: [] as Command[],
  state: {
    objects: new Map<string, any>(), gameWeluScripts: [] as any[], playState: {} as any,
    globalVariables: {} as any, physicsSettings: {} as any, worldSettings: {} as any, netcode: undefined as any,
  },
  items: [] as string[],
  saved: Object.create(null) as Record<string, string | number | boolean>,
  input: { w: 0, h: 0, px: 0, py: 0, down: false, still: false, keys: [] as string[] },
  send(...command: Command) {
    if (env.commands.length >= 20_000) throw new Error('too many game changes in one frame');
    env.commands.push(command);
  },
  save(key: string, value: string | number | boolean | null) {
    if (value === null) delete env.saved[key]; else env.saved[key] = value;
    env.send('save', key, value);
  },
};

const s = () => env.state;
const patch = (id: string, fn: (o: any) => any) => { const o = s().objects.get(id); if (o) s().objects.set(id, fn(o)); };

const store: any = {
  get objects() { return s().objects; },
  get gameWeluScripts() { return s().gameWeluScripts; },
  get playState() { return s().playState; },
  get globalVariables() { return s().globalVariables; },
  get physicsSettings() { return s().physicsSettings; },
  get worldSettings() { return s().worldSettings; },
  get netcode() { return s().netcode; },
  updateObject(id: string, p: any) { patch(id, (o) => ({ ...o, ...p })); env.send('updateObject', id, p); },
  addObject(o: any) { s().objects.set(o.id, o); env.send('addObject', o); },
  removeObject(id: string) { s().objects.delete(id); env.send('removeObject', id); },
  addEffect(id: string, e: any) { patch(id, (o) => ({ ...o, effects: [...(o.effects ?? []), e] })); env.send('addEffect', id, e); },
  removeEffect(id: string, e: string) { patch(id, (o) => ({ ...o, effects: (o.effects ?? []).filter((x: any) => x.id !== e) })); env.send('removeEffect', id, e); },
  addBodyMover(id: string, m: any) { env.send('addBodyMover', id, m); },
  addJoint(j: any) { env.send('addJoint', j); },
  breakJoints(id: string) { env.send('breakJoints', id); },
  createExplosion(v: any, r: number, p: number) { env.send('createExplosion', v, r, p); },
  addConsoleMessage(type: string, message: string) { env.send('addConsoleMessage', type, String(message).slice(0, 2000)); },
  addScreenMessage(m: any) { env.send('addScreenMessage', m); },
  setGlobalVariable(n: string, v: unknown) { s().globalVariables = { ...s().globalVariables, [n]: v }; env.send('setGlobalVariable', n, v); },
  setPhysicsSettings(p: any) { s().physicsSettings = { ...s().physicsSettings, ...p }; env.send('setPhysicsSettings', p); },
  setWorldSettings(p: any) { s().worldSettings = { ...s().worldSettings, ...p }; env.send('setWorldSettings', p); },
  setPlayState(p: any) { s().playState = { ...s().playState, ...p }; env.send('setPlayState', p); },
};

export const useStudioStore = { getState: () => store };
export const isPart = (o: any): boolean => !!o && ['Block', 'Sphere', 'Wedge', 'Cylinder', 'Spawn', 'Button', 'Sign', 'Panel'].includes(o.type);
export const weildCodeEngine = { queuePlayerEffect: (effect: unknown) => env.send('playerEffect', effect) };
export const playSound = async (name: string, volume?: number) => env.send('playSound', name, volume ?? 0.5);
export const visualBus = {
  push(op: unknown) { if (!validOp(op)) return false; env.send('visual', op); return true; },
  clear() { env.send('visualClear'); },
};

(globalThis as any).__wbPlayerInventory = {
  giveItemByName: (n: string) => { env.items.push(n); env.send('give', n); return true; },
  removeItemByName: (n: string) => { const i = env.items.indexOf(n); if (i < 0) return false; env.items.splice(i, 1); env.send('remove', n); return true; },
  dropItemByName: (n: string) => { const i = env.items.indexOf(n); if (i < 0) return false; env.items.splice(i, 1); env.send('drop', n); return true; },
  itemNames: () => env.items.slice(),
};
