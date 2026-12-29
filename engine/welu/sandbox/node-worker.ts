// Game-server sandbox entry (worker_threads).
import { parentPort } from 'worker_threads';
import { createAgent } from './agent';

const handle = createAgent((m) => parentPort!.postMessage(m));
parentPort!.on('message', handle);
