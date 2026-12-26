import { closeSync, existsSync, fstatSync, openSync, readSync } from 'fs';

/** Tail sizes read in turn until a model is found; the last one is the most a hook reads. */
const TAIL_BYTES = [256 * 1024, 1024 * 1024, 4 * 1024 * 1024];
const MODEL_SWITCH_ECHO = /^\s*<local-command-stdout>\s*Set model to\s+(?:`([^`]+)`|([^\s<]+))/;

/** The whole lines in the last `bytes` bytes of a file, newest first. */
function tailLines(fd: number, size: number, bytes: number): string[] {
  const start = Math.max(0, size - bytes);
  const buffer = Buffer.alloc(size - start);
  let filled = 0;
  while (filled < buffer.length) {
    const read = readSync(fd, buffer, filled, buffer.length - filled, start + filled);
    if (read === 0) break;
    filled += read;
  }
  const lines = buffer.subarray(0, filled).toString('utf-8').split('\n');
  // The first line is torn unless the read reached the start of the file.
  if (start > 0) lines.shift();
  return lines.reverse();
}

/**
 * Model ids named in the tail of a Claude Code transcript, newest first. Three
 * kinds of entry name one, and they can disagree: `api-request` holds the id
 * the client asked for, an assistant message the id the endpoint answered with
 * (a gateway may drop a prefix there), and a `/model` echo the id of the next
 * request. All are returned, so a caller matching ids sees every spelling.
 * Throws when the file exists but cannot be read.
 */
export function collectTranscriptModels(transcriptPath: string): string[] {
  if (!existsSync(transcriptPath)) return [];
  const fd = openSync(transcriptPath, 'r');
  try {
    const size = fstatSync(fd).size;
    let models = new Set<string>();
    for (const [step, bytes] of TAIL_BYTES.entries()) {
      models = new Set();
      let sawRequestedModel = false;
      const add = (value: unknown): boolean => {
        if (typeof value !== 'string' || !value.trim() || value === '<synthetic>') return false;
        models.add(value.trim());
        return true;
      };
      for (const line of tailLines(fd, size, bytes)) {
        // Most lines name no model; skip parsing them.
        if (!line.includes('"model"') && !line.includes('Set model to')) continue;
        let entry: any;
        try {
          entry = JSON.parse(line);
        } catch {
          // [ANTI-PATTERN IGNORED]: a line still being written is expected in a live transcript.
          continue;
        }
        if (entry?.type === 'api-request') {
          if (add(entry.params?.model)) sawRequestedModel = true;
        } else if (entry?.type === 'assistant') {
          add(entry.message?.model);
        } else if (entry?.type === 'user' || entry?.type === 'system') {
          const text = entry.type === 'user' ? entry.message?.content : entry.content;
          const echo = typeof text === 'string' ? MODEL_SWITCH_ECHO.exec(text) : null;
          if (echo) add(echo[1] ?? echo[2]);
        }
      }
      // An older Claude Code writes no api-request entries: after a second look
      // the id the endpoint reported has to do.
      if (sawRequestedModel || bytes >= size || (step > 0 && models.size > 0)) break;
    }
    return [...models];
  } finally {
    closeSync(fd);
  }
}
