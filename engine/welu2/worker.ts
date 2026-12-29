// WeLua 2 - worker entry. Scripts run HERE, away from the page, its cookies
// and its DOM. If one hangs or eats memory, the page terminates this worker.
import { createMachine } from './machine';

const scope = globalThis as unknown as Record<string, unknown> & { postMessage(m: unknown): void; onmessage: ((e: { data: any }) => void) | null };

// Defence in depth: the language has no network access, and the worker it
// runs in has none either.
for (const k of ['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'importScripts', 'indexedDB', 'caches', 'BroadcastChannel', 'Worker', 'WebTransport']) {
  try { Object.defineProperty(scope, k, { value: undefined, configurable: false, writable: false }); } catch { /* not present */ }
}

let machine: ReturnType<typeof createMachine> | null = null;
scope.onmessage = ({ data }) => {
  if (data.type === 'start') {
    machine = createMachine(data.files);
    scope.postMessage(machine.start(data.entry, data.input));
  } else if (data.type === 'frame' && machine) {
    scope.postMessage(machine.frame(data.dt, data.input, data.events));
  }
};
