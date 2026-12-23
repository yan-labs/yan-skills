#!/usr/bin/env node
/**
 * wordstat.mjs —— Yandex Wordstat 批量查词：近 30 天次数、相关词、月度走势、地区分布，可断点续跑。
 *
 * 用法：
 *   node wordstat.mjs --query "купить слона" --out ws.jsonl
 *   node wordstat.mjs --queries-file words.txt --mode top,dynamics,regions --region 225 --out ws.jsonl
 *
 * 词表每行一个词，# 开头忽略。行首加 = 是精确形式：`=купить слона` 按 "!купить !слона" 查。
 *   --mode     top（默认：近 30 天总次数 + 相关词）、dynamics（近两年每月次数）、regions（各地区次数与兴趣指数）
 *   --region   Yandex 地区编号，默认 225（俄罗斯）；213 莫斯科，2 圣彼得堡
 *   --out      JSONL，一行一个「词 + 模式 + 地区」；重跑同一条命令跳过已有结果的，只补没取到的
 *   --json     把结果同时打印成 JSON
 *
 * 每行的 status：
 *   ok       有数字
 *   no-data  页面明写没有展示数据，`total` 是 0
 *   failed   没加载出来或页面还停在上一个词，重跑会再试；不代表没人搜
 *
 * 退出码：0 全部有结论；1 有 failed；2 参数错；3 遇到验证码或要求登录，已停（换时间再跑，本命令不处理验证码）。
 *
 * 口径：不加 = 是「包含这些词的所有搜索」合计，远大于这个词本身；比较单个词的需求用 = 精确形式。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs, requireBrowserBridge, sessionName, sleep } from './_lib.mjs';
import { unwrapOpencliEval } from '../lib-opencli-envelope.mjs';

const MODES = { top: 'top-queries', dynamics: 'dynamics', regions: 'regions' };

/** `=a b` → `"!a !b"`；其它原样。 */
export const toWordstatQuery = (line) => (line.startsWith('=')
  ? `"${line.slice(1).trim().split(/\s+/).map((w) => `!${w.replace(/^!/, '')}`).join(' ')}"` : line);

export function buildWordstatUrl(query, mode, region) {
  const q = encodeURIComponent(query);
  return `https://wordstat.yandex.ru/?regions=${encodeURIComponent(region)}&pageType=${MODES[mode]}&query=${q}&words=${q}${mode === 'dynamics' ? '&period=monthly' : ''}`;
}

/** 整数：英文界面用逗号、俄文界面用空格做千分位。 */
export const wordstatInt = (v) => { const s = String(v ?? '').replace(/[\s,\u00a0\u202f]/g, ''); return /^\d+$/.test(s) ? Number(s) : null; };
/** 小数：两种界面都用逗号做小数点。 */
export const wordstatDecimal = (v) => { const s = String(v ?? '').replace(/[\s\u00a0\u202f%]/g, '').replace(',', '.'); return /^\d+(?:\.\d+)?$/.test(s) ? Number(s) : null; };

/**
 * 一次读数 → { status: ok | no-data | loading | blocked, ... }。
 * 总次数必须和标题里引号内的词对上：切词后标题会短暂停在上一个词，直接取就张冠李戴。
 */
