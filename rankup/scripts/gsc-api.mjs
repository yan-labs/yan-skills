#!/usr/bin/env node
/**
 * Google Search Console API 只读 CLI（零依赖，支持 Service Account JWT 与 OAuth 2.0 authorized_user）。
 *
 * 能力：
 *   - sites    列出账号/服务账号下全部 GSC 资源（含网域资源、URL 前缀资源与 platformProperty）
 *   - query    拉取搜索效果数据（query/page/date/country/device，自动翻页到取完不截断，支持 overall / generativeAi）
 *   - ai       便捷拉取生成式 AI 效果数据（scope=generativeAi，数据最早自 2026-05-18 起，支持 --all 全站扫描）
 *   - sitemaps 列出资源的已提交 sitemap 状态
 *   - inspect  URL 索引检查（urlInspection.index.inspect，返回 Google 索引中的版本状态）
 *
 * 凭据发现顺序：
 *   1. --key <路径> / --credentials <路径>
 *   2. 环境变量 GSC_API_KEY_PATH / GSC_CREDENTIALS_PATH / GSC_SA_KEY_PATH / GOOGLE_APPLICATION_CREDENTIALS
 *   3. ~/.config/gsc-api/oauth.json（存在时优先）
 *   4. ~/.config/gsc-api/sa.json
 *
 * 支持两种 JSON 凭据（自动按 type 字段识别）：
 *   - service_account：使用 Node 内置 node:crypto 签发 RS256 JWT 换取访问令牌
 *   - authorized_user：使用 refresh_token 换取访问令牌（如含 quota_project_id 自动附带 x-goog-user-project）
 *
 * 安全纪律：凭据文件权限建议 600；私钥、refresh_token、client_secret 与 access_token 绝不写入 stdout/stderr/输出文件。
 * 验证日期：2026-12-10。
 */

import { createSign } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const GSC_READONLY_SCOPE = 'https://www.googleapis.com/auth/webmasters.readonly'
export const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token'
export const SEARCHCONSOLE_API_BASE = 'https://searchconsole.googleapis.com'
export const GENERATIVE_AI_MIN_DATE = '2026-05-18'
export const MAX_ROW_LIMIT = 25000

const VALID_SCOPES = new Set(['overall', 'generativeAi'])
const VALID_TYPES = new Set(['web', 'webMultimodal', 'discover', 'image', 'video', 'news', 'googleNews'])
const VALID_GENAI_TYPES = new Set(['web', 'webMultimodal', 'discover'])
const VALID_DATA_STATES = new Set(['final', 'all', 'hourly_all'])
const VALID_OPERATORS = new Set([
  'equals',
  'notEquals',
  'contains',
  'notContains',
  'includingRegex',
  'excludingRegex',
])

