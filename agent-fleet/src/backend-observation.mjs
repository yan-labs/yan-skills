import { createHash } from 'node:crypto';
const digest = x => createHash('sha256').update(String(x)).digest('hex');
const text = value => typeof value === 'string' ? value : Array.isArray(value) ? value.map(x => x?.text || '').join('\n') : '';
/** Only hashes cross IPC; unknown result formats cannot prove a repeated command. */
export function createCommandObserver(send = value => process.send?.(value)) {
  const commands = new Map();
  return {
    start(id, command) { if (id && typeof command === 'string' && command) commands.set(id, digest(command)); },
    finish(id, result) {
      const command = commands.get(id), output = text(result); commands.delete(id);
      if (command && output) send({externalObservation:{command, output:digest(output)}});
    },
    sdk(message) {
      const blocks = message?.message?.content ?? message?.content;
      if (!Array.isArray(blocks)) return;
      for (const block of blocks) {
        if (block?.type === 'tool_use') this.start(block.id, block.input?.command);
        else if (block?.type === 'tool_result') this.finish(block.tool_use_id, block.content);
      }
    },
  };
}
