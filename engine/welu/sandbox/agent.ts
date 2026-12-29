// Runs INSIDE the sandbox (browser Web Worker or Node worker).
/* eslint-disable @typescript-eslint/no-explicit-any */
import { env } from './env';
import { scriptCore } from '../runtime-core';
import { WB_CAMERA_BRIDGE, WB_PLAYER_CONTROL_BRIDGE } from '../bridges';

export function createAgent(send: (message: unknown) => void) {
  const sync = (m: any) => {
    const st = env.state;
    for (const o of m.changed) st.objects.set(o.id, o);
    for (const id of m.removed) st.objects.delete(id);
    Object.assign(st, m.rest);
    env.items = m.items;
    env.input = m.input;
  };
  const report = (e: unknown) => env.state && env.commands.push(['addConsoleMessage', 'error', `[WeLua] ${String((e as Error)?.message ?? e)}`]);
  return (m: any) => {
    try {
      sync(m);
      const core = scriptCore as any;
      if (m.type === 'start') {
        env.saved = Object.assign(Object.create(null), m.saved);
        core.setWorldAuthority(m.authority);
        core.setLocalUsername(m.username);
        core.start();
      } else {
        for (const [name, args] of m.events) {
          try { core[name](...args); } catch (e) { report(e); }
        }
        core.step();
      }
    } catch (e) { report(e); }
    send({ commands: env.commands.splice(0), camera: { ...WB_CAMERA_BRIDGE }, control: { ...WB_PLAYER_CONTROL_BRIDGE } });
  };
}