export function usage() {
  return `用法：node scripts/gsc-api.mjs <子命令> [选项]

子命令：
  sites                         列出全部 GSC 资源（含 platformProperty）
  query                         查询 searchanalytics.query（自动翻页至取完）
  ai                            查询生成式 AI 效果（scope=generativeAi，支持 --all）
  sitemaps                      列出指定资源的已提交 sitemap
  inspect                       查询单个 URL 的索引状态（urlInspection.index.inspect）

通用选项：
  --key, --credentials <路径>   凭据 JSON 路径（覆盖环境变量与默认 ~/.config/gsc-api/{oauth,sa}.json）
  --quota-project <项目ID>      覆盖 x-goog-user-project 请求头（OAuth 凭据可选）
  --out <路径>                  将完整 JSON 写入文件，stdout 输出精简摘要
  --table                       对 sites / ai --all 输出紧凑文本表（默认 JSON）
  -h, --help                    显示本帮助

sites 选项：
  --verified-only               仅输出已验证资源（排除 siteUnverifiedUser）

query 选项：
  --property <siteUrl>          必填，例如 sc-domain:example.com 或 https://example.com/
  --start <YYYY-MM-DD>          起始日期（PT 时区；与 --days 二选一）
  --end <YYYY-MM-DD>            结束日期（PT 时区；默认按 PT 昨天/前天）
  --days <N>                    最近 N 天（默认 28；未传 --start/--end 时生效）
  --dimensions <csv>            维度列表，如 query,page,date,country,device（传 none 查聚合总计）
  --type <类型>                 web（默认）| webMultimodal | discover | image | video | news | googleNews
  --scope <范围>                overall（默认）| generativeAi（不支持 query 维度与 position）
  --data-state <状态>           final（默认）| all | hourly_all
  --aggregation <方式>          auto（默认）| byPage | byProperty | byNewsShowcasePanel
  --filter <dim:op:expr>        过滤条件，可重复（op: equals/notEquals/contains/notContains/includingRegex/excludingRegex）
  --page-size <1..25000>        每页行数，默认 25000
  --max-rows <N>                最大返回行数，0 表示不截断直到翻完（默认 0）

ai 选项：
  --property <siteUrl>          单个资源（与 --all 二选一）
  --all                         遍历全部已验证资源汇总近 N 天生成式 AI 数据
  --days <N>                    最近 N 天（默认 90，起始日自动不早于 2026-05-18）
  --start / --end               指定日期区间（YYYY-MM-DD）
  --dimensions <csv>            默认 page,date（传 none 查站级聚合）
  --type <类型>                 web（默认）| webMultimodal | discover

sitemaps 选项：
  --property <siteUrl>          必填
  --sitemap-index <url>         可选，仅列出该 sitemap index 下的条目

inspect 选项：
  --property <siteUrl>          必填（URL 前缀资源必须保留尾斜杠）
  --url <完整URL>               必填，待检查的规范 URL
  --lang <BCP-47>               可选，消息语言，默认 en-US

示例：
  node scripts/gsc-api.mjs sites
  node scripts/gsc-api.mjs query --property sc-domain:example.com --days 28 --dimensions query,page
  node scripts/gsc-api.mjs ai --all --days 90 --dimensions page,date
  node scripts/gsc-api.mjs sitemaps --property sc-domain:example.com
  node scripts/gsc-api.mjs inspect --property sc-domain:example.com --url https://example.com/`
}

export function resolveCredentialPath(explicitPath, env = process.env, home = homedir()) {
  if (explicitPath) return resolve(explicitPath)
  const envKeys = [
    'GSC_API_KEY_PATH',
    'GSC_CREDENTIALS_PATH',
    'GSC_SA_KEY_PATH',
    'GOOGLE_APPLICATION_CREDENTIALS',
  ]
  for (const key of envKeys) {
    if (env[key] && String(env[key]).trim()) return resolve(String(env[key]).trim())
  }
  const baseDir = join(home, '.config', 'gsc-api')
  const oauthPath = join(baseDir, 'oauth.json')
  if (existsSync(oauthPath)) return oauthPath
  return join(baseDir, 'sa.json')
}

export function loadCredential(credPath) {
  if (!existsSync(credPath)) {
    throw new Error(
      `未找到 GSC API 凭据文件：${credPath}（可通过 --key 或环境变量 GSC_API_KEY_PATH / GSC_SA_KEY_PATH 指定）`,
    )
  }
  try {
    const st = statSync(credPath)
    if ((st.mode & 0o077) !== 0) {
      console.error(`[警告] 凭据文件权限过宽（建议 chmod 600）：${credPath}`)
    }
  } catch {
    // 非 POSIX 文件系统忽略权限检查
  }
  let parsed
  try {
    parsed = JSON.parse(readFileSync(credPath, 'utf8'))
  } catch {
    throw new Error(`凭据文件不是合法 JSON：${credPath}`)
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error(`凭据文件格式无效：${credPath}`)
  }
  const type = parsed.type || (parsed.private_key ? 'service_account' : parsed.refresh_token ? 'authorized_user' : '')
  if (type === 'service_account') {
    if (!parsed.client_email || !parsed.private_key) {
      throw new Error(`Service Account 凭据缺少 client_email 或 private_key：${credPath}`)
    }
    return { ...parsed, type: 'service_account' }
  }
  if (type === 'authorized_user') {
    if (!parsed.client_id || !parsed.client_secret || !parsed.refresh_token) {
      throw new Error(`OAuth 凭据缺少 client_id / client_secret / refresh_token：${credPath}`)
    }
    return { ...parsed, type: 'authorized_user' }
  }
  throw new Error(`无法识别的凭据类型（需 service_account 或 authorized_user）：${credPath}`)
}

