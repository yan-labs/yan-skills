// Exercise the installed Agent SDK's actual subprocess and message contract.
// All provider traffic targets a loopback fixture with a dummy credential.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTask } from '../src/run-task.mjs';

const cwd = mkdtempSync(join(tmpdir(), 'fleet-sdk-402-'));
const fixture = join(cwd, 'fixture.txt');
writeFileSync(fixture, 'fixture');
process.env.MOCK_402_KEY = 'dummy-local-only';
let mode, hits, sawToolResult;
const server = createServer((req, res) => {
  let body = '';
  req.on('data', c => body += c);
  req.on('end', () => {
    if (req.url?.startsWith('/v1/messages/count_tokens')) {
      res.writeHead(200, {'Content-Type':'application/json'});
      return res.end('{"input_tokens":100}');
    }
    if (!req.url?.startsWith('/v1/messages')) {
      res.writeHead(200, {'Content-Type':'application/json'});
      return res.end('{}');
    }
    hits++;
    const input = JSON.parse(body);
    sawToolResult ||= JSON.stringify(input.messages).includes('"tool_use_id":"fixture-read"');
    if (mode === 'tool' && hits === 1) {
      res.writeHead(200, {'Content-Type':'text/event-stream'});
      const send = (type, fields) => res.write('event: '+type+'\ndata: '+JSON.stringify({type,...fields})+'\n\n');
      send('message_start', {message:{id:'msg_fixture',type:'message',role:'assistant',content:[],model:input.model,stop_reason:null,stop_sequence:null,usage:{input_tokens:10,output_tokens:0}}});
      send('content_block_start', {index:0,content_block:{type:'tool_use',id:'fixture-read',name:'Read',input:{}}});
      send('content_block_delta', {index:0,delta:{type:'input_json_delta',partial_json:JSON.stringify({file_path:fixture})}});
      send('content_block_stop',{index:0});
      send('message_delta',{delta:{stop_reason:'tool_use',stop_sequence:null},usage:{output_tokens:10}});
      send('message_stop',{});
      return res.end();
    }
    const status = mode === '403' ? 403 : 402;
    const message = ({
      kollab:'Kollab workspace has credits remaining, but not enough for this request.',
      auth:'Payment Required: permission denied',
      refusal:'Payment Required: content_policy refusal',
      '403':'permission denied',
      unknown:'unspecified failure'
    })[mode] ?? 'Payment Required: insufficient credits';
    res.writeHead(status, {'Content-Type':'application/json'});
    res.end(JSON.stringify({type:'error',error:{type:status===403?'permission_error':'billing_error',message}}));
  });
});
await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
try {
  const config = {fixture:{model:'claude-sonnet-4-6',baseURL:'http://127.0.0.1:'+server.address().port,apiKeyEnv:'MOCK_402_KEY'}};
  for (mode of ['billing','kollab','403','auth','refusal','unknown','tool']) {
    hits=0; sawToolResult=false;
    const result = await runTask({friendlyModel:'fixture',prompt:'Read the fixture if asked by the mock.',cwd,config,maxTurns:3});
    assert.ok(hits >= 1, mode);
    assert.equal(result.ok,false,mode);
    const eligible = ['billing','kollab'].includes(mode);
    assert.equal(result.firstRequest402 === true, eligible, mode+' first-request proof '+JSON.stringify({failureSignal:result.failureSignal,toolCalls:result.toolCalls}));
    if (eligible) {
      assert.equal(result.failureSignal.httpStatus,402,mode);
      assert.equal(result.toolCalls,0,mode);
    }
    if (mode==='tool') {
      assert.ok(hits>=2 && sawToolResult && result.toolCalls>=1,'real SDK executed tool before later 402');
    }
    console.log('PASS - actual SDK '+mode+'; requests='+hits+' eligible='+eligible);
  }
} finally {
  await new Promise(resolve=>server.close(resolve));
  rmSync(cwd,{recursive:true,force:true});
}
