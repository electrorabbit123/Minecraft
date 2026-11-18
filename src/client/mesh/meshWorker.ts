/**
 * Mesh worker entry point. Stateless: each job carries everything needed to build one section,
 * so any number of these can run in parallel and none of them holds world data.
 */
import { describeError } from '../../core/errors.ts';
import { loadContent } from '../../content/content.ts';
import { buildTintTables } from './meshInput.ts';
import { meshSection, type MeshInput, type MeshOutput } from './mesher.ts';

export interface MeshJob {
  id: number;
  input: MeshInput;
}
export interface MeshResult {
  id: number;
  output?: MeshOutput;
  error?: string;
  /** Milliseconds spent meshing, for the performance overlay. */
  ms: number;
}

const scope = self as unknown as { onmessage: ((ev: MessageEvent<MeshJob>) => void) | null; postMessage(msg: MeshResult, transfer: Transferable[]): void };
const content = loadContent();
const tints = buildTintTables(content.biomes);

scope.onmessage = (ev) => {
  const job = ev.data;
  const start = performance.now();
  try {
    const output = meshSection(job.input, content.blocks, tints);
    scope.postMessage({ id: job.id, output, ms: performance.now() - start }, [output.opaque.data, output.cutout.data, output.translucent.data]);
  } catch (e) {
    scope.postMessage({ id: job.id, error: String(describeError(e).message), ms: performance.now() - start }, []);
  }
};