export function createServiceAccountJwt(sa, { scope = GSC_READONLY_SCOPE, nowSec = Math.floor(Date.now() / 1000) } = {}) {
  const tokenUri = sa.token_uri || DEFAULT_TOKEN_URI
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(
    JSON.stringify({
      iss: sa.client_email,
      scope,
      aud: tokenUri,
      iat: nowSec,
      exp: nowSec + 3600,
    }),
  ).toString('base64url')
  const signingInput = `${header}.${payload}`
  const signer = createSign('RSA-SHA256')
  signer.update(signingInput)
  signer.end()
  const signature = signer.sign(sa.private_key, 'base64url')
  return `${signingInput}.${signature}`
}

export function createAuthClient(cred, { fetchImpl = fetch, quotaProject } = {}) {
  let cachedToken = null
  let expiresAtMs = 0

  async function getAccessToken() {
    if (cachedToken && Date.now() < expiresAtMs - 60_000) return cachedToken
    const tokenUri = cred.token_uri || DEFAULT_TOKEN_URI
    let body
    if (cred.type === 'service_account') {
      const assertion = createServiceAccountJwt(cred)
      body = new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      })
    } else {
      body = new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: cred.client_id,
        client_secret: cred.client_secret,
        refresh_token: cred.refresh_token,
      })
    }
    const res = await fetchImpl(tokenUri, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    })
    const text = await res.text()
    let data = {}
    try {
      data = JSON.parse(text)
    } catch {}
    if (!res.ok || !data.access_token) {
      const code = data.error || `HTTP_${res.status}`
      const desc = data.error_description || '令牌换取失败'
      throw new Error(`Google OAuth 令牌换取失败（${code}）：${desc}`)
    }
    cachedToken = data.access_token
    const ttlSec = Number(data.expires_in) || 3600
    expiresAtMs = Date.now() + ttlSec * 1000
    return cachedToken
  }

  async function requestJson(url, { method = 'GET', body } = {}) {
    const token = await getAccessToken()
    const headers = { Authorization: `Bearer ${token}` }
    const qp = quotaProject || process.env.GSC_QUOTA_PROJECT || cred.quota_project_id
    if (qp && cred.type === 'authorized_user') {
      headers['x-goog-user-project'] = qp
    }
    const init = { method, headers }
    if (body !== undefined) {
      headers['content-type'] = 'application/json'
      init.body = JSON.stringify(body)
    }
    const res = await fetchImpl(url, init)
    const raw = await res.text()
    let data = {}
    if (raw.trim()) {
      try {
        data = JSON.parse(raw)
      } catch {
        throw new Error(`GSC API 返回非 JSON 响应（HTTP ${res.status}）`)
      }
    }
    if (!res.ok) {
      const msg = data?.error?.message || `HTTP ${res.status}`
      const status = data?.error?.status || res.status
      const err = new Error(`GSC API 请求失败 [${status}]: ${msg}`)
      err.httpStatus = res.status
      err.apiStatus = status
      throw err
    }
    return data
  }

  return { getAccessToken, requestJson }
}

/**
 * 按 America/Los_Angeles (PT) 计算 YYYY-MM-DD，符合 Search Console API 日期口径。
 */
export function formatDatePT(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date)
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]))
  return `${map.year}-${map.month}-${map.day}`
}

export function shiftDateYmd(ymd, deltaDays) {
  const [y, m, d] = ymd.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays))
  return dt.toISOString().slice(0, 10)
}

export function resolveDateRange({ start, end, days = 28, scope = 'overall', now = new Date() } = {}) {
  const todayPT = formatDatePT(now)
  const endDate = end || shiftDateYmd(todayPT, -1)
  let startDate = start || shiftDateYmd(endDate, -(Number(days) - 1))
  let clamped = false
  if (scope === 'generativeAi' && startDate < GENERATIVE_AI_MIN_DATE) {
    startDate = GENERATIVE_AI_MIN_DATE
    clamped = true
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
    throw new Error(`日期格式必须为 YYYY-MM-DD（收到 start=${startDate}, end=${endDate}）`)
  }
  if (startDate > endDate) {
    throw new Error(`起始日期 ${startDate} 不能晚于结束日期 ${endDate}`)
  }
  return { startDate, endDate, clamped }
}

