// THE DOORWAY. Runs outside the sandbox and treats every message as hostile:
// only listed actions, only listed fields, only sane values.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { validOp } from '../../welu2/protocol';

const PARTS = ['Block', 'Sphere', 'Wedge', 'Cylinder', 'Spawn', 'Button', 'Sign', 'Panel'];
const MAX_NEW_PARTS = 3000;
const num = (v: unknown, max = 1e6) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= max;
const str = (v: unknown, max = 200) => typeof v === 'string' && v.length <= max;
const bool = (v: unknown) => typeof v === 'boolean';
const vec = (v: any) => !!v && num(v.x) && num(v.y) && num(v.z);

/** Plain data only: bounded depth and size, no prototype keys. */
export function plainData(v: unknown, depth = 0, budget = { n: 4000 }): boolean {
  if (--budget.n < 0 || depth > 7) return false;
  if (v === null || v === undefined || typeof v === 'boolean') return true;
  if (typeof v === 'number') return Number.isFinite(v);
  if (typeof v === 'string') return v.length <= 20_000;
  if (typeof v !== 'object') return false;
  if (Array.isArray(v)) return v.length <= 1000 && v.every((x) => plainData(x, depth + 1, budget));
  return Object.keys(v).every((k) => !['__proto__', 'constructor', 'prototype'].includes(k) && plainData((v as any)[k], depth + 1, budget));
}

const FIELDS: Record<string, (v: any) => boolean> = {
  position: vec, size: (v) => vec(v) && v.x > 0 && v.y > 0 && v.z > 0 && v.x < 5000 && v.y < 5000 && v.z < 5000,
  rotation: vec, color: (v) => str(v, 40), name: (v) => str(v, 100), label: (v) => str(v, 500), material: (v) => str(v, 40),
  transparency: (v) => num(v, 1), reflectance: (v) => num(v, 1), anchored: bool, canCollide: bool, showInWorld: bool,
};
const PLAY: Record<string, (v: any) => boolean> = {
  teleportPosition: vec, characterHealth: num, characterMaxHealth: num, characterSpeed: (v) => num(v, 500), pendingRespawn: num,
};
const WORLD: Record<string, (v: any) => boolean> = { gravity: (v) => num(v, 1000), timeOfDay: num, weatherType: (v) => str(v, 30), weatherIntensity: num };
const fields = (o: any, table: Record<string, (v: any) => boolean>) =>
  !!o && Object.keys(o).every((k) => Object.prototype.hasOwnProperty.call(table, k) && table[k](o[k]));

export interface GateDeps {
  store(): any;
  playerEffect(effect: any): void;
  sound(name: string, volume: number): void;
  inventory(): any;
  visual(op: any): void;
  visualClear(): void;
  save(key: string, value: any): void;
}

export function createGate(deps: GateDeps) {
  let created = 0;
  return function apply(command: unknown): boolean {
    if (!Array.isArray(command) || !plainData(command, 0, { n: 260_000 })) return false;
    const [name, a, b, c] = command as any[];
    const st = deps.store();
    const has = (id: unknown) => str(id) && st.objects.has(id);
    switch (name) {
      case 'updateObject':
        if (!has(a) || !fields(b, FIELDS)) return false;
        st.updateObject(a, b); return true;
      case 'addObject': {
        if (!a || !str(a.id, 80) || st.objects.has(a.id) || !PARTS.includes(a.type) || !vec(a.position) || !vec(a.size) || created >= MAX_NEW_PARTS) return false;
        // A clone may keep its scripts, but a script can never write NEW code into the game.
        if (a.weluScripts?.length) {
          const known = new Set<string>();
          st.objects.forEach((o: any) => (o.weluScripts ?? []).forEach((s: any) => known.add(s.code)));
          if (!a.weluScripts.every((s: any) => known.has(s.code))) return false;
        }
        if ('weildScripts' in a && a.weildScripts?.length) return false;
        created++;
        st.addObject(a); return true;
      }
      case 'removeObject': if (!has(a)) return false; st.removeObject(a); return true;
      case 'addEffect': if (!has(a) || !b || !str(b.type, 30)) return false; st.addEffect(a, b); return true;
      case 'removeEffect': if (!has(a) || !str(b)) return false; st.removeEffect(a, b); return true;
      case 'addBodyMover': if (!has(a) || !b) return false; st.addBodyMover(a, b); return true;
      case 'addJoint': if (!a) return false; st.addJoint(a); return true;
      case 'breakJoints': if (!has(a)) return false; st.breakJoints(a); return true;
      case 'createExplosion': if (!vec(a) || !num(b, 200) || !num(c)) return false; st.createExplosion(a, b, c); return true;
      case 'addConsoleMessage': if (!['info', 'success', 'warn', 'error'].includes(a) || !str(b, 2000)) return false; st.addConsoleMessage(a, b); return true;
      case 'addScreenMessage': if (!a || !str(a.message, 500)) return false;
        st.addScreenMessage({ message: a.message, position: 'top', textColor: str(a.textColor, 40) ? a.textColor : '#ffffff', fontStyle: 'bold', fontSize: 20, backgroundColor: 'rgba(0,0,0,0.45)', duration: num(a.duration, 60) ? a.duration : 3 });
        return true;
      case 'setGlobalVariable': if (!str(a, 100) || !(str(b, 2000) || num(b, 1e12) || bool(b))) return false; st.setGlobalVariable(a, b); return true;
      case 'setPhysicsSettings': if (!fields(a, { gravity: WORLD.gravity })) return false; st.setPhysicsSettings(a); return true;
      case 'setWorldSettings': if (!fields(a, WORLD)) return false; st.setWorldSettings(a); return true;
      case 'setPlayState': if (!fields(a, PLAY)) return false; st.setPlayState(a); return true;
      case 'playerEffect': if (!a) return false; deps.playerEffect(a); return true;
      case 'playSound': if (!str(a, 60) || !num(b, 1)) return false; deps.sound(a, b); return true;
      case 'give': if (!str(a, 100)) return false; deps.inventory()?.giveItemByName?.(a); return true;
      case 'remove': if (!str(a, 100)) return false; deps.inventory()?.removeItemByName?.(a); return true;
      case 'drop': if (!str(a, 100)) return false; deps.inventory()?.dropItemByName?.(a); return true;
      case 'visual': if (!validOp(a)) return false; deps.visual(a); return true;
      case 'visualClear': deps.visualClear(); return true;
      case 'save': if (!/^[A-Za-z0-9_.-]{1,40}$/.test(a) || !(b === null || str(b, 4000) || num(b, 1e15) || bool(b))) return false; deps.save(a, b); return true;
      default: return false;
    }
  };
}
