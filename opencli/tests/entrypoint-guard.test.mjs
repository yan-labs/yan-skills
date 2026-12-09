/**
 * 入口守卫回归测试——不碰浏览器，可以随时跑。
 *   node --test opencli/tests/entrypoint-guard.test.mjs
 *
 * 背景：skill 通过符号链接安装到 ~/.claude/skills/<name>，此时 ESM 的
 * import.meta.url 是真实路径而 process.argv[1] 是符号链接路径，
 * `import.meta.url === \`file://\${process.argv[1]}\`` 永不相等，
 * main() 静默不执行、脚本退出 0——闸门从来没关过。
 * 正确写法是 pathToFileURL(realpathSync(process.argv[1])).href。
 * 这里扫描仓库全部 .mjs，断言旧模式不再出现。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKIP_DIRS = new Set(['node_modules', 'opencli-workspace', '.git']);

// 拆开写，免得本文件自己命中自己要找的模式。
const BROKEN_FILE_URL_GUARD = 'import.meta.url === `file://' + '${process.argv[1]}`';
const BROKEN_RESOLVE_GUARDS = [
  'path.resolve(process.' + 'argv[1]) === fileURLToPath(import.meta.url)',
  'resolve(process.' + 'argv[1]) === fileURLToPath(import.meta.url)',
  'import.meta.url === pathToFileURL(resolve(process.' + 'argv[1])).href',
  'import.meta.url === pathToFileURL(path.resolve(process.' + 'argv[1])).href',
];

function* mjsFiles(dir) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) yield* mjsFiles(full);
    else if (name.endsWith('.mjs')) yield full;
  }
}

test('没有 .mjs 再使用对符号链接失效的入口守卫', () => {
  const offenders = [];
  for (const file of mjsFiles(REPO_ROOT)) {
    const src = readFileSync(file, 'utf8');
    if (src.includes(BROKEN_FILE_URL_GUARD)) {
      offenders.push(relative(REPO_ROOT, file));
    }
  }
  for (const dir of ['rankup/scripts', 'backlink/scripts', 'opencli/scripts']) {
    for (const file of mjsFiles(join(REPO_ROOT, dir))) {
      const src = readFileSync(file, 'utf8');
      if (BROKEN_RESOLVE_GUARDS.some((pattern) => src.includes(pattern))) {
        offenders.push(relative(REPO_ROOT, file));
      }
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `这些文件仍在使用未做 realpath 的入口守卫（符号链接下 main 永不执行）：\n  ${offenders.join('\n  ')}`,
  );
});

test('backlink 与 opencli 已收敛的脚本经符号链接目录调用时正常执行入口', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'skills-symlink-entry-'));
  const backlinkLink = join(tmp, 'backlink-scripts');
  const opencliLink = join(tmp, 'opencli-scripts');
  symlinkSync(join(REPO_ROOT, 'backlink', 'scripts'), backlinkLink);
  symlinkSync(join(REPO_ROOT, 'opencli', 'scripts'), opencliLink);
  try {
    for (const [scriptPath, args, pattern] of [
      [join(backlinkLink, 'harvest-paginated.mjs'), ['--help'], /harvest-paginated\.mjs/],
      [join(backlinkLink, 'semrush-traffic.mjs'), ['--help'], /semrush-traffic\.mjs/],
      [join(backlinkLink, 'tools-share-evidence.mjs'), ['--help'], /tools-share-evidence\.mjs/],
      [join(opencliLink, 'appfigures.mjs'), ['--help'], /appfigures\.mjs/],
    ]) {
      const r = spawnSync(process.execPath, [scriptPath, ...args], { encoding: 'utf8', timeout: 10000 });
      assert.equal(r.status, 0, `${scriptPath} via symlink exited ${r.status}: ${r.stderr}`);
      assert.match(r.stdout, pattern, `${scriptPath} via symlink produced no expected output`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
