import assert from 'node:assert/strict';
import { firstRequest402Evidence } from '../src/run-task.mjs';
import { buildBrief } from '../src/brief.mjs';
const good = {status:402, message:'Payment Required', failureSignal:{code:'quota'}, explicitRefusal:false, preToolObserved:false, toolCalls:0, assistantTurnMessages:0, queryCount:1};
assert.equal(firstRequest402Evidence(good), true);
for (const patch of [{status:403},{status:'402'},{explicitRefusal:true},{preToolObserved:true},{toolCalls:1},{assistantTurnMessages:1},{queryCount:2},{resume:'old'},{resumedFrom:'old'}, {message:'Payment Required; unable to assist'}, {message:'Payment Required; permission denied'}, {error:{type:'permission_error'}}, {message:'Payment Required; policy blocked'}, {message:'Payment Required; forbidden'}, {message:'HTTP 402: unknown'}, {toolCalls:undefined}, {assistantTurnMessages:undefined}, {queryCount:undefined}]) {
  assert.equal(firstRequest402Evidence({...good,...patch}), false, JSON.stringify(patch));
}
assert.equal(buildBrief({ok:false, firstRequest402:true, failureSignal:{code:'quota'}}).firstRequest402,true);
console.log('PASS first-request 402 proof and refusal/history boundaries');
