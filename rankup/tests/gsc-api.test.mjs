import test from 'node:test'
import assert from 'node:assert/strict'
import { createVerify, generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  GENERATIVE_AI_MIN_DATE,
  GSC_READONLY_SCOPE,
  createAuthClient,
  createServiceAccountJwt,
  inspectUrl,
  listSitemaps,
  listSites,
  loadCredential,
  parseFilterSpec,
  querySearchAnalytics,
  resolveCredentialPath,
  resolveDateRange,
} from '../scripts/gsc-api.mjs'

const scriptsDir = fileURLToPath(new URL('../scripts', import.meta.url))

test('createServiceAccountJwt signs valid verifiable RS256 JWT with zero dependencies', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  const jwt = createServiceAccountJwt(
    {
      client_email: 'reader@demo-proj.iam.gserviceaccount.com',
      private_key: privateKey,
    },
    { nowSec: 1700000000 },
  )
  const parts = jwt.split('.')
  assert.equal(parts.length, 3)
  const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'))
  const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
  assert.deepEqual(header, { alg: 'RS256', typ: 'JWT' })
  assert.equal(payload.iss, 'reader@demo-proj.iam.gserviceaccount.com')
  assert.equal(payload.scope, GSC_READONLY_SCOPE)
  assert.equal(payload.iat, 1700000000)
  assert.equal(payload.exp, 1700003600)

  const verifier = createVerify('RSA-SHA256')
  verifier.update(`${parts[0]}.${parts[1]}`)
  verifier.end()
  assert.equal(verifier.verify(publicKey, Buffer.from(parts[2], 'base64url')), true)
})

