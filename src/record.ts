import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { BridgeRecordStep } from './protocol';

export type StepWriter = {
  add: (message: BridgeRecordStep) => void;
  // Once every step added so far is written: their count, and the first write error if one failed.
  finish: () => Promise<{ steps: number; recordError?: string }>;
};

/**
 * browsewiz_chat's recording in `recordDir`: `steps/NNN.jpg` for each step with a screenshot and `steps/steps.json`
 * listing every step as `{n, ...step, screenshot: 'NNN.jpg' | null}`, rewritten after each one. That is the layout the
 * eval runner writes (writeSteps in extension/evals/lib/run-case.ts), so the Online-Mind2Web export
 * (benchmarks/online-mind2web-harness/src/export.ts) reads either.
 * Rejects before anything runs when `recordDir` isn't an absolute path or `steps/` can't be written.
 */
export const createStepWriter = async (recordDir: unknown): Promise<StepWriter> => {
  if (typeof recordDir !== 'string' || !path.isAbsolute(recordDir)) throw new Error('recordDir must be an absolute folder path.');
  const dir = path.join(recordDir, 'steps');
  const records: Record<string, unknown>[] = [];
  const writeList = () => fs.writeFile(path.join(dir, 'steps.json'), `${JSON.stringify(records, null, 2)}\n`);
  try {
    await fs.mkdir(dir, { recursive: true });
    // Proves the folder is writable, and replaces an earlier run's list.
    await writeList();
  } catch (error) {
    throw new Error(`Can't write to recordDir ${recordDir}: ${error instanceof Error ? error.message : String(error)}`);
  }
  let queue = Promise.resolve();
  let recordError: string | undefined;
  const add = ({ step, jpeg }: BridgeRecordStep) => {
    queue = queue.then(async () => {
      const n = records.length + 1;
      const name = `${String(n).padStart(3, '0')}.jpg`;
      if (jpeg) await fs.writeFile(path.join(dir, name), Buffer.from(jpeg, 'base64'));
      records.push({ n, ...step, screenshot: jpeg ? name : null });
      await writeList();
    }).catch((error) => { recordError ??= error instanceof Error ? error.message : String(error); });
  };
  const finish = async () => {
    await queue;
    return { steps: records.length, ...(recordError && { recordError }) };
  };
  return { add, finish };
};
