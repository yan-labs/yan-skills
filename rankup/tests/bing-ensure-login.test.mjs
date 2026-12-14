// bing-ensure-login.mjs 离线测试：参数解析、CSV 汇总、Google 未登录快速识别、ego → opencli 自动回退路由。
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  SITE_SELECTOR,
  detectPageState,
  ensureBingLogin,
  parseCliArgs,
  shouldFallbackToOpencli,
  summarize,
} from '../scripts/bing-ensure-login.mjs'

function mockDom({ url, text = '', elements = [], selectorMap = {} }) {
  const u = new URL(url)
  const makeEl = (spec) => ({
    innerText: spec.text ?? '',
    textContent: spec.text ?? '',
    attrs: { ...(spec.attrs || {}) },
    getClientRects: () => (spec.visible === false ? [] : [1]),
    matches: (sel) => {
      if (sel === '[data-identifier]') return Boolean(spec.identifier)
      if (sel === '.signInCard') return Boolean(spec.signInCard)
      if (sel === 'button') return spec.tag === 'button'
      return false
    },
    querySelector: (sel) => {
      if (sel === 'svg title' && spec.svgTitle) return { textContent: spec.svgTitle }
      return null
    },
    setAttribute(k, v) { this.attrs[k] = v },
    removeAttribute(k) { delete this.attrs[k] },
  })
  const els = elements.map(makeEl)
  globalThis.location = { protocol: u.protocol, hostname: u.hostname, pathname: u.pathname, href: u.href }
  globalThis.getComputedStyle = () => ({ visibility: 'visible' })
  globalThis.document = {
    body: { innerText: text },
    querySelector: (sel) => selectorMap[sel] ? makeEl(selectorMap[sel]) : null,
    querySelectorAll: (sel) => {
      if (selectorMap[sel]) return selectorMap[sel].map(makeEl)
      if (sel.includes('.signInCard')) return els
      return []
    },
  }
  return els
}

test('parseCliArgs：支持 check/ensure/--site/--help 与 OPENCLI_BACKEND', () => {
  assert.deepEqual(parseCliArgs(['--help']), { help: true })
  assert.deepEqual(parseCliArgs(['check'], {}), { mode: 'check', site: undefined, backend: 'auto' })
  assert.deepEqual(parseCliArgs(['ensure', '--site', 'Example.COM'], { OPENCLI_BACKEND: 'opencli' }), {
    mode: 'ensure', site: 'example.com', backend: 'opencli',
  })
  assert.ok(parseCliArgs(['bad']).error)
  assert.ok(parseCliArgs(['ensure', '--site', 'not_a_domain']).error)
  assert.ok(parseCliArgs(['check'], { OPENCLI_BACKEND: 'invalid' }).error)
})

test('summarize：严格按 28 个连续报告日汇总点击和展示', () => {
  const rows = ['"Date","Clicks","Impressions","Avg. CTR"']
  for (let i = 1; i <= 30; i++) {
    rows.push(`"11/${i}/2026 12:00:00 AM","${i}","${i * 10}","1.0"`)
  }
  const s = summarize('\uFEFF' + rows.join('\n'))
  assert.equal(s.from, '2026-11-03')
  assert.equal(s.to, '2026-11-30')
  assert.equal(s.days, 28)
  assert.equal(s.clicks, (3 + 30) * 28 / 2)
  assert.equal(s.impressions, (3 + 30) * 28 / 2 * 10)
  assert.throws(() => summarize('"Date","Clicks","Impressions"\n"11/1/2026","1","10"'))
})