test('resolveCredentialPath respects precedence: flag > env > oauth.json > sa.json', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gsc-cred-test-'))
  try {
    assert.equal(resolveCredentialPath('/tmp/custom.json', {}, dir), '/tmp/custom.json')
    assert.equal(
      resolveCredentialPath(undefined, { GSC_SA_KEY_PATH: '/tmp/env-sa.json' }, dir),
      '/tmp/env-sa.json',
    )
    assert.equal(resolveCredentialPath(undefined, {}, dir), join(dir, '.config', 'gsc-api', 'sa.json'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('loadCredential validates both service_account and authorized_user', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gsc-load-test-'))
  try {
    const oauthFile = join(dir, 'oauth.json')
    writeFileSync(
      oauthFile,
      JSON.stringify({
        type: 'authorized_user',
        client_id: 'cid',
        client_secret: 'csec',
        refresh_token: 'rtok',
        quota_project_id: 'demo-proj',
      }),
      { mode: 0o600 },
    )
    const loaded = loadCredential(oauthFile)
    assert.equal(loaded.type, 'authorized_user')
    assert.equal(loaded.quota_project_id, 'demo-proj')

    const badFile = join(dir, 'bad.json')
    writeFileSync(badFile, JSON.stringify({ type: 'service_account', client_email: 'a@b' }), { mode: 0o600 })
    assert.throws(() => loadCredential(badFile), /缺少 client_email 或 private_key/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveDateRange clamps generativeAi start date to 2026-05-18', () => {
  const r = resolveDateRange({
    start: '2026-01-01',
    end: '2026-06-15',
    scope: 'generativeAi',
  })
  assert.equal(r.startDate, GENERATIVE_AI_MIN_DATE)
  assert.equal(r.endDate, '2026-06-15')
  assert.equal(r.clamped, true)
})

test('querySearchAnalytics auto-paginates until exhausted and handles empty generativeAi response', async () => {
  const calls = []
  const mockClient = {
    async requestJson(url, { body }) {
      calls.push({ url, body })
      if (body.scope === 'generativeAi' && body.startDate === '2026-06-01') {
        return { responseAggregationType: 'byPage' }
      }
      if (body.startRow === 0) {
        return {
          responseAggregationType: 'byProperty',
          rows: [
            { keys: ['q1'], clicks: 10, impressions: 100, ctr: 0.1, position: 2 },
            { keys: ['q2'], clicks: 5, impressions: 50, ctr: 0.1, position: 4 },
          ],
        }
      }
      if (body.startRow === 2) {
        return {
          responseAggregationType: 'byProperty',
          rows: [{ keys: ['q3'], clicks: 1, impressions: 50, ctr: 0.02, position: 10 }],
        }
      }
      return { rows: [] }
    },
  }

  const res = await querySearchAnalytics(mockClient, {
    property: 'sc-domain:example.com',
    startDate: '2026-11-01',
    endDate: '2026-11-28',
    dimensions: ['query'],
    pageSize: 2,
  })
  assert.equal(res.rowCount, 3)
  assert.equal(res.pagesFetched, 2)
  assert.equal(res.truncated, false)
  assert.equal(res.totals.clicks, 16)
  assert.equal(res.totals.impressions, 200)
  assert.equal(calls[0].body.startRow, 0)
  assert.equal(calls[1].body.startRow, 2)

  // Empty generativeAi response => hasData: false, totals: null (not 0)
  const emptyAi = await querySearchAnalytics(mockClient, {
    property: 'sc-domain:example.com',
    startDate: '2026-06-01',
    endDate: '2026-06-30',
    dimensions: ['page'],
    scope: 'generativeAi',
  })
  assert.equal(emptyAi.hasData, false)
  assert.equal(emptyAi.totals, null)

  // generativeAi forbids query dimension
  await assert.rejects(
    () =>
      querySearchAnalytics(mockClient, {
        property: 'sc-domain:example.com',
        startDate: '2026-06-01',
        endDate: '2026-06-30',
        dimensions: ['query'],
        scope: 'generativeAi',
      }),
    /不支持 query 维度/,
  )
})

test('listSites, listSitemaps, inspectUrl, parseFilterSpec, and OAuth quota header work', async () => {
  const seenHeaders = []
  const fakeFetch = async (url, init) => {
    if (String(url).includes('oauth2.googleapis.com/token')) {
      return new Response(JSON.stringify({ access_token: 'tok-123', expires_in: 3600 }), { status: 200 })
    }
    seenHeaders.push(init.headers)
    if (String(url).endsWith('/webmasters/v3/sites')) {
      return new Response(
        JSON.stringify({
          siteEntry: [
            { siteUrl: 'sc-domain:example.com', permissionLevel: 'siteOwner' },
            { siteUrl: 'sc-domain:unverified.test', permissionLevel: 'siteUnverifiedUser' },
            {
              siteUrl: 'sc-creator-profile:twitter.com/demo',
              permissionLevel: 'siteOwner',
              platformProperty: { platform: 'x', handle: 'demo' },
            },
          ],
        }),
        { status: 200 },
      )
    }
    if (String(url).includes('/sitemaps')) {
      return new Response(JSON.stringify({ sitemap: [{ path: 'https://example.com/sitemap.xml' }] }), { status: 200 })
    }
    return new Response(
      JSON.stringify({
        inspectionResult: {
          indexStatusResult: { verdict: 'PASS', coverageState: 'Submitted and indexed' },
        },
      }),
      { status: 200 },
    )
  }

  const client = createAuthClient(
    {
      type: 'authorized_user',
      client_id: 'cid',
      client_secret: 'csec',
      refresh_token: 'rtok',
      quota_project_id: 'demo-qp',
    },
    { fetchImpl: fakeFetch },
  )

  const sites = await listSites(client)
  assert.equal(sites.count, 3)
  assert.equal(sites.verifiedCount, 2)
  assert.equal(sites.unverifiedCount, 1)
  assert.equal(sites.platformCount, 1)
  assert.equal(seenHeaders[0]['x-goog-user-project'], 'demo-qp')

  const sm = await listSitemaps(client, { property: 'sc-domain:example.com' })
  assert.equal(sm.count, 1)

  const insp = await inspectUrl(client, { property: 'sc-domain:example.com', inspectionUrl: 'https://example.com/' })
  assert.equal(insp.summary.verdict, 'PASS')

  assert.deepEqual(parseFilterSpec('country:equals:usa'), {
    dimension: 'country',
    operator: 'equals',
    expression: 'usa',
  })
})

test('CLI --help and gsc-add-user --dry-run exit 0', () => {
  const h1 = spawnSync('node', [join(scriptsDir, 'gsc-api.mjs'), '--help'], { encoding: 'utf8' })
  assert.equal(h1.status, 0)
  assert.match(h1.stdout, /generativeAi/)

  const h2 = spawnSync('node', [join(scriptsDir, 'gsc-add-user.mjs'), '--help'], { encoding: 'utf8' })
  assert.equal(h2.status, 0)
  assert.match(h2.stdout, /--permission/)

  const dry = spawnSync(
    'node',
    [
      join(scriptsDir, 'gsc-add-user.mjs'),
      '--property',
      'sc-domain:example.com',
      '--email',
      'sa@demo.iam.gserviceaccount.com',
      '--dry-run',
    ],
    { encoding: 'utf8' },
  )
  assert.equal(dry.status, 0)
  const parsed = JSON.parse(dry.stdout)
  assert.equal(parsed.dryRun, true)
  assert.equal(parsed.permission, 'restricted')
  assert.equal(parsed.targets.length, 1)
})

test('symlink invocation runs CLI entrypoint via realpathSync guard', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gsc-sym-test-'))
  try {
    const linkApi = join(dir, 'gsc-api-link.mjs')
    const linkAdd = join(dir, 'gsc-add-link.mjs')
    symlinkSync(join(scriptsDir, 'gsc-api.mjs'), linkApi)
    symlinkSync(join(scriptsDir, 'gsc-add-user.mjs'), linkAdd)
    const r1 = spawnSync('node', [linkApi, '--help'], { encoding: 'utf8' })
    assert.equal(r1.status, 0)
    assert.match(r1.stdout, /generativeAi/)
    const r2 = spawnSync('node', [linkAdd, '--help'], { encoding: 'utf8' })
    assert.equal(r2.status, 0)
    assert.match(r2.stdout, /--permission/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
