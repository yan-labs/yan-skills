import { mkdtemp, readFile, writeFile, rm, readdir, stat, rename, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const run = promisify(execFile);
const IMAGE_BYTES = 750_000; // base64 <= 1,000,000 bytes
const MAX_EDGE = 1568;

// Read returns its own structured image object; PostToolUse must replace that
// object, not the Anthropic content block or a string.
async function compressFile(response) {
  const file = response?.file;
  if (response?.type !== 'image' || typeof file?.base64 !== 'string') return {};
  const dims = file.dimensions || {};
  if (Buffer.byteLength(file.base64) <= 1_000_000 && Math.max(dims.displayWidth || 0, dims.displayHeight || 0) <= MAX_EDGE) return {};
  const dir = await mkdtemp(join(tmpdir(), 'fleet-image-'));
  try {
    const src = join(dir, 'source');
    const dst = join(dir, 'image.jpg');
    await writeFile(src, Buffer.from(file.base64, 'base64'), { mode: 0o600 });
    for (const edge of [MAX_EDGE, 1200, 900, 640, 400]) {
      await run('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '75', '-Z', String(edge), src, '--out', dst], { timeout: 30_000, maxBuffer: 16_384 });
      const result = await readFile(dst);
      if (result.length <= IMAGE_BYTES) {
        const { stdout } = await run('sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', dst], { timeout: 10_000 });
        const width = Number(stdout.match(/pixelWidth:\s*(\d+)/)?.[1]);
        const height = Number(stdout.match(/pixelHeight:\s*(\d+)/)?.[1]);
        if (!width || !height) return {};
        return { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: {
          ...response, file: { ...file, base64: result.toString('base64'), type: 'image/jpeg', dimensions: { ...dims, displayWidth: width, displayHeight: height } },
        } } };
      }
    }
    return {};
  } catch {
    // Preserve the original if the image processor is unavailable or fails.
    return {};
  } finally { await rm(dir, { recursive: true, force: true }); }
}

export function isImageOverflow(text) {
  return /Request too large \(max 32MB\).*Accumulated images and attachments/is.test(String(text));
}

// MCP tools return image blocks as {type, data, mimeType}; some tools use
// Anthropic content blocks instead. Preserve all accompanying text and metadata.
export async function compressReadImage(input) {
  const response = input?.tool_response;
  if (response?.type === 'image' && response.file) return compressFile(response);
  async function convert(value) {
    if (Array.isArray(value)) return Promise.all(value.map(convert));
    if (!value || typeof value !== 'object') return value;
    const mcp = value.type === 'image' && typeof value.data === 'string';
    const anthropic = value.type === 'image' && value.source?.type === 'base64' && typeof value.source.data === 'string';
    if (mcp || anthropic) {
      const file = { base64: mcp ? value.data : value.source.data, type: mcp ? value.mimeType : value.source.media_type };
      const result = await compressFile({type:'image', file});
      const updated = result.hookSpecificOutput?.updatedToolOutput?.file;
      if (!updated) return value;
      return mcp ? {...value, data:updated.base64, mimeType:updated.type} : {...value, source:{...value.source, data:updated.base64, media_type:updated.type}};
    }
    if (!Array.isArray(value.content)) return value;
    return {...value, content:await convert(value.content)};
  }
  const updated = await convert(response);
  if (JSON.stringify(updated) === JSON.stringify(response)) return {};
  return {hookSpecificOutput:{hookEventName:'PostToolUse', updatedToolOutput:updated}};
}

// Only the session whose SDK process has finished may be changed. Keep the
// newest three image blocks, text and message ids, including tool-result links.
export function trimTranscript(text, keep = 3) {
  const rows = text.split('\n');
  const parsed = rows.map(line => line ? JSON.parse(line) : null);
  const images = [];
  for (const row of parsed) {
    const content = row?.message?.content;
    if (!Array.isArray(content)) continue;
    const collect = blocks => {
      for (let i = 0; i < blocks.length; i++) {
        const block = blocks[i];
        if (block?.type === 'image') images.push({ row, blocks, i });
        else if (block?.type === 'tool_result' && Array.isArray(block.content)) collect(block.content);
      }
    };
    collect(content);
  }
  const remove = images.slice(0, Math.max(images.length ? 1 : 0, images.length - keep));
  for (const {row, blocks, i} of remove) {
    blocks[i] = { type: 'text', text: '[Earlier image removed to recover session; reread the source file if needed.]' };
    if (row.toolUseResult?.type === 'image') row.toolUseResult = { type: 'text', file: { content: '[Earlier image removed to recover session.]', numLines: 1, startLine: 1, totalLines: 1 } };
  }
  return { text: parsed.map(row => row === null ? '' : JSON.stringify(row)).join('\n'), removed: remove.length };
}

export async function recoverImageSession(configDir, sessionId) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId || '')) return 0;
  const root = join(configDir, 'projects');
  const projects = await readdir(root, { withFileTypes: true });
  const matches = [];
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    const path = join(root, project.name, `${sessionId}.jsonl`);
    try { if ((await lstat(path)).isFile()) matches.push(path); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  if (matches.length !== 1) return 0;
  const path = matches[0];
  const before = await stat(path);
  const original = await readFile(path, 'utf8');
  const result = trimTranscript(original);
  if (!result.removed) return 0;
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, result.text, { mode: before.mode & 0o777, flag: 'wx' });
    const current = await stat(path);
    if (current.ino !== before.ino || current.size !== before.size || current.mtimeMs !== before.mtimeMs) throw new Error('session changed during recovery');
    await rename(tmp, path);
  } finally { await rm(tmp, { force: true }); }
  return result.removed;
}
