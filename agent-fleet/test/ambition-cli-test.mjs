// 默认许愿块的去重、关闭与透传：同一份用例分别验证 JS 与 Python 的完整块判定，
// 再经真实 CLI（fleet-go new --dry-run、fleet code 的最终提示词、new → code 透传）验证，不只测 helper。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hasAmbitionModule } from '../src/shortcuts.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const moduleText = readFileSync(join(root, 'skill/templates/blocks/ambition.md'), 'utf8').trim();
const [heading, ...bodyLines] = moduleText.split('\n');
const fill = {
  MODULE: moduleText,
  CRLF_MODULE: moduleText.replaceAll('\n', '\r\n'),
  TRAILING_MODULE: [heading, ...bodyLines].map((line, i) => line + (i % 2 ? '  ' : '\t')).join('\n'),
  HEADING: heading,
  BODY: bodyLines.join('\n'),
  BODY_REVERSED: [...bodyLines].reverse().join('\n'),
  BODY_AFTER_FIRST: bodyLines.slice(1).join('\n'),
};
const render = text => text.replace(/\{\{(\w+)(?::(\d+))?\}\}/g, (_, key, n) => (key === 'LINE' ? bodyLines[Number(n) - 1] : fill[key]));
const cases = JSON.parse(readFileSync(join(root, 'test/fixtures/ambition-module-cases.json'), 'utf8'))
  .map(({ name, text, expected }) => ({ name, text: render(text), expected }));
const count = text => text.split(moduleText).length - 1;
const byName = name => cases.find(c => c.name === name);

// 1. 两种语言的判定与用例一致，彼此一致。
assert.deepEqual(cases.map(c => hasAmbitionModule(c.text, moduleText)), cases.map(c => c.expected), 'JS 判定与用例不一致');
const python = spawnSync('python3', ['-I', '-c', `
import importlib.util, json, sys
sys.path.insert(0, ${JSON.stringify(join(root, 'src'))})
spec = importlib.util.spec_from_file_location('fleet_go', ${JSON.stringify(join(root, 'src/fleet-go.py'))})
module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
data = json.load(sys.stdin)
print(json.dumps([module.has_ambition_module(text, data['template']) for text in data['texts']]))
`], { input: JSON.stringify({ template: moduleText, texts: cases.map(c => c.text) }), encoding: 'utf8' });
assert.equal(python.status, 0, python.stderr);
assert.deepEqual(JSON.parse(python.stdout), cases.map(c => c.expected), 'Python 判定与用例不一致');

