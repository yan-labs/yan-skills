#!/usr/bin/env node
/**
 * 批量或单站将用户/服务账号加入 Google Search Console「用户和权限」（默认受限/只读权限）。
 * 依赖：已登录 GSC 拥有者账号的 Chrome（通过 opencli 专用窗口驱动）。
 *
 * 用法：
 *   node scripts/gsc-add-user.mjs --property sc-domain:example.com --email reader@project.iam.gserviceaccount.com [--permission restricted|full|owner] [--session 名] [--dry-run]
 *   node scripts/gsc-add-user.mjs --properties-file sites.txt --email reader@example.com [--permission restricted]
 *
 * 说明：
 *   - 幂等：若目标邮箱已在当前资源的用户列表中，自动跳过不修改现有权限。
 *   - 仅添加目标用户，不删除、不修改任何现有用户或资源设置。
 *   - 已知 Google 侧缺陷（2026-04 起）：新建的 *.iam.gserviceaccount.com 在 GSC「添加用户」界面可能触发
 *     「未能添加用户：找不到电子邮件地址 / Email address not found」（UpdateUserPermissionError [3]）。
 *     脚本命中此错误会立即报错并提示改用 OAuth authorized_user（webmasters.readonly）凭据。
 *   - 支持中英文 GSC 界面（优先使用稳定 data-value 属性定位权限选项）。
 * 验证日期：2026-12-10。
 */

import { spawnSync } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { listOpencliSessions, unwrapOpencliJson } from './gsc-export.mjs'

const PERM_MAP = {
  restricted: { dataValue: 'pNNwWb', labels: ['受限', 'Restricted'] },
  full: { dataValue: 'DyVDA', labels: ['完整', 'Full'] },
  owner: { dataValue: 'QClCJf', labels: ['拥有者', 'Owner'] },
}

export function usage() {
  return `用法：node scripts/gsc-add-user.mjs (--property <siteUrl> | --properties-file <文件>) --email <邮箱> [选项]

选项：
  --property <siteUrl>          单个 GSC 资源（可重复，如 sc-domain:example.com）
  --properties-file <路径>      每行一个 siteUrl 的文本文件（忽略空行与 # 注释）
  --email <邮箱>                必填，待添加的 Google 账号或服务账号邮箱
  --permission <级别>           restricted（默认，只读）| full | owner
  --session <名称>              自定义 opencli 会话名（默认按进程 PID 生成唯一名）
  --dry-run                     只打印将要访问的资源 URL 与参数，不打开浏览器
  -h, --help                    显示本帮助

示例：
  node scripts/gsc-add-user.mjs --property sc-domain:example.com --email sa@proj.iam.gserviceaccount.com --dry-run
  node scripts/gsc-add-user.mjs --property sc-domain:example.com --email sa@proj.iam.gserviceaccount.com --permission restricted`
}

export function parseArgs(argv) {
  const out = { properties: [], permission: 'restricted', dryRun: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '-h' || a === '--help') {
      out.help = true
      continue
    }
    if (a === '--dry-run') {
      out.dryRun = true
      continue
    }
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`参数 ${a} 缺少取值`)
      return argv[++i]
    }
    if (a === '--property') out.properties.push(next())
    else if (a === '--properties-file') out.propertiesFile = next()
    else if (a === '--email') out.email = next().trim()
    else if (a === '--permission') out.permission = next().trim().toLowerCase()
    else if (a === '--session') out.session = next().trim()
    else throw new Error(`未知参数：${a}`)
  }
  return out
}

export function usersPageUrl(property) {
  return `https://search.google.com/search-console/users?resource_id=${encodeURIComponent(property)}`
}

