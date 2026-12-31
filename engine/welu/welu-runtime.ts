// WeLua, host side. Same interface as before, but no script code runs here:
// it all runs in a sandbox, which only reaches the game through gate.ts.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { useStudioStore } from '../studio-store';
import { weildCodeEngine } from '../weildcode-engine';
import { playSound } from '../sounds';
import { visualBus } from '../welu2/visual-bus';
import { WB_CAMERA_BRIDGE, WB_PLAYER_CONTROL_BRIDGE } from './bridges';
import { createGate } from './sandbox/gate';

export { WB_CAMERA_BRIDGE, WB_PLAYER_CONTROL_BRIDGE };

export interface Sandbox {
  post(message: unknown): void;
  terminate(): void;
  onMessage(handler: (message: any) => void): void;
  onError(handler: (error: unknown) => void): void;
}

const browserSandbox = (): Sandbox => {
  const w = new Worker(new URL('./sandbox/web-worker.ts', import.meta.url), { type: 'module' });
  return {
    post: (m) => w.postMessage(m),
    terminate: () => w.terminate(),
    onMessage: (h) => { w.onmessage = (e) => h(e.data); },
    onError: (h) => { w.onerror = h; },
  };
};

const signature = (o: any) => {
  const p = o.position, r = o.rotation, z = o.size;
  return `${p?.x},${p?.y},${p?.z},${r?.x},${r?.y},${r?.z},${z?.x},${z?.y},${z?.z},${o.color},${o.name}`;
};

class SandboxedRuntime {
  private factory: () => Sandbox = browserSandbox;
  private box: Sandbox | null = null;
  private busy = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private watchdog: ReturnType<typeof setTimeout> | null = null;
  private events: [string, unknown[]][] = [];
  private sent = new Map<string, { ref: unknown; sig: string }>();
  private authority = true;
  private username = 'Player';
  private gameId = 'studio';
  private unbind: (() => void) | null = null;
  private input = { w: 0, h: 0, px: 0, py: 0, down: false, still: false, keys: [] as string[] };

  /** The game server plugs in its own worker here. */
  setSandboxFactory(factory: () => Sandbox) { this.factory = factory; }
  setWorldAuthority(a: boolean) { this.authority = a; }
  isWorldAuthority() { return this.authority; }
  /** Keeps each game's saved data separate. */
  setGameId(id: string) { this.gameId = id; }
  setLocalUsername(n: string | undefined) { this.username = n || 'Player'; }
  getLocalUsername() { return this.username; }
  isRunning() { return !!this.box; }