export function parseFilterSpec(spec) {
  const idx1 = spec.indexOf(':')
  const idx2 = idx1 >= 0 ? spec.indexOf(':', idx1 + 1) : -1
  if (idx1 <= 0 || idx2 <= idx1 + 1) {
    throw new Error(`无效 --filter 格式（需 dim:op:expr）：${spec}`)
  }
  const dimension = spec.slice(0, idx1).trim()
  const operator = spec.slice(idx1 + 1, idx2).trim()
  const expression = spec.slice(idx2 + 1)
  if (!VALID_OPERATORS.has(operator)) {
    throw new Error(`不支持的过滤操作符 ${operator}（允许：${[...VALID_OPERATORS].join(', ')}）`)
  }
  return { dimension, operator, expression }
}

export async function listSites(client, { verifiedOnly = false } = {}) {
  const data = await client.requestJson(`${SEARCHCONSOLE_API_BASE}/webmasters/v3/sites`)
  const raw = Array.isArray(data.siteEntry) ? data.siteEntry : []
  const sorted = [...raw].sort((a, b) => String(a.siteUrl).localeCompare(String(b.siteUrl)))
  const sites = verifiedOnly ? sorted.filter((s) => s.permissionLevel !== 'siteUnverifiedUser') : sorted
  const verifiedCount = sorted.filter((s) => s.permissionLevel !== 'siteUnverifiedUser').length
  const unverifiedCount = sorted.length - verifiedCount
  const platformCount = sorted.filter((s) => Boolean(s.platformProperty)).length
  return {
    count: sites.length,
    totalCount: sorted.length,
    verifiedCount,
    unverifiedCount,
    platformCount,
    sites,
  }
}

export async function querySearchAnalytics(client, opts) {
  const {
    property,
    startDate,
    endDate,
    dimensions = [],
    type = 'web',
    scope = 'overall',
    dataState = 'final',
    aggregationType = 'auto',
    filters = [],
    pageSize = MAX_ROW_LIMIT,
    maxRows = 0,
  } = opts

  if (!property) throw new Error('缺少必填参数 --property')
  if (!VALID_SCOPES.has(scope)) throw new Error(`无效 --scope：${scope}（允许：overall, generativeAi）`)
  if (!VALID_TYPES.has(type)) throw new Error(`无效 --type：${type}`)
  if (scope === 'generativeAi' && !VALID_GENAI_TYPES.has(type)) {
    throw new Error(`scope=generativeAi 仅支持 type 为 web / webMultimodal / discover（收到 ${type}）`)
  }
  if (scope === 'generativeAi' && dimensions.includes('query')) {
    throw new Error('scope=generativeAi 不支持 query 维度（Google 官方接口未提供生成式 AI 查询词拆分）')
  }
  if (!VALID_DATA_STATES.has(dataState)) throw new Error(`无效 --data-state：${dataState}`)

  const limit = Math.max(1, Math.min(MAX_ROW_LIMIT, Number(pageSize) || MAX_ROW_LIMIT))
  const cap = Math.max(0, Number(maxRows) || 0)
  const url = `${SEARCHCONSOLE_API_BASE}/webmasters/v3/sites/${encodeURIComponent(property)}/searchAnalytics/query`

  const rows = []
  let startRow = 0
  let pagesFetched = 0
  let responseAggregationType = null
  let metadata = null
  let truncated = false

  while (true) {
    const remaining = cap > 0 ? cap - rows.length : limit
    if (cap > 0 && remaining <= 0) {
      truncated = true
      break
    }
    const reqLimit = Math.min(limit, remaining)
    const body = {
      startDate,
      endDate,
      type,
      dataState,
      rowLimit: reqLimit,
      startRow,
    }
    if (scope !== 'overall') body.scope = scope
    if (dimensions.length > 0) body.dimensions = dimensions
    if (aggregationType && aggregationType !== 'auto') body.aggregationType = aggregationType
    if (filters.length > 0) {
      body.dimensionFilterGroups = [{ groupType: 'and', filters }]
    }

    const res = await client.requestJson(url, { method: 'POST', body })
    pagesFetched += 1
    if (res.responseAggregationType) responseAggregationType = res.responseAggregationType
    if (res.metadata) metadata = res.metadata
    const batch = Array.isArray(res.rows) ? res.rows : []
    rows.push(...batch)

    if (batch.length < reqLimit) break
    startRow += batch.length
    if (cap > 0 && rows.length >= cap) {
      truncated = true
      break
    }
  }

  const hasData = rows.length > 0
  let totals = null
  if (hasData) {
    let clicks = 0
    let impressions = 0
    let weightedPos = 0
    let hasPosition = false
    for (const r of rows) {
      clicks += Number(r.clicks || 0)
      impressions += Number(r.impressions || 0)
      if (typeof r.position === 'number') {
        hasPosition = true
        weightedPos += r.position * Number(r.impressions || 0)
      }
    }
    totals = {
      clicks,
      impressions,
      ctr: impressions > 0 ? Number((clicks / impressions).toFixed(6)) : 0,
      ...(hasPosition
        ? { position: impressions > 0 ? Number((weightedPos / impressions).toFixed(3)) : null }
        : {}),
    }
  }

  return {
    property,
    startDate,
    endDate,
    type,
    scope,
    dataState,
    dimensions,
    responseAggregationType,
    metadata,
    hasData,
    rowCount: rows.length,
    pagesFetched,
    truncated,
    totals,
    rows,
  }
}

