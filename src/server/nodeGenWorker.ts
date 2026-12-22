/** Runs the generation worker on a Node worker thread, which has no `self`. */
import { parentPort, type MessagePort } from 'node:worker_threads';

const scope: { onmessage: ((ev: { data: { port: MessagePort } }) => void) | null } = { onmessage: null };
(globalThis as { self?: unknown }).self = scope;
await import('./genWorker.ts');
parentPort!.on('message', (data: { port: MessagePort }) => scope.onmessage!({ data }));