// 2. 真实 CLI：fleet code 用模拟 codex 捕获最终提示词；fleet-go new --dry-run 读 stdout。
const scratch = mkdtempSync(join(tmpdir(), 'ambition-cli-'));
try {
  const home = join(scratch, 'home'), runs = join(scratch, 'runs');
  mkdirSync(join(home, '.agents'), { recursive: true }); mkdirSync(runs);
  writeFileSync(join(home, '.agents/dispatch-order.md'), '| 执行者 | 状态 | 有效至 | 原因与用户原话 |\n|---|---|---|---|\n| 全局 | 正常 | 用户另说 | |\n');
  const mock = join(scratch, 'codex'), capture = join(scratch, 'capture');
  writeFileSync(mock, '#!/bin/sh\nout=\nwhile [ "$#" -gt 0 ]; do\n if [ "$1" = "-o" ]; then shift; out=$1; fi\n shift\ndone\ncat > "$FLEET_TEST_CAPTURE"\nprintf \'done\\n\' > "$out"\n');
  chmodSync(mock, 0o755);
  const env = { ...process.env, HOME: home, AGENT_FLEET_RUNS_DIR: runs, FLEET_CODEX_BIN: mock, FLEET_TEST_CAPTURE: capture,
    FLEET_CODEX_BACKEND: 'exec', FLEET_NO_ARCHIVE_SWEEP: '1', FLEET_STRICT: '1', FLEET_DEFAULT_ON: 'local' };
  for (const key of Object.keys(env)) if (/^(FLEET_RUN_ID|FLEET_PARENT|AGENT_FLEET_RUN_ID)$/.test(key)) delete env[key];
  const call = (command, args, input = '') => {
    const r = spawnSync(command, args, { env, input, encoding: 'utf8', timeout: 60000 });
    assert.equal(r.status, 0, `${r.error || ''}\n${r.stderr}\n${r.stdout}`);
    return r.stdout;
  };
  let seq = 0;
  const fleetCode = (text, disabled = false) => {
    const file = join(scratch, `input-${seq++}.md`); writeFileSync(file, text);
    call(process.execPath, [join(root, 'bin/agent-fleet.mjs'), 'code', file, '--sol', '--attach', '--no-continue', '--cwd', scratch, ...(disabled ? ['--no-ambition'] : [])]);
    return readFileSync(capture, 'utf8');
  };
  const fleetNew = (text, disabled = false) => call(join(root, 'bin/fleet-go'),
    ['new', `ambition-cli-${seq++}`, '--to', 'gpt', '--goal', '性能优化', '--body', '-', '--dry-run', '--no-lint', '--workspace', 'local', '--on', 'local', '--local-reason', 'test', ...(disabled ? ['--no-ambition'] : [])], text);
  const injected = expected => (expected ? 0 : 1);

  for (const { name, text, expected } of cases) {
    // fleet code：完整块不重复；其余默认追加；用户正文原样保留。
    const finalPrompt = fleetCode(text);
    assert.equal(count(finalPrompt) - count(text), injected(expected), `fleet code：${name}`);
    assert.ok(finalPrompt.includes(text), `fleet code 改写了正文：${name}`);
    // fleet-go new：精简样板不重复注入整段许愿块，原样保留用户正文并指向 operations.md。
    const brief = fleetNew(text);
    assert.equal(count(brief), count(text), `fleet-go new 不重复拼入许愿块：${name}`);
    assert.ok(brief.includes(text.trim()), `fleet-go new 改写了正文：${name}`);
    assert.ok(brief.includes('references/operations.md'), `fleet-go new 含执行规则指针：${name}`);
  }

  // --no-ambition 保留为无操作兼容参数：direct fleet code 仍拼入且不重复；fleet-go new 原样保留正文。
  for (const name of ['无关正文', '末尾追加完整块', '只有标题', '行内引用标题', '反引号围栏内的完整块']) {
    const { text, expected } = byName(name);
    const codeOut = fleetCode(text, true);
    assert.equal(codeOut.includes(text), true, `兼容参数下 fleet code 改动正文：${name}`);
    assert.equal(count(codeOut) - count(text), injected(expected), `兼容参数下 fleet code 应仍拼入且不重复：${name}`);
    const brief = fleetNew(text, true);
    assert.equal(count(brief), count(text), `兼容参数下 fleet-go new 不重复拼入：${name}`);
    assert.ok(brief.includes(text.trim()), `兼容参数下 fleet-go new 改写正文：${name}`);
  }

  // new → code 透传：fleet-go new 生成的精简 brief 已指向 operations.md，fleet code 不再二次拼接许愿块。
  for (const name of ['无关正文', '末尾追加完整块', '只有标题', '行内引用标题']) {
    const { text } = byName(name);
    const brief = fleetNew(text);
    const finalPrompt = fleetCode(brief);
    assert.equal(count(finalPrompt), count(text), `new → code 不应重复拼入许愿块：${name}`);
    const compat = fleetNew(text, true);
    assert.equal(count(fleetCode(compat, true)), count(text), `new → code 兼容参数不应重复拼入：${name}`);
  }
  console.log(`PASS - 许愿块完整块判定（JS 与 Python 共 ${cases.length} 例一致）与 fleet code 去重、fleet-go new 精简透传`);
} finally { rmSync(scratch, { recursive: true, force: true }); }