export async function listSitemaps(client, { property, sitemapIndex } = {}) {
  if (!property) throw new Error('缺少必填参数 --property')
  const qs = sitemapIndex ? `?sitemapIndex=${encodeURIComponent(sitemapIndex)}` : ''
  const url = `${SEARCHCONSOLE_API_BASE}/webmasters/v3/sites/${encodeURIComponent(property)}/sitemaps${qs}`
  const data = await client.requestJson(url)
  const sitemaps = Array.isArray(data.sitemap) ? data.sitemap : []
  return { property, count: sitemaps.length, sitemaps }
}

export async function inspectUrl(client, { property, inspectionUrl, languageCode = 'en-US' } = {}) {
  if (!property) throw new Error('缺少必填参数 --property')
  if (!inspectionUrl) throw new Error('缺少必填参数 --url')
  const url = `${SEARCHCONSOLE_API_BASE}/v1/urlInspection/index:inspect`
  const data = await client.requestJson(url, {
    method: 'POST',
    body: { inspectionUrl, siteUrl: property, languageCode },
  })
  const idx = data?.inspectionResult?.indexStatusResult || {}
  return {
    property,
    inspectionUrl,
    summary: {
      verdict: idx.verdict ?? null,
      coverageState: idx.coverageState ?? null,
      indexingState: idx.indexingState ?? null,
      robotsTxtState: idx.robotsTxtState ?? null,
      pageFetchState: idx.pageFetchState ?? null,
      lastCrawlTime: idx.lastCrawlTime ?? null,
      crawledAs: idx.crawledAs ?? null,
      googleCanonical: idx.googleCanonical ?? null,
      userCanonical: idx.userCanonical ?? null,
      sitemap: idx.sitemap ?? [],
      referringUrls: idx.referringUrls ?? [],
    },
    inspectionResult: data?.inspectionResult ?? null,
  }
}

export function parseArgs(argv) {
  const out = { _: [], filters: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '-h' || a === '--help') {
      out.help = true
      continue
    }
    if (a === '--all') {
      out.all = true
      continue
    }
    if (a === '--verified-only') {
      out.verifiedOnly = true
      continue
    }
    if (a === '--table') {
      out.table = true
      continue
    }
    if (a === '--json') {
      out.json = true
      continue
    }
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`参数 ${a} 缺少取值`)
      return argv[++i]
    }
    if (a === '--key' || a === '--credentials') out.key = next()
    else if (a === '--quota-project') out.quotaProject = next()
    else if (a === '--out') out.out = next()
    else if (a === '--property') out.property = next()
    else if (a === '--start') out.start = next()
    else if (a === '--end') out.end = next()
    else if (a === '--days') out.days = Number(next())
    else if (a === '--dimensions') out.dimensions = next()
    else if (a === '--type') out.type = next()
    else if (a === '--scope') out.scope = next()
    else if (a === '--data-state') out.dataState = next()
    else if (a === '--aggregation') out.aggregation = next()
    else if (a === '--filter') out.filters.push(parseFilterSpec(next()))
    else if (a === '--page-size') out.pageSize = Number(next())
    else if (a === '--max-rows') out.maxRows = Number(next())
    else if (a === '--sitemap-index') out.sitemapIndex = next()
    else if (a === '--url') out.url = next()
    else if (a === '--lang') out.lang = next()
    else if (a.startsWith('-')) throw new Error(`未知参数：${a}`)
    else out._.push(a)
  }
  return out
}

