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
async function run({ delayed = false, controlled = true, reused = false, active = ['example.com'], listVisible = false } = {}) {
  let queries = 0, clickedList = false, saved = false, setter = false, events = [], inserted = false;
  class Input { offsetParent = {}; set value(v) { setter = v === 'example.com'; } focus() {} dispatchEvent(e) { events.push(e.type); } }
  const input = new Input();
  const list = { offsetParent: {}, innerText: 'Untitled list', click() { clickedList = true; } };
  const save = { offsetParent: {}, innerText: 'Analyze', get disabled() { return !(setter && events.includes('input') && events.includes('change')) && !(inserted && !controlled); }, click() { saved = true; } };
  const document = {
    querySelector() { return delayed && ++queries < 3 ? null : input; },
    querySelectorAll(sel) { if (sel === 'button') return [...(listVisible ? [list] : []), save]; if (sel.startsWith('input[') && !sel.includes('添加域名')) return delayed && ++queries < 3 ? [] : [input]; return []; },
    execCommand(cmd) { if (cmd === 'insertText') inserted = true; },
  };
  let lidReads = 0;
  const context = { document, getComputedStyle: () => ({ visibility: 'visible' }), setTimeout: (fn) => fn(), Event: class { constructor(type) { this.type = type; } }, KeyboardEvent: class { constructor(type) { this.type = type; } }, HTMLInputElement: Input, activeDomains: active, getLid: () => reused ? '7' : (++lidReads === 1 ? '7' : '8') };
  const result = JSON.parse(await vm.runInNewContext(create('example.com', 'getLid()', 'activeDomains'), context));
  return { result, clickedList, saved };
}
const cases = {
  wait: async () => { const r = await run({ delayed: true, controlled: false, reused: false }); assert.equal(r.result.ok, true, 'wait for input'); },
  controlled: async () => { const r = await run({ controlled: true, reused: false }); assert.equal(r.result.ok, true, 'native setter and events enable button'); assert.equal(r.saved, true); },
  reused: async () => { const r = await run({ controlled: false, reused: true }); assert.equal(r.result.ok, false, 'reject reused lid for sole target'); },
  list: async () => { const r = await run({ listVisible: true }); assert.equal(r.clickedList, false, 'do not open list when input exists'); assert.equal(r.result.ok, true); },
  wrong: async () => { for (const active of [['example.com', 'other.com'], ['other.com']]) assert.equal((await run({ active })).result.ok, false, 'reject other or multiple domains'); },
};
cases.modern = async () => {
  for (const stuck of [false, true]) {
    let old = true, entered = false, hiddenTouched = false, lid = '7';
    class Input { constructor(visible) { this.offsetParent = visible ? {} : null; } set value(v) { if (!this.offsetParent) hiddenTouched = true; else entered = v === 'example.com'; } focus() {} dispatchEvent(e) { if (e.type === 'keydown' && entered && !old && !stuck) lid = '8'; } }
    const hidden = new Input(false), input = new Input(true);
    const remove = { offsetParent: {}, click() { if (!stuck) old = false; } };
    const document = { querySelector: () => hidden, querySelectorAll(sel) {
      if (sel === 'button') return [];
      if (sel.includes('target-tag-remove')) return [remove];
      if (sel.includes('input[')) return sel.includes('添加域名') ? [hidden, input] : [hidden];
      return [];
    } };
    const context = { document, location: { href: 'https://example.test/?lid=7' }, getComputedStyle: () => ({ visibility: 'visible' }), setTimeout: (fn) => fn(), Event: class { constructor(type) { this.type = type; } }, KeyboardEvent: class { constructor(type) { this.type = type; } }, HTMLInputElement: Input, getLid: () => lid, activeDomains: null };
    Object.defineProperty(context, 'activeDomains', { get: () => old ? ['old.com'] : entered && !stuck ? ['example.com'] : [] });
    const result = JSON.parse(await vm.runInNewContext(create('example.com', 'getLid()', 'activeDomains'), context));
    assert.equal(hiddenTouched, false, 'hidden input must not be used');
    assert.equal(result.ok, !stuck, 'old domain must be replaced and list id changed');
    if (!stuck) assert.equal(entered, true);
  }
};
const names = process.argv.slice(2); for (const name of names.length ? names : Object.keys(cases)) { await cases[name](); console.log(`PASS ${name}`); }
