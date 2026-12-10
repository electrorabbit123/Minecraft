/**
 * Generation worker entry point. Receives a MessagePort (connected to the server host worker)
 * and answers chunk requests on it. Holds a generator and its caches; no world state.
 */
import { describeError } from '../core/errors.ts';
import { parseSeed } from '../core/rng.ts';
import { createGenerator, loadContent } from '../content/content.ts';
import type { OverworldGenerator } from '../gen/overworld.ts';
import { encodeChunk } from '../world/chunkCodec.ts';
import type { GenRequest, GenResponse } from './chunkSource.ts';

const scope = self as unknown as { onmessage: ((ev: MessageEvent<{ port: MessagePort }>) => void) | null };
const content = loadContent();

scope.onmessage = (ev) => {
  const port = ev.data.port;
  let generator: OverworldGenerator | null = null;
  port.onmessage = (msg: MessageEvent<GenRequest>) => {
    const req = msg.data;
    if (req.t === 'init') {
      generator = createGenerator(content, req.dimension!, parseSeed(req.seedText!));
      return;
    }
    const reply = (r: GenResponse, transfer: Transferable[] = []): void => port.postMessage(r, transfer);
    try {
      if (!generator) throw new Error('generator not initialised');
      const chunk = generator.generateChunk(req.cx!, req.cz!);
      const data = encodeChunk(chunk, content.blocks, content.biomes, chunk.blockEntities.size > 0 || chunk.savedEntities.length > 0 ? 'save' : 'net', false);
      reply({ id: req.id!, data }, [data.buffer as ArrayBuffer]);
    } catch (e) {
      reply({ id: req.id!, error: String(describeError(e).message) });
    }
  };
};