function parseDimensionsArg(dimStr, fallback = []) {
  if (dimStr === undefined) return fallback
  const trimmed = String(dimStr).trim()
  if (!trimmed || trimmed.toLowerCase() === 'none') return []
  return trimmed
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

function writeOutIfRequested(outPath, payload) {
  if (!outPath) return
  const abs = resolve(outPath)
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, JSON.stringify(payload, null, 2) + '\n', 'utf8')
}

function formatSitesTable(res) {
  const lines = [
    `共 ${res.count} 个资源（已验证 ${res.verifiedCount}，未验证 ${res.unverifiedCount}，平台资源 ${res.platformCount}）`,
    '',
    'siteUrl\tpermissionLevel\tplatform',
  ]
  for (const s of res.sites) {
    const plat = s.platformProperty
      ? `${s.platformProperty.platform || ''}${s.platformProperty.handle ? `:${s.platformProperty.handle}` : ''}`
      : '-'
    lines.push(`${s.siteUrl}\t${s.permissionLevel}\t${plat}`)
  }
  return lines.join('\n')
}

function formatAiAllTable(res) {
  const lines = [
    `生成式 AI 效果（${res.startDate} ~ ${res.endDate}，type=${res.type}，dimensions=${res.dimensions.join(',') || 'none'}）`,
    `已验证资源 ${res.siteCount} 个，有数据 ${res.sitesWithData} 个，无数据 ${res.sitesWithoutData} 个`,
    '',
    'property\tclicks\timpressions\trows',
  ]
  for (const item of res.results) {
    if (item.error) {
      lines.push(`${item.property}\tERROR\t${item.error}\t-`)
    } else if (!item.hasData) {
      lines.push(`${item.property}\t无数据\t无数据\t0`)
    } else {
      lines.push(`${item.property}\t${item.totals.clicks}\t${item.totals.impressions}\t${item.rowCount}`)
    }
  }
  return lines.join('\n')
}

