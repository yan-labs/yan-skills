import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(process.env.TRENDS_TEST_SOURCE || new URL('../scripts/semrush-trends.mjs', import.meta.url), 'utf8');
const activeExpression = source.match(/const ACTIVE = `([\s\S]*?)`;/)[1];
const selectors = ['[data-testid="edit-area"] [data-testid="text"]', '[data-testid="target-tag-list"] [data-testid="target-tag-main"]'];
for (const [oldText, newText, expected] of [
  [[' Example.COM '], ['other.com'], ['example.com']],
  [[], [' Example.ORG '], ['example.org']],
  [['  '], [' Example.ORG '], ['example.org']],
  [[], [], []],
]) {
  const document = { querySelectorAll: (selector) => (selector === selectors[0] ? oldText : selector === selectors[1] ? newText : []).map((innerText) => ({ innerText })) };
  assert.deepEqual(Array.from(vm.runInNewContext(activeExpression, { document })), expected);
}
console.log('PASS active headers');
const fragment = source.match(/const CREATE_JS = \(domain\) => `([\s\S]*?)`;\n/)[1];
const create = new Function('domain', 'LID', 'ACTIVE', `return \`${fragment}\`;`);
async function run({ delayed = false, controlled = true, reused = true, active = ['example.com'], listVisible = false } = {}) {
  let queries = 0, clickedList = false, saved = false, setter = false, events = [], inserted = false;
  class Input { set value(v) { setter = v === 'example.com'; } focus() {} dispatchEvent(e) { events.push(e.type); } }
  const input = new Input();
  const list = { innerText: 'Untitled list', click() { clickedList = true; } };
  const save = { innerText: 'Analyze', get disabled() { return !(setter && events.includes('input') && events.includes('change')) && !(inserted && !controlled); }, click() { saved = true; } };
  const document = {
    querySelector() { return delayed && ++queries < 3 ? null : input; },
    querySelectorAll(sel) { if (sel === 'button') return [...(listVisible ? [list] : []), save]; return []; },
    execCommand(cmd) { if (cmd === 'insertText') inserted = true; },
  };
  let lidReads = 0;
  const context = { document, setTimeout: (fn) => fn(), Event: class { constructor(type) { this.type = type; } }, KeyboardEvent: class { constructor(type) { this.type = type; } }, HTMLInputElement: Input, activeDomains: active, getLid: () => reused ? '7' : (++lidReads === 1 ? '7' : '8') };
  const result = JSON.parse(await vm.runInNewContext(create('example.com', 'getLid()', 'activeDomains'), context));
  return { result, clickedList, saved };
}
const cases = {
  wait: async () => { const r = await run({ delayed: true, controlled: false, reused: false }); assert.equal(r.result.ok, true, 'wait for input'); },
  controlled: async () => { const r = await run({ controlled: true, reused: false }); assert.equal(r.result.ok, true, 'native setter and events enable button'); assert.equal(r.saved, true); },
  reused: async () => { const r = await run({ controlled: false, reused: true }); assert.equal(r.result.ok, true, 'accept reused lid for sole target'); },
  list: async () => { const r = await run({ listVisible: true }); assert.equal(r.clickedList, false, 'do not open list when input exists'); assert.equal(r.result.ok, true); },
  wrong: async () => { for (const active of [['example.com', 'other.com'], ['other.com']]) assert.equal((await run({ active })).result.ok, false, 'reject other or multiple domains'); },
};
const names = process.argv.slice(2); for (const name of names.length ? names : Object.keys(cases)) { await cases[name](); console.log(`PASS ${name}`); }