  start(): void {
    if (this.box) return;
    this.resetBridges();
    visualBus.clear();
    this.events = [];
    this.sent.clear();
    const store = useStudioStore.getState() as any;
    let scripts = (store.gameWeluScripts ?? []).some((s: any) => s.enabled);
    store.objects.forEach((o: any) => { if (o.weluScripts?.some((s: any) => s.enabled)) scripts = true; });
    if (!scripts) return;

    let box: Sandbox;
    try { box = this.factory(); } catch (e) {
      // never fall back to running scripts outside the sandbox
      store.addConsoleMessage('error', `[WeLua] Could not create the script sandbox: ${String(e)}`);
      return;
    }
    this.box = box;
    const gate = createGate({
      store: () => useStudioStore.getState(),
      playerEffect: (e) => weildCodeEngine.queuePlayerEffect(e),
      sound: (n, v) => void playSound(n as any, v),
      inventory: () => (globalThis as any).__wbPlayerInventory,
      visual: (op) => visualBus.push(op),
      visualClear: () => visualBus.clear(),
      save: (k, v) => this.writeSave(k, v),
    });
    let warned = false;
    box.onMessage((m) => {
      if (this.box !== box) return;
      clearTimeout(this.watchdog!);
      for (const command of Array.isArray(m?.commands) ? m.commands.slice(0, 20_000) : []) {
        let ok = false;
        try { ok = gate(command); } catch { ok = false; }
        if (!ok && !warned) { warned = true; (useStudioStore.getState() as any).addConsoleMessage('warn', `[WeLua] Blocked a change that is not allowed (${String(command?.[0]).slice(0, 30)}).`); }
      }
      this.applyBridges(m);
      this.busy = false;
    });
    box.onError(() => this.fail('The script sandbox crashed.'));
    this.bindBrowser();
    this.post({ type: 'start', authority: this.authority, username: this.username, saved: this.readSave() }, 15_000);
    const loop = () => {
      if (this.box !== box) return;
      if (!this.busy) this.post({ type: 'step', events: this.events.splice(0) }, 5_000);
      this.timer = setTimeout(loop, 16);
    };
    this.timer = setTimeout(loop, 16);
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.watchdog) clearTimeout(this.watchdog);
    this.box?.terminate();
    this.box = null;
    this.busy = false;
    this.unbind?.();
    this.unbind = null;
    this.events = [];
    this.resetBridges();
    visualBus.clear();
    this.authority = true;
    this.username = 'Player';
  }

  private fail(reason: string) {
    (useStudioStore.getState() as any).addConsoleMessage('error', `[WeLua] ${reason} Scripts were stopped.`);
    this.stop();
  }

  private post(message: any, timeout: number) {
    const st = useStudioStore.getState() as any;
    const changed: unknown[] = [];
    const removed: string[] = [];
    st.objects.forEach((o: any, id: string) => {
      const sig = signature(o), old = this.sent.get(id);
      if (!old || old.ref !== o || old.sig !== sig) { changed.push(o); this.sent.set(id, { ref: o, sig }); }
    });
    this.sent.forEach((_, id) => { if (!st.objects.has(id)) { removed.push(id); this.sent.delete(id); } });
    this.busy = true;
    this.watchdog = setTimeout(() => this.fail('A script took too long.'), timeout);
    try {
      // JSON round trip: only plain data crosses, never functions or live objects
      this.box!.post(JSON.parse(JSON.stringify({
        ...message, changed, removed, input: this.input,
        items: (globalThis as any).__wbPlayerInventory?.itemNames?.() ?? [],
        rest: {
          gameWeluScripts: st.gameWeluScripts ?? [], playState: st.playState ?? {}, globalVariables: st.globalVariables ?? {},
          physicsSettings: st.physicsSettings ?? {}, worldSettings: st.worldSettings ?? {},
          netcode: st.netcode ? { mode: st.netcode.mode } : null,
        },
      })));
    } catch (e) { this.fail(`Could not send the game to the sandbox: ${String(e)}`); }
  }

  private saveSlot() { return `wb-save:${this.gameId}`; }
  private readSave(): Record<string, unknown> {
    try { return JSON.parse(globalThis.localStorage?.getItem(this.saveSlot()) ?? '{}'); } catch { return {}; }
  }
  private writeSave(key: string, value: unknown) {
    const data = this.readSave();
    if (value === null) delete data[key]; else if (key in data || Object.keys(data).length < 64) data[key] = value;
    try { globalThis.localStorage?.setItem(this.saveSlot(), JSON.stringify(data)); } catch { /* storage full or missing */ }
  }

  private resetBridges() {
    Object.assign(WB_CAMERA_BRIDGE, { active: false, position: null, yaw: null, pitch: null, nonce: WB_CAMERA_BRIDGE.nonce + 1 });
    Object.assign(WB_PLAYER_CONTROL_BRIDGE, { frozen: false, nonce: WB_PLAYER_CONTROL_BRIDGE.nonce + 1 });
  }
  private applyBridges(m: any) {
    const c = m?.camera, p = m?.control;
    const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    if (c && c.nonce !== undefined) {
      const q = c.position;
      Object.assign(WB_CAMERA_BRIDGE, { active: c.active === true, yaw: n(c.yaw), pitch: n(c.pitch), nonce: n(c.nonce) ?? 0,
        position: q && n(q.x) !== null && n(q.y) !== null && n(q.z) !== null ? { x: q.x, y: q.y, z: q.z } : null });
    }
    if (p) Object.assign(WB_PLAYER_CONTROL_BRIDGE, { frozen: p.frozen === true, nonce: n(p.nonce) ?? 0 });
  }

  /** Forward keys, mouse and damage events. Typing in form fields is never forwarded. */
  private bindBrowser() {
    if (typeof window === 'undefined' || !window.addEventListener) return;
    const typing = (e: Event) => !!(e.target as HTMLElement | null)?.closest?.('input, textarea, select, [contenteditable]');
    const handlers: [string, (e: any) => void][] = [
      ['wb:player-damaged', (e) => this.handlePlayerDamaged(String(e.detail?.username ?? ''), Number(e.detail?.amount ?? 0), Number(e.detail?.healthAfter ?? 0))],
      ['wb:player-died', (e) => this.handlePlayerDied(String(e.detail?.username ?? ''))],
      ['keydown', (e) => { const k = String(e.key).toLowerCase(); if (!typing(e) && !this.input.keys.includes(k) && this.input.keys.length < 16) this.input.keys.push(k); }],
      ['keyup', (e) => { this.input.keys = this.input.keys.filter((k) => k !== String(e.key).toLowerCase()); }],
      ['blur', () => { this.input.keys = []; this.input.down = false; }],
      ['pointermove', (e) => { this.input.w = window.innerWidth; this.input.h = window.innerHeight; this.input.px = e.clientX / window.innerWidth - 0.5; this.input.py = e.clientY / window.innerHeight - 0.5; }],
      ['pointerdown', () => { this.input.down = true; }],
      ['pointerup', () => { this.input.down = false; }],
    ];
    handlers.forEach(([n, h]) => window.addEventListener(n, h));
    this.unbind = () => handlers.forEach(([n, h]) => window.removeEventListener(n, h));
  }

  private emit(name: string, args: unknown[]) {
    if (this.box && this.events.length < 500) this.events.push([name, args.map((a) => a ?? null)]);
  }
  handleClick(partId: string, actor?: string): void { this.emit('handleClick', [partId, actor]); }
  handleTouch(partId: string, touchType: 'player' | 'parts' | 'any', actor?: string, actorName?: string): void { this.emit('handleTouch', [partId, touchType, actor, actorName]); }
  handleDestroyed(partId: string): void { this.emit('handleDestroyed', [partId]); }
  handleKeyDown(key: string): void { this.emit('handleKeyDown', [key]); }
  handleChat(username: string, message: string): void { this.emit('handleChat', [username, message]); }
  handlePlayerJoined(username: string): void { this.emit('handlePlayerJoined', [username]); }
  handlePlayerLeft(username: string): void { this.emit('handlePlayerLeft', [username]); }
  handlePlayerDied(username: string): void { this.emit('handlePlayerDied', [username]); }
  handlePlayerDamaged(username: string, amount: number, healthAfter: number): void { this.emit('handlePlayerDamaged', [username, amount, healthAfter]); }
  handleItemUsed(itemName: string, actor?: string): void { this.emit('handleItemUsed', [itemName, actor]); }
  handleItemEquipped(itemName: string): void { this.emit('handleItemEquipped', [itemName]); }
  handleItemUnequipped(itemName: string): void { this.emit('handleItemUnequipped', [itemName]); }
  handleGrabbed(itemName: string): void { this.emit('handleGrabbed', [itemName]); }
  handleDropped(itemName: string): void { this.emit('handleDropped', [itemName]); }
  handleVisualClick(id: string): void { this.emit('handleVisualClick', [id]); }
  handlePartCreated(partId: string): void { this.emit('handlePartCreated', [partId]); }
}

export const weluRuntime = new SandboxedRuntime();
