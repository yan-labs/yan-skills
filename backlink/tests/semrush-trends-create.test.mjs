import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../scripts/semrush-trends.mjs', import.meta.url), 'utf8');
const fragment = source.match(/const CREATE_JS = \(domain\) => `([\s\S]*?)`;\n/)[1];
const create = new Function('domain', 'LID', 'ACTIVE', `return \`${fragment}\`;`);
async function run({ delayed = false, active = ['example.com'] } = {}) {
  let queries = 0, clickedList = false, saved = false, setter = false, events = [];
  class Input { set value(v) { setter = v === 'example.com'; } focus() {} dispatchEvent(e) { events.push(e.type); } }
  const input = new Input();
  const list = { innerText: 'Untitled list', click() { clickedList = true; } };
  const save = { innerText: 'Analyze', get disabled() { return !setter || !events.includes('input') || !events.includes('change'); }, click() { saved = true; } };
  const document = { querySelector() { return delayed && ++queries < 3 ? null : input; }, querySelectorAll(sel) { if (sel === 'button') return delayed && queries < 3 ? [] : [list, save]; return []; }, execCommand() {} };
  const context = { document, location: { href: '?lid=7' }, setTimeout: (fn) => fn(), Event: class { constructor(type) { this.type = type; } }, KeyboardEvent: class { constructor(type) { this.type = type; } }, HTMLInputElement: Input, activeDomains: active };
  const result = JSON.parse(await vm.runInNewContext(create('example.com', "'7'", 'activeDomains'), context));
  return { result, clickedList, saved };
}
const delayed = await run({ delayed: true });
assert.equal(delayed.result.ok, true, 'wait for input and accept reused lid');
assert.equal(delayed.clickedList, false, 'do not open list while input exists');
assert.equal(delayed.saved, true, 'native setter and events enable button');
for (const active of [['example.com', 'other.com'], ['other.com']]) assert.equal((await run({ active })).result.ok, false, 'reject other or multiple domains');
console.log('semrush-trends create: 3 regressions and 2 counterexamples passed');
