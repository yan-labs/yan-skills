import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  defaultSessionName,
  isTruthyEval,
  listOpencliSessions,
  normalizeSessions,
  pagination,
  unwrapOpencliJson,
} from '../scripts/gsc-export.mjs'
import {
  isDailyPageReady,
  parseDailyContent,
  parseDailyDate,
} from '../scripts/gsc-daily-readback.mjs'

test('unwrapOpencliJson 解包 OpenCLI 2.0 JSON 信封（对象、数组、布尔、null）', () => {
  assert.deepEqual(
    unwrapOpencliJson('{"ok":true,"data":{"url":"https://search.google.com/search-console/","content":"ok"}}'),
    { url: 'https://search.google.com/search-console/', content: 'ok' },
  )
  assert.deepEqual(
    unwrapOpencliJson('{"ok":true,"data":[{"session":"s1","dedicated":true}]}'),
    [{ session: 's1', dedicated: true }],
  )
  assert.equal(unwrapOpencliJson('{"ok":true,"data":true}'), true)
  assert.equal(unwrapOpencliJson('{"ok":true,"data":false}'), false)
  assert.equal(unwrapOpencliJson('{"ok":true,"data":null}'), null)
})

test('unwrapOpencliJson 在 ok=false 时抛错并带出错误原因', () => {
  assert.throws(
    () => unwrapOpencliJson('{"ok":false,"error":{"code":"commander.unknownOption","message":"unknown option -f"}}'),
    /unknown option -f/,
  )
})

test('unwrapOpencliJson 兼容旧版裸 JSON 及前后噪声文本', () => {
  assert.deepEqual(unwrapOpencliJson('{"url":"https://search.google.com/search-console/","content":"legacy"}'), {
    url: 'https://search.google.com/search-console/',
    content: 'legacy',
  })
  assert.deepEqual(
    unwrapOpencliJson('Warning: noisy stderr\n{"ok":true,"data":{"rows":[1,2]}}\ntrailing'),
    { rows: [1, 2] },
  )
})

test('listOpencliSessions 默认调用无 -f json 的 opencli browser sessions 并解包 2.0 信封', () => {
  const calls = []
  const fakeExec = (cmd, args) => {
    calls.push([cmd, args])
    return {
      status: 0,
      stdout: JSON.stringify({
        ok: true,
        data: [{ session: 'other-task', surface: 'browser', dedicated: true }],
      }),
      stderr: '',
    }
  }
  const sessions = listOpencliSessions(fakeExec)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], ['opencli', ['browser', 'sessions']])
  assert.equal(sessions.length, 1)
  assert.equal(sessions[0].session, 'other-task')
})

test('listOpencliSessions 在 2.0 失败时 fail-closed 报错，不绕过会话保护', () => {
  assert.throws(
    () => listOpencliSessions(() => ({ status: 1, stdout: '', stderr: 'daemon down' })),
    /无法查询现有 opencli 会话/,
  )
  assert.throws(
    () => listOpencliSessions(() => ({ status: 0, stdout: '{"ok":false,"error":{"message":"disconnected"}}', stderr: '' })),
    /无法解析现有 opencli 会话列表|disconnected/,
  )
})

test('listOpencliSessions 在旧版 1.x 返回文本表时回退 -f json', () => {
  const calls = []
  const fakeExec = (cmd, args) => {
    calls.push(args)
    if (args.includes('-f')) {
      return { status: 0, stdout: JSON.stringify([{ session: 'legacy-s1' }]), stderr: '' }
    }
    return { status: 0, stdout: 'SESSION\tWINDOW\nlegacy-s1\tdedicated\n', stderr: '' }
  }
  const sessions = listOpencliSessions(fakeExec)
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[1], ['browser', 'sessions', '-f', 'json'])
  assert.equal(sessions[0].session, 'legacy-s1')
})

test('normalizeSessions、isTruthyEval、defaultSessionName 与 pagination 基础契约', () => {
  assert.equal(normalizeSessions({ sessions: [{ name: 'a' }] })[0].session, 'a')
  assert.equal(normalizeSessions('bad'), null)
  assert.equal(isTruthyEval(true), true)
  assert.equal(isTruthyEval('true'), true)
  assert.equal(isTruthyEval(false), false)
  assert.equal(isTruthyEval('false'), false)
  assert.match(defaultSessionName('sc-domain:example.com', 12345), /^gsc-export-sc-domain-example-com-p12345$/)
  assert.deepEqual(pagination('第 1-25 行，共 120 行'), { first: 1, last: 25, total: 120 })
  assert.deepEqual(pagination('1-10 of 10'), { first: 1, last: 10, total: 10 })
})

