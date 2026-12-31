// Browser sandbox entry: no DOM, no cookies, and network access removed.
import { createAgent } from './agent';

const scope = globalThis as any;
for (const k of ['fetch', 'XMLHttpRequest', 'WebSocket', 'WebTransport', 'EventSource', 'importScripts', 'indexedDB', 'caches', 'BroadcastChannel', 'Worker']) {
  try { Object.defineProperty(scope, k, { value: undefined, configurable: false, writable: false }); } catch { /* not present */ }
}
const handle = createAgent((m) => scope.postMessage(m));
scope.onmessage = (e: { data: unknown }) => handle(e.data);