export function parseWordstat(cap, { query, mode }) {
  const text = String(cap?.text || '');
  let address;
  try { address = new URL(cap.url); } catch { return { status: 'loading' }; }
  // 查询词本身可能就是「solve captcha」：先把词从文字里去掉，并且有数据行就不是验证码页。
  const words = query.replace(/["!+]/g, '').split(/\s+/).filter(Boolean);
  const chrome = words.reduce((s, w) => s.replaceAll(w.toLowerCase(), ''), `${cap.title || ''} ${text.slice(0, 1500)}`.toLowerCase());
  if (/captcha/i.test(address.pathname) || (!cap.rows?.length && /captcha|not a robot|не робот/.test(chrome))) return { status: 'blocked', reason: 'captcha' };
  if (/^passport\.yandex\./i.test(address.hostname)) return { status: 'blocked', reason: 'login' };
  const norm = (s) => String(s).replace(/\s+/g, ' ').trim().toLowerCase();
  if (norm(address.searchParams.get('query')) !== norm(query)) return { status: 'loading' };
  const head = text.match(/«([^»]*)»[^:\n]*?(\d{2}\.\d{2}\.\d{4}\s*[–—-]\s*\d{2}\.\d{2}\.\d{4})[^:\n]*:\s*([\d,\s\u00a0\u202f]*\d)/);
  if (head && norm(head[1]) !== norm(query)) return { status: 'loading' };
  const base = { total: head ? wordstatInt(head[3]) : null, period: head ? head[2].replace(/\s*[–—-]\s*/, ' – ') : null, regionLabel: cap.region || null };
  const emptyText = /No impression data|No data for the selected period|Нет данных|ничего не найдено/i.test(text);
  if (emptyText) return { status: 'no-data', ...base, total: 0, rows: [] };
  const cells = (cap.rows || []).filter((r) => r.length >= 2);
  let rows = [];
  if (mode === 'top') {
    rows = cells.map((r) => (wordstatInt(r[0]) !== null ? { phrase: r[1], count: wordstatInt(r[0]) } : { phrase: r[0], count: wordstatInt(r[1]) })).filter((r) => r.phrase && r.count !== null);
    return base.total === null || !rows.length ? { status: 'loading' } : { status: 'ok', ...base, rows };
  }
  if (mode === 'dynamics') rows = cells.map((r) => ({ period: r[0], count: wordstatInt(r[1]), ratioToAverage: wordstatDecimal(r[2]) }));
  else rows = cells.map((r) => ({ region: r[0], count: wordstatInt(r[1]), sharePercent: wordstatDecimal(r[2]), interestIndex: wordstatDecimal(r[3]) }));
  rows = rows.filter((r) => r.count !== null);
  return rows.length ? { status: 'ok', ...base, rows } : { status: 'loading' };
}

export const resultKey = (r) => `${r.mode}|${r.region}|${r.input}`;
/** 断点：同一个键以最后一行为准，只有 ok / no-data 算有结论。 */
export function finishedKeys(jsonl) {
  const latest = new Map();
  for (const line of String(jsonl).split('\n')) {
    try { const r = JSON.parse(line); latest.set(resultKey(r), r); } catch { /* 中断留下的半行 */ }
  }
  return new Map([...latest].filter(([, r]) => r.status === 'ok' || r.status === 'no-data'));
}

const READ_JS = `(() => JSON.stringify({ url: location.href, title: document.title, region: document.querySelector('#suggest-1')?.getAttribute('placeholder') || '',
  text: (document.body?.innerText || '').slice(0, 12000),
  rows: [...document.querySelectorAll('table tr')].map((r) => [...r.querySelectorAll('th,td')].map((c) => (c.innerText || '').trim())).slice(0, 400) }))()`;

async function main() {
  const args = parseArgs();
  if (args.help) { console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').match(/\/\*\*([\s\S]*?)\*\//)[1].replace(/^ \* ?/gm, '').trim()); return; }
  const usage = (message) => { console.error(message); process.exit(2); };
  if (typeof args.out !== 'string') usage('缺 --out（JSONL 文件）。用法见 --help');
  const inputs = [...new Set([
    ...(typeof args['queries-file'] === 'string' ? fs.readFileSync(args['queries-file'], 'utf8').split(/\r?\n/) : []),
    ...[args.query].flat().filter((q) => typeof q === 'string'),
  ].map((l) => l.trim().replace(/\s+/g, ' ')).filter((l) => l && !l.startsWith('#')))];
  if (!inputs.length) usage('没有词。传 --query 或 --queries-file');
  const modes = String(args.mode || 'top').split(',').map((m) => m.trim());
  if (modes.some((m) => !MODES[m])) usage(`--mode 只能是 ${Object.keys(MODES).join('、')}`);
  const region = String(args.region || '225');
  if (!/^\d+(?:,\d+)*$/.test(region)) usage('--region 要填数字编号');
  const out = path.resolve(args.out);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const jobs = inputs.flatMap((input) => modes.map((mode) => ({ input, mode, region })));
  const readDone = () => finishedKeys(fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : '');
  const todo = jobs.filter((job) => !readDone().has(resultKey(job)));
  let blocked = null;

  if (todo.length) {
    requireBrowserBridge();
    const session = sessionName('wordstat');
    const windowMode = String(args.window || 'dedicated');
    const cli = (...rest) => {
      const r = spawnSync('opencli', ['browser', '--session', session, '--window', windowMode, ...rest], { encoding: 'utf8', timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
      if (r.status !== 0) throw new Error(`opencli ${rest[0]} 失败：${String(r.error?.message || r.stderr || r.stdout).slice(0, 200)}`);
      return r.stdout;
    };
    const evalPage = (js) => unwrapOpencliEval(cli('eval', js), { parseJson: true });
    try {
      for (const [index, job] of todo.entries()) {
        const query = toWordstatQuery(job.input);
        const url = buildWordstatUrl(query, job.mode, region);
        let result = null;
        let error = null;
        for (let attempt = 1; attempt <= 2 && !result; attempt += 1) {
          try {
            if (index === 0 && attempt === 1) cli('open', url);
            else evalPage(`(() => { location.href = ${JSON.stringify(url)}; return '1'; })()`);
            let previous = null;
            for (let i = 0; i < 9 && !result; i += 1) {
              await sleep(1800);
              const parsed = parseWordstat(evalPage(READ_JS), { query, mode: job.mode });
              if (parsed.status === 'blocked') { blocked = parsed.reason; break; }
              if (parsed.status === 'loading') { previous = null; continue; }
              const print = JSON.stringify(parsed);
              if (print === previous) result = parsed;
              previous = print;
            }
          } catch (e) { error = e.message; }
          if (blocked) break;
        }
        if (blocked) break;
        const record = { ...job, query, capturedAt: new Date().toISOString(), ...(result || { status: 'failed', error: error || '页面没加载出这个词的数字' }) };
        fs.appendFileSync(out, `${JSON.stringify(record)}\n`);
        console.error(`[${index + 1}/${todo.length}] ${job.mode} ${job.input}: ${record.status}${record.total != null ? ` ${record.total}` : ''}`);
      }
    } catch (e) { console.error(`已停：${e.message}`); } finally {
      try { cli('close'); } catch { /* 标签页可能没开成 */ }
    }
  }

  const done = readDone();
  const results = jobs.map((job) => done.get(resultKey(job)) || { ...job, status: 'failed' });
  if (args.json) console.log(JSON.stringify(results, null, 2));
  else for (const r of results) console.log(`${r.status.padEnd(8)} ${r.mode.padEnd(9)} ${r.input}  ${r.total != null ? `近 30 天 ${r.total}` : `${r.rows?.length || 0} 行`}${r.period ? `（${r.period}）` : ''}`);
  if (blocked) { console.error(blocked === 'captcha' ? '遇到验证码，已停。已取到的都在文件里，换时间重跑会接着取。' : '页面要求登录 Yandex，已停。'); process.exitCode = 3; } else process.exitCode = results.some((r) => r.status === 'failed') ? 1 : 0;
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) await main();