test('parseDailyContent 解析中文 GSC 按日报告与汇总卡', () => {
  const content = [
    '上次更新日期：2.5小时前',
    '总点击次数', '2', '[](#)',
    '总曝光次数', '15', '[](#)',
    '平均点击率', '13.3%', '[](#)',
    '平均排名', '12.4', '[](#)',
    '天', '点击次数', '展示', '点击率', '排名',
    '2026年11月30日', '2', '10', '20%', '9.5',
    '2026年11月29日', '0', '5', '0%', '18.2',
    '每页行数：', '5', '10',
  ].join('\n\n')
  assert.equal(isDailyPageReady(content), true)
  const parsed = parseDailyContent(content)
  assert.equal(parsed.error, undefined)
  assert.deepEqual(parsed.totals, { clicks: '2', impressions: '15', ctr: '13.3%', position: '12.4' })
  assert.deepEqual(parsed.rows, [
    { date: '2026-11-30', clicks: '2', impressions: '10', ctr: '20%', position: '9.5' },
    { date: '2026-11-29', clicks: '0', impressions: '5', ctr: '0%', position: '18.2' },
  ])
})

test('parseDailyContent 解析 compare 模式下汇总卡与表格忽略提示', () => {
  const content = [
    '上次更新日期：2.5小时前',
    '总点击次数', '3', '过去 28 天', '1', '先前 28 天',
    '总曝光次数', '20', '过去 28 天', '5', '先前 28 天',
    '平均点击率', '15%', '过去 28 天', '20%', '先前 28 天',
    '平均排名', '8.1', '过去 28 天', '11.0', '先前 28 天',
    '表格已被忽略，因为它不含任何其他信息。',
  ].join('\n\n')
  assert.equal(isDailyPageReady(content), true)
  const parsed = parseDailyContent(content, { compare: true })
  assert.equal(parsed.error, undefined)
  assert.deepEqual(parsed.totals.clicks, { current: '3', previous: '1' })
  assert.deepEqual(parsed.totals.impressions, { current: '20', previous: '5' })
  assert.equal(parsed.rows.length, 0)
  assert.match(parsed.note, /表格已被忽略/)
})

test('parseDailyContent 兼容无“每页行数”页脚与无数据空态', () => {
  const noFooter = [
    'Last update: 2 hours ago',
    'Total clicks', '1',
    'Total impressions', '4',
    'Average CTR', '25%',
    'Average position', '6.0',
    'Clicks', 'Impressions', 'CTR', 'Position',
    '2026-11-30', '1', '4', '25%', '6.0',
    'Google Search Console',
  ].join('\n\n')
  const parsed = parseDailyContent(noFooter)
  assert.equal(parsed.error, undefined)
  assert.equal(parsed.rows.length, 1)
  assert.equal(parsed.rows[0].date, '2026-11-30')

  const empty = '上次更新日期：2小时前\n\n无数据'
  const emptyParsed = parseDailyContent(empty)
  assert.equal(emptyParsed.error, undefined)
  assert.equal(emptyParsed.rows.length, 0)
  assert.match(emptyParsed.note, /无按日数据/)
  assert.equal(parseDailyDate('11/30/2026'), '2026-11-30')
})

test('gsc-export、gsc-daily-readback 与 no-wip-check 经符号链接目录调用时正常执行入口', () => {
  const scriptsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts')
  const tmp = mkdtempSync(join(tmpdir(), 'rankup-symlink-entry-'))
  const linkDir = join(tmp, 'scripts-link')
  symlinkSync(scriptsDir, linkDir)
  try {
    for (const [file, args, pattern] of [
      ['gsc-export.mjs', ['--help'], /用法：node gsc-export\.mjs/],
      ['gsc-daily-readback.mjs', ['--help'], /用法：node gsc-daily-readback\.mjs/],
      ['no-wip-check.mjs', ['--self-test'], /PASS/],
    ]) {
      const r = spawnSync(process.execPath, [join(linkDir, file), ...args], { encoding: 'utf8', timeout: 10000 })
      assert.equal(r.status, 0, `${file} via symlink exited ${r.status}: ${r.stderr}`)
      assert.match(r.stdout, pattern, `${file} via symlink produced no expected output`)
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