function pause(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

export function main(argv = process.argv.slice(2)) {
  const opt = parseArgs(argv)
  if (opt.help) {
    console.log(usage())
    return 0
  }
  if (opt.propertiesFile) {
    const lines = readFileSync(resolve(opt.propertiesFile), 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'))
    opt.properties.push(...lines)
  }
  const properties = [...new Set(opt.properties)]
  if (!properties.length) throw new Error('必须提供至少一个 --property 或 --properties-file')
  if (!opt.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(opt.email)) {
    throw new Error('必须提供合法的 --email')
  }
  const permCfg = PERM_MAP[opt.permission]
  if (!permCfg) {
    throw new Error(`无效 --permission：${opt.permission}（允许：restricted / full / owner）`)
  }

  if (opt.dryRun) {
    console.log(
      JSON.stringify(
        {
          dryRun: true,
          email: opt.email,
          permission: opt.permission,
          targets: properties.map((p) => ({ property: p, url: usersPageUrl(p) })),
        },
        null,
        2,
      ),
    )
    return 0
  }

  const session = opt.session || `gsc-add-user-p${process.pid}`
  const existing = listOpencliSessions()
  if (existing.some((s) => s.session === session)) {
    throw new Error(`opencli 会话名冲突：${session} 已存在，请换一个 --session`)
  }

  const cli = (...parts) => {
    const r = spawnSync('opencli', ['browser', '--session', session, '--window', 'dedicated', ...parts], {
      encoding: 'utf8',
      timeout: 45000,
      maxBuffer: 10 * 1024 * 1024,
    })
    if (r.error || r.status !== 0) {
      const msg = (r.error?.message || r.stderr || r.stdout || `退出码 ${r.status}`).trim().slice(0, 400)
      throw new Error(`opencli ${parts[0]} 失败：${msg}`)
    }
    return unwrapOpencliJson(r.stdout, `opencli ${parts[0]}`)
  }

  const results = []
  try {
    for (const prop of properties) {
      const url = usersPageUrl(prop)
      cli('open', url)
      pause(3000)

      const state = cli(
        'eval',
        `(() => {
          const href = location.href;
          const text = document.body?.innerText || '';
          const rows = [...document.querySelectorAll('tr')].map(r => (r.innerText || '').replace(/\\s+/g, ' ').trim()).filter(Boolean);
          return { href, notVerified: href.includes('/not-verified') || /无权访问此资源|don't have access/i.test(text), needLogin: href.includes('accounts.google.com'), rows };
        })()`,
      )

      if (state.needLogin) throw new Error('GSC 未登录，请先在已登录 Chrome 恢复会话')
      if (state.notVerified) {
        results.push({ property: prop, status: 'skipped_unverified' })
        continue
      }
      if (state.rows.some((r) => r.toLowerCase().includes(opt.email.toLowerCase()))) {
        results.push({ property: prop, status: 'already_present' })
        continue
      }

      // 打开「添加用户」弹窗
      cli('click', '[jsname="irtVrd"]')
      pause(1200)

      // 定位弹窗内邮箱输入框并标记稳定属性
      const marked = cli(
        'eval',
        `(() => {
          const dlg = [...document.querySelectorAll('[role="dialog"]')].filter(el => el.offsetParent !== null && /添加用户|Add user/i.test(el.innerText || '')).at(-1);
          if (!dlg) return { ok: false, reason: '未找到添加用户弹窗' };
          const input = dlg.querySelector('input[jsname="YPqjbf"], input[type="text"], input[type="email"]');
          const listbox = dlg.querySelector('[role="listbox"][jsname="BA389"], [role="listbox"]');
          const addBtn = [...dlg.querySelectorAll('[role="button"], button')].find(b => b.offsetParent !== null && /^(添加|Add)$/i.test((b.innerText || '').trim()));
          if (!input || !listbox || !addBtn) return { ok: false, reason: '弹窗控件不完整' };
          input.setAttribute('data-gsc-add-target', 'email');
          listbox.setAttribute('data-gsc-add-target', 'perm-box');
          addBtn.setAttribute('data-gsc-add-target', 'submit');
          return { ok: true };
        })()`,
      )
      if (!marked?.ok) {
        results.push({ property: prop, status: 'failed', error: marked?.reason || '弹窗异常' })
        continue
      }

      cli('fill', 'input[data-gsc-add-target="email"]', opt.email)
      pause(500)
      cli('click', '[data-gsc-add-target="perm-box"]')
      pause(600)

      const permMarked = cli(
        'eval',
        `(() => {
          const dv = ${JSON.stringify(permCfg.dataValue)};
          const labels = ${JSON.stringify(permCfg.labels)};
          let optEl = [...document.querySelectorAll('[role="option"]')].find(el => el.offsetParent !== null && el.getAttribute('data-value') === dv);
          if (!optEl) optEl = [...document.querySelectorAll('[role="option"]')].find(el => el.offsetParent !== null && labels.includes((el.innerText || '').trim()));
          if (!optEl) return { ok: false };
          optEl.setAttribute('data-gsc-add-target', 'perm-opt');
          return { ok: true, text: (optEl.innerText || '').trim() };
        })()`,
      )
      if (!permMarked?.ok) {
        results.push({ property: prop, status: 'failed', error: `未找到权限选项 ${opt.permission}` })
        continue
      }
      cli('click', '[data-gsc-add-target="perm-opt"]')
      pause(500)
      cli('click', '[data-gsc-add-target="submit"]')
      pause(3000)

      const after = cli(
        'eval',
        `(() => {
          const rows = [...document.querySelectorAll('tr')].map(r => (r.innerText || '').replace(/\\s+/g, ' ').trim()).filter(Boolean);
          const bodyTail = (document.body?.innerText || '').slice(-400);
          return { rows, bodyTail };
        })()`,
      )
      if (after.rows.some((r) => r.toLowerCase().includes(opt.email.toLowerCase()))) {
        results.push({ property: prop, status: 'added', permission: opt.permission })
      } else if (/找不到电子邮件地址|Email address not found|doesn't match a Google Account/i.test(after.bodyTail)) {
        const hint =
          'Google 侧已知缺陷（2026-04 起）：新建服务账号邮箱在 GSC 界面报「找不到电子邮件地址」。建议改用 OAuth authorized_user（webmasters.readonly）凭据搭配 gsc-api.mjs。'
        results.push({ property: prop, status: 'failed_email_not_found', error: hint })
        break
      } else {
        results.push({ property: prop, status: 'failed', error: after.bodyTail.slice(-160) })
      }
    }
  } finally {
    try {
      spawnSync('opencli', ['browser', '--session', session, 'close'], { encoding: 'utf8', timeout: 10000 })
    } catch {}
  }

  console.log(JSON.stringify({ email: opt.email, permission: opt.permission, results }, null, 2))
  const hasFail = results.some((r) => r.status.startsWith('failed'))
  return hasFail ? 1 : 0
}

function isMain() {
  if (!process.argv[1]) return false
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isMain()) {
  try {
    process.exitCode = main()
  } catch (err) {
    console.error(`错误：${err.message}`)
    process.exitCode = 1
  }
}
