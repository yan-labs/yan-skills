import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
export function artifactFingerprint(paths) { return paths.filter(Boolean).map(p => { try { const st=statSync(p); return `${p}:${st.size}:${st.mtimeMs}`; } catch { return `${p}:missing`; } }).join('|'); }
const hash = text => createHash('sha256').update(String(text)).digest('hex');
const HOUR = 3600000, HALF_HOUR = 1800000;
/** Backend-independent state machine; caller provides observed output and artifact fingerprints. */
export function createExternalSupervision(start, previous = {}) {
  let progressAt = previous.progressAt || start, lastOutput = previous.lastOutput || null;
  let artifact = previous.artifact || null, warnedAt = previous.warnedAt || 0;
  let lastPair = null, repeats = 0, repeat = false;
  function progress(at) { progressAt = at; warnedAt = 0; repeat = false; repeats = 0; }
  return {
    output(text, at) {
      if (!text) return;
      const digest = hash(text);
      if (digest !== lastOutput) { lastOutput = digest; progress(at); }
    },
    artifact(signature, at) {
      if (artifact !== null && signature !== artifact) progress(at);
      artifact = signature;
    },
    command(command, output, at) {
      const outputHash = hash(output ?? ''), pair = hash(JSON.stringify([command, outputHash]));
      if (output && outputHash !== lastOutput) { lastOutput = outputHash; progress(at); }
      repeats = pair === lastPair ? repeats + 1 : 1; lastPair = pair;
      if (repeats >= 3) repeat = true;
    },
    check(at, waiting = false) {
      const reason = !waiting && (repeat ? 'repeat' : at - progressAt >= HOUR ? 'stalled' : null);
      return { progressAt, lastOutput, artifact, warnedAt, hits: reason ? [reason] : [],
        correction: reason && !warnedAt ? reason : null,
        escalation: reason && warnedAt && at - warnedAt >= HALF_HOUR ? reason : null };
    },
    warned(at) { warnedAt = at; },
    pause(at) { progress(at); lastPair = null; },
  };
}