test('detectPageState：ego Default 在 accounts.google.com/v3/signin/identifier 立即识别 stop-google-signed-out', () => {
  try {
    mockDom({
      url: 'https://accounts.google.com/v3/signin/identifier?continue=https://www.bing.com',
      text: '使用 Google 账号登录\n继续前往bing.com\n邮箱或电话号码\n下一步',
      selectorMap: {
        'input#identifierId,input[name=identifier],input[type=email]': [{ visible: true }],
      },
    })
    assert.deepEqual(detectPageState({ selector: SITE_SELECTOR, actions: ['login', 'google'], mark: true }), {
      type: 'stop-google-signed-out',
    })

    // 账号选择器中所有账号都已登出时，也不应无限等待
    mockDom({
      url: 'https://accounts.google.com/o/oauth2/v2/auth/oauthchooseaccount',
      text: 'Choose an account\nto continue to bing.com',
      elements: [{ identifier: true, text: 'Signed out' }],
    })
    assert.deepEqual(detectPageState({ selector: SITE_SELECTOR, actions: ['login', 'google'], mark: true }), {
      type: 'stop-google-signed-out',
    })

    // 唯一已登录账号时标记并返回 account 动作
    const els = mockDom({
      url: 'https://accounts.google.com/o/oauth2/v2/auth/oauthchooseaccount',
      text: 'Choose an account\nto continue to bing.com',
      elements: [{ identifier: true, text: 'Active user' }],
    })
    const res = detectPageState({ selector: SITE_SELECTOR, actions: ['login', 'google'], mark: true })
    assert.deepEqual(res, { type: 'account', selector: '[data-rankup-bing-action]' })
    assert.equal(els[0].attrs['data-rankup-bing-action'], 'account')
  } finally {
    delete globalThis.document
    delete globalThis.location
    delete globalThis.getComputedStyle
  }
})

test('shouldFallbackToOpencli 与 ensureBingLogin：ego 缺登录态自动回退 opencli，登录成功后的缺站错误不回退', async () => {
  assert.equal(shouldFallbackToOpencli({ ok: false, stage: 'stop-google-signed-out' }, 'auto'), true)
  assert.equal(shouldFallbackToOpencli({ ok: false, stage: 'signed-out' }, 'auto'), true)
  assert.equal(shouldFallbackToOpencli({ ok: false, stage: 'ego-runtime-or-cleanup' }, 'auto'), true)
  assert.equal(shouldFallbackToOpencli({ ok: false, stage: 'site-missing-or-ambiguous' }, 'auto'), false)
  assert.equal(shouldFallbackToOpencli({ ok: false, stage: 'stop-google-signed-out' }, 'ego'), false)

  // auto：ego 缺 Google 态 → 回退 opencli 成功
  let ocCalls = 0
  const r1 = await ensureBingLogin({ mode: 'ensure', site: 'example.com', backend: 'auto' }, {
    runViaEgo: async () => ({ ok: false, backend: 'ego', stage: 'stop-google-signed-out', actions: ['login', 'google'] }),
    runViaOpencli: async () => {
      ocCalls++
      return { ok: true, backend: 'opencli', actions: [], siteCount: 2, sites: ['https://example.com/'], site: 'example.com', days: 28, clicks: 10, impressions: 100 }
    },
  })
  assert.equal(ocCalls, 1)
  assert.equal(r1.ok, true)
  assert.equal(r1.backend, 'opencli')
  assert.equal(r1.fallbackFrom, 'ego')
  assert.equal(r1.fallbackReason, 'stop-google-signed-out')

  // auto：ego 已成功则不调 opencli
  ocCalls = 0
  const r2 = await ensureBingLogin({ mode: 'check', backend: 'auto' }, {
    runViaEgo: async () => ({ ok: true, backend: 'ego', actions: [], siteCount: 1, sites: ['https://example.com/'] }),
    runViaOpencli: async () => { ocCalls++; return { ok: true } },
  })
  assert.equal(ocCalls, 0)
  assert.equal(r2.backend, 'ego')

  // auto：ego 已登录但站点缺失，不回退
  ocCalls = 0
  const r3 = await ensureBingLogin({ mode: 'ensure', site: 'missing.example', backend: 'auto' }, {
    runViaEgo: async () => ({ ok: false, backend: 'ego', stage: 'site-missing-or-ambiguous', actions: [] }),
    runViaOpencli: async () => { ocCalls++; return { ok: true } },
  })
  assert.equal(ocCalls, 0)
  assert.equal(r3.ok, false)
  assert.equal(r3.stage, 'site-missing-or-ambiguous')

  // backend=opencli：直走 opencli，不调 ego
  let egoCalls = 0
  const r4 = await ensureBingLogin({ mode: 'check', backend: 'opencli' }, {
    runViaEgo: async () => { egoCalls++; return { ok: false } },
    runViaOpencli: async () => ({ ok: true, backend: 'opencli', actions: [], siteCount: 1, sites: ['https://example.com/'] }),
  })
  assert.equal(egoCalls, 0)
  assert.equal(r4.ok, true)
  assert.equal(r4.backend, 'opencli')
})
