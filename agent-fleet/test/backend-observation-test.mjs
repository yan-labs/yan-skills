import assert from 'node:assert/strict';
import { createCommandObserver } from '../src/backend-observation.mjs';
const out=[], observer=createCommandObserver(x=>out.push(x));
observer.sdk({message:{content:[{type:'tool_use',id:'1',input:{command:'secret command'}}]}});
observer.sdk({message:{content:[{type:'tool_result',tool_use_id:'1',content:[{type:'text',text:'secret result'}]}]}});
assert.equal(out.length,1);assert(!JSON.stringify(out).includes('secret'));assert.match(out[0].externalObservation.command,/^[a-f0-9]{64}$/);
observer.start('2','same');observer.finish('2',null);assert.equal(out.length,1,'unknown output cannot prove repetition');
console.log('PASS backend observation redaction and results');
