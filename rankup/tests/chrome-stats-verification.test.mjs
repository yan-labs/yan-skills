import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../scripts/demand/chrome-stats.mjs', import.meta.url), 'utf8');

test('Chrome Stats stops immediately when the page requires verification', async () => {
  const extractor = source.match(/const EXTRACTOR = `([\s\S]*?)`;\n/);
  const poll = source.match(/const poll = `([^\n]+)`;/);
  assert.ok(extractor); assert.ok(poll);
  const EXTRACTOR = runInNewContext('`' + extractor[1] + '`');
  const expression = runInNewContext('`' + poll[1] + '`', { EXTRACTOR, o: { timeout: 9000 }, Math });
  let waits = 0;
  const document = { title: 'Just a moment...', body: { innerText: 'Verify you are human' }, querySelectorAll: () => [] };
  await assert.rejects(runInNewContext(expression, { document, location: { href: 'https://chrome-stats.com/' }, setTimeout: () => { waits++; }, Date }), /verification encountered/);
  assert.equal(waits, 0);
});