export async function main(argv = process.argv.slice(2)) {
  const opt = parseArgs(argv)
  if (opt.help) {
    console.log(usage())
    return 0
  }
  const cmd = opt._[0]
  if (!cmd) {
    console.error('错误：缺少子命令（sites / query / ai / sitemaps / inspect）。运行 --help 查看用法。')
    return 2
  }

  const credPath = resolveCredentialPath(opt.key)
  const cred = loadCredential(credPath)
  const client = createAuthClient(cred, { quotaProject: opt.quotaProject })

  if (cmd === 'sites') {
    const res = await listSites(client, { verifiedOnly: Boolean(opt.verifiedOnly) })
    writeOutIfRequested(opt.out, res)
    if (opt.table) console.log(formatSitesTable(res))
    else console.log(JSON.stringify(res, null, 2))
    return 0
  }

  if (cmd === 'query') {
    const scope = opt.scope || 'overall'
    const { startDate, endDate, clamped } = resolveDateRange({
      start: opt.start,
      end: opt.end,
      days: opt.days ?? 28,
      scope,
    })
    const dimensions = parseDimensionsArg(opt.dimensions, scope === 'generativeAi' ? ['page'] : ['query'])
    const res = await querySearchAnalytics(client, {
      property: opt.property,
      startDate,
      endDate,
      dimensions,
      type: opt.type || 'web',
      scope,
      dataState: opt.dataState || 'final',
      aggregationType: opt.aggregation || 'auto',
      filters: opt.filters,
      pageSize: opt.pageSize ?? MAX_ROW_LIMIT,
      maxRows: opt.maxRows ?? 0,
    })
    if (clamped) res.dateClampedToMin = GENERATIVE_AI_MIN_DATE
    writeOutIfRequested(opt.out, res)
    if (opt.out) {
      const { rows: _rows, ...summary } = res
      console.log(JSON.stringify({ ...summary, outPath: resolve(opt.out) }, null, 2))
    } else {
      console.log(JSON.stringify(res, null, 2))
    }
    return 0
  }

  if (cmd === 'ai') {
    const { startDate, endDate, clamped } = resolveDateRange({
      start: opt.start,
      end: opt.end,
      days: opt.days ?? 90,
      scope: 'generativeAi',
    })
    const dimensions = parseDimensionsArg(opt.dimensions, ['page', 'date'])
    const type = opt.type || 'web'
    if (opt.all) {
      const siteRes = await listSites(client, { verifiedOnly: true })
      const results = []
      for (const s of siteRes.sites) {
        try {
          const q = await querySearchAnalytics(client, {
            property: s.siteUrl,
            startDate,
            endDate,
            dimensions,
            type,
            scope: 'generativeAi',
            dataState: opt.dataState || 'final',
            filters: opt.filters,
            pageSize: opt.pageSize ?? MAX_ROW_LIMIT,
            maxRows: opt.maxRows ?? 0,
          })
          // 若按 page/date 维度查，额外补一次无维度站级汇总（避免多页同展示重复计数产生歧义）
          let propertyTotals = q.totals
          if (q.hasData && dimensions.length > 0) {
            const agg = await querySearchAnalytics(client, {
              property: s.siteUrl,
              startDate,
              endDate,
              dimensions: [],
              type,
              scope: 'generativeAi',
              dataState: opt.dataState || 'final',
              filters: opt.filters,
            })
            if (agg.hasData) propertyTotals = agg.totals
          }
          results.push({
            property: s.siteUrl,
            platformProperty: s.platformProperty || null,
            hasData: q.hasData,
            rowCount: q.rowCount,
            pagesFetched: q.pagesFetched,
            totals: q.hasData ? propertyTotals : null,
            rowSumTotals: q.hasData ? q.totals : null,
            ...(opt.out ? { rows: q.rows } : {}),
          })
        } catch (err) {
          results.push({
            property: s.siteUrl,
            platformProperty: s.platformProperty || null,
            hasData: false,
            error: err.message,
          })
        }
      }
      const payload = {
        startDate,
        endDate,
        ...(clamped ? { dateClampedToMin: GENERATIVE_AI_MIN_DATE } : {}),
        type,
        scope: 'generativeAi',
        dimensions,
        siteCount: results.length,
        sitesWithData: results.filter((r) => r.hasData).length,
        sitesWithoutData: results.filter((r) => !r.hasData && !r.error).length,
        sitesWithError: results.filter((r) => Boolean(r.error)).length,
        results,
      }
      writeOutIfRequested(opt.out, payload)
      if (opt.table) {
        console.log(formatAiAllTable(payload))
      } else if (opt.out) {
        const compact = {
          ...payload,
          results: results.map(({ rows: _r, ...rest }) => rest),
          outPath: resolve(opt.out),
        }
        console.log(JSON.stringify(compact, null, 2))
      } else {
        console.log(JSON.stringify(payload, null, 2))
      }
      return 0
    }

    if (!opt.property) {
      throw new Error('ai 子命令需要指定 --property <siteUrl> 或 --all')
    }
    const res = await querySearchAnalytics(client, {
      property: opt.property,
      startDate,
      endDate,
      dimensions,
      type,
      scope: 'generativeAi',
      dataState: opt.dataState || 'final',
      filters: opt.filters,
      pageSize: opt.pageSize ?? MAX_ROW_LIMIT,
      maxRows: opt.maxRows ?? 0,
    })
    if (clamped) res.dateClampedToMin = GENERATIVE_AI_MIN_DATE
    writeOutIfRequested(opt.out, res)
    if (opt.out) {
      const { rows: _rows, ...summary } = res
      console.log(JSON.stringify({ ...summary, outPath: resolve(opt.out) }, null, 2))
    } else {
      console.log(JSON.stringify(res, null, 2))
    }
    return 0
  }

  if (cmd === 'sitemaps') {
    const res = await listSitemaps(client, {
      property: opt.property,
      sitemapIndex: opt.sitemapIndex,
    })
    writeOutIfRequested(opt.out, res)
    console.log(JSON.stringify(res, null, 2))
    return 0
  }

  if (cmd === 'inspect') {
    const res = await inspectUrl(client, {
      property: opt.property,
      inspectionUrl: opt.url,
      languageCode: opt.lang || 'en-US',
    })
    writeOutIfRequested(opt.out, res)
    if (opt.out) {
      const { inspectionResult: _raw, ...summary } = res
      console.log(JSON.stringify({ ...summary, outPath: resolve(opt.out) }, null, 2))
    } else {
      console.log(JSON.stringify(res, null, 2))
    }
    return 0
  }

  throw new Error(`未知子命令：${cmd}（支持：sites / query / ai / sitemaps / inspect）`)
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
  main()
    .then((code) => {
      process.exitCode = code
    })
    .catch((err) => {
      console.error(`错误：${err.message}`)
      process.exitCode = 1
    })
}
