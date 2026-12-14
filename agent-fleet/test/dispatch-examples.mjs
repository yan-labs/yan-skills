// Run self-contained examples from both public dispatch guides in an isolated repository.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const docsRoot = join(root, '..');
const excludedDirs = new Set(['node_modules', 'test', 'tests', 'fixtures', 'evals']);
const executor = String.raw`(?:\b(?:codex|gpt|gemini|agy|apily(?:[- ]neon)?|neon|claude|sonnet|opus|haiku|fable|grok|jev|astra|terra|sol)\b)`;
const task = String.raw`(?:编码|编程|代码|修复|文案|翻译|调研|复核|复盘|拆解|写\s*brief|巡检|画布|设计|方向判断|\b(?:coding|review|copywriting|research)\b)`;
// Look for assignment language in prose and tables. Fenced command examples are checked separately.
const policy = new RegExp([
  `${task}[^。；：:|\\n]{0,24}(?:主力|默认|优先|交给?|只?(?:能|要)?派给?|固定用|一律用|只能用)\\s*[^。；|\\n]{0,16}${executor}`,
  `${task}\\s*用\\s*${executor}`,
  `${executor}[^。；|\\n]{0,24}(?:主力|只派|仅派|负责|专做|省着用)[^。；|\\n]{0,18}${task}`,
  `${executor}\\s*(?:只|仅)(?:做|负责)?\\s*${task}`,
  `(?:不派|不用|只用|仅用|优先(?:用|派)?|默认(?:用|派)?)\\s*${executor}[^。；|\\n]{0,22}(?:做|写|来做|来写)?\\s*${task}`,
  `(?:由|交给?|派给?|改派|换成)\\s*${executor}[^。；|\\n]{0,18}(?:处理|执行|${task})`,
  `^\\s*\\|\\s*${task}[^|\\n]{0,40}\\|\\s*${executor}\\s*\\|`,
  `(?:assign|route|delegate)\\b[^.!?\\n]{0,32}${task}[^.!?\\n]{0,20}\\bto\\s+${executor}`,
  `${executor}\\s+(?:is\\s+)?(?:only|reserved)\\s+(?:used\\s+)?for\\s+${task}`,
].join('|'), 'i');

function* markdownFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name.endsWith('-workspace') || excludedDirs.has(entry.name)) continue;
    const file = join(dir, entry.name);
    if (entry.isDirectory()) yield* markdownFiles(file);
    if (entry.isFile() && entry.name.endsWith('.md')) yield file;
  }
}

for (const file of markdownFiles(docsRoot)) {
  let fence;
  for (const [index, line] of readFileSync(file, 'utf8').split(/\r?\n/).entries()) {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker && !fence) fence = marker;
    else if (fence && marker?.startsWith(fence) && line.trim() === marker) fence = undefined;
    else if (!fence && policy.test(line.replace(/[`*_]/g, ''))) {
      console.warn(`WARN ${relative(docsRoot, file)}:${index + 1} 写死了派单分工，请指向 ~/.agent-fleet/README.md「派单分工」。`);
    }
  }
}

const temp = mkdtempSync(join(tmpdir(), 'fleet-examples-'));
const home = join(temp, 'home'), repo = join(temp, 'repo');
const results = [];
try {
  mkdirSync(home); mkdirSync(repo);
  const git = spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' });
  if (git.status) throw new Error(git.stderr);
  const env = { ...process.env, HOME: home, AGENT_FLEET_ORDER_FILE: join(home, 'order.md'),
    AGENT_FLEET_RUNS_DIR: join(home, 'runs'), FLEET_DEFAULT_ON: 'local', PATH: join(root, 'bin') + ':' + process.env.PATH };
  for (const file of ['skill/SKILL.md', 'skill/references/fleet-go.md']) {
    const doc = readFileSync(join(root, file), 'utf8');
    for (const [, block] of doc.matchAll(/^\x60{3}[^\n]*\n([\s\S]*?)^\x60{3}/gm)) {
      const lines = block.replace(/\\\r?\n/g, ' ').split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line.startsWith('fleet-go new ')) continue;
        const name = line.split(/\s+/)[2];
        const end = /<<-?\s*['"]?(\w+)/.exec(line)?.[1];
        const body = [];
        if (end) {
          while (++i < lines.length && lines[i].trim() !== end) body.push(lines[i]);
        }
        const bodyFile = /\s--body\s+([^\s]+)/.exec(line)?.[1];
        if (bodyFile && bodyFile !== '-') writeFileSync(join(repo, bodyFile), `${name === 'deploy-site' ? '动作: 部署\n' : '动作: 只读\n'}## 入口\n仓库: ${repo}\n可写路径: ${repo}/src\n`);
        const command = line.replace('--auth deploy-prod,readonly-web', '--auth local-commit,deploy-prod,readonly-web').replace(/\s*<<.*$/, '')
          .replaceAll('/path/to/project', '"$FLEET_EXAMPLE_REPO"')
          .replaceAll('/path/to/repo', '"$FLEET_EXAMPLE_REPO"');
        const input = body.join('\n').replaceAll('/path/to/project', repo).replaceAll('/path/to/repo', repo);
        const location = / --on /.test(command) ? '' : ' --on local --local-reason "example fixture"';
        const run = spawnSync('sh', ['-c', command + location + ' --dry-run'], {
          cwd: repo, env: { ...env, FLEET_EXAMPLE_REPO: repo }, input, encoding: 'utf8', timeout: 15000,
        });
        results.push({ name, status: run.status === 0 ? 'pass' : 'fail', ...(run.status === 0 ? {} : { reason: run.stderr }) });
      }
    }
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
console.log(JSON.stringify(results));
if (!results.some(row => row.status === 'pass') || results.some(row => row.status === 'fail')) process.exitCode = 1;
