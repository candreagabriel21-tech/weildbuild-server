// WeLua 2 - THE TRUST BOUNDARY.
// Scripts never touch the page. They emit plain-data "ops"; the page checks
// every op here before the renderer sees it. Anything unknown is dropped.
export type Value = string | number | boolean | null | Value[] | { [k: string]: Value };
export type Op = [string, ...Value[]];
export interface Input { w: number; h: number; px: number; py: number; down: boolean; keys: string[]; still: boolean }
export type GameEvent = { type: 'click' | 'key'; id: string };

export const LIMITS = { opsPerFrame: 30_000, nodes: 8_000, geos: 1_500, mats: 600, texs: 40, hud: 80, text: 300, numbers: 240_000 };

const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) < 1e7;
const id = (v: unknown) => typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(v);
const ref = (v: unknown) => v === '' || id(v);
const color = (v: unknown) => typeof v === 'string' && /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8}|[0-9a-f]{4})$/i.test(v);
const nums = (v: unknown, max: number = LIMITS.numbers) => Array.isArray(v) && v.length <= max && v.every(num);
const text = (v: unknown) => typeof v === 'string' && v.length <= LIMITS.text;
const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

type Check = (v: unknown) => boolean;
const shape = (o: unknown, keys: Record<string, Check>) =>
  obj(o) && Object.keys(o).every((k) => Object.prototype.hasOwnProperty.call(keys, k) && keys[k](o[k]));

const GEO: Record<string, (a: number[]) => boolean> = {
  box: (a) => a.length === 3,
  cyl: (a) => a.length === 5 && a[3] <= 64 && a[4] <= 16,
  sphere: (a) => a.length === 3 && a[1] <= 64 && a[2] <= 64,
  torus: (a) => a.length === 4 && a[2] <= 32 && a[3] <= 96,
  dodeca: (a) => a.length === 1,
  icosa: (a) => a.length === 1,
  plane: (a) => a.length === 2,
  lathe: (a) => a.length >= 5 && a.length <= 401 && a.length % 2 === 1 && a[0] <= 64,
  extrude: (a) => a.length >= 8 && a.length <= 402 && a.length % 2 === 0,
  tris: (a) => a.length % 9 === 0,
};

const MAT = { color, emissive: color, rough: num, metal: num, opacity: num, flat: (v: unknown) => typeof v === 'boolean', fog: (v: unknown) => typeof v === 'boolean', tex: ref, asset: id };
const HUD = { x: num, y: num, w: num, size: num, value: num, anchor: id, color, bg: color, text, asset: id, visible: (v: unknown) => typeof v === 'boolean' };
const ENV = { sky: color, skyTop: color, fogColor: color, fogNear: num, fogFar: num, hemi: num, hemiSky: color, hemiGround: color, sun: num, sunX: num, sunY: num, sunZ: num, shadow: num, shadowRes: num };
const CMD: Record<string, Check[]> = {
  fill: [color], rect: [num, num, num, num, color], circle: [num, num, num, color],
  vgrad: [color, num, color, num], radial: [color, color, color],
};

export function validOp(op: unknown): op is Op {
  if (!Array.isArray(op)) return false;
  const [n, a, b, c, d, e] = op;
  switch (n) {
    case 'geo': return id(a) && typeof b === 'string' && Object.prototype.hasOwnProperty.call(GEO, b) && nums(c) && GEO[b](c as number[]) && num(d) && num(e);
    case 'mat': return id(a) && shape(b, MAT);
    case 'tex': return id(a) && num(b) && (b as number) >= 1 && (b as number) <= 512 && num(c) && Array.isArray(d) && d.length <= 600 &&
      d.every((cmd) => Array.isArray(cmd) && typeof cmd[0] === 'string' && Object.prototype.hasOwnProperty.call(CMD, cmd[0]) &&
        cmd.length === CMD[cmd[0]].length + 1 && CMD[cmd[0]].every((f, i) => f(cmd[i + 1])));
    case 'node': return id(a) && ['group', 'mesh', 'sprite', 'point'].includes(b as string) && ref(c) && ref(d) && ref(e);
    case 'p': case 'r': case 's': return id(a) && num(b) && num(c) && num(d);
    case 'vis': return id(a) && typeof b === 'boolean';
    case 'del': return id(a);
    case 'parent': return id(a) && ref(b);
    case 'opacity': case 'light': return id(a) && num(b);
    case 'tint': return id(a) && color(b);
    case 'blend': return id(a) && typeof b === 'boolean';
    case 'cam': return op.length === 10 && op.slice(1).every(num);
    case 'env': return shape(a, ENV);
    case 'hud': return id(a) && ['text', 'button', 'bar', 'panel', 'image'].includes(b as string) && shape(c, HUD);
    case 'hudset': return id(a) && typeof b === 'string' && Object.prototype.hasOwnProperty.call(HUD, b) && (HUD as Record<string, Check>)[b](c);
    case 'hudclear': return true;
    default: return false;
  }
}
