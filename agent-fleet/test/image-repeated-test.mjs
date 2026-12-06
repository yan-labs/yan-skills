import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTask } from '../src/run-task.mjs';
const dir = await mkdtemp(join(tmpdir(), 'repeated-image-'));
const oldHome = process.env.HOME, oldRuns = process.env.AGENT_FLEET_RUNS_DIR;
process.env.HOME = dir; process.env.AGENT_FLEET_RUNS_DIR = join(dir, 'runs'); process.env.FLEET_IMAGE_TEST_KEY = 'fake';
const id = '12345678-1234-4123-8123-123456789abc';
const data = Buffer.alloc(2500000).toString('base64');
let produced = 0, calls = 0, maxBytes = 0;
try {
  const queryImpl = ({options}) => ({ async interrupt() {}, async *[Symbol.asyncIterator]() {
    calls++;
    const project = join(options.env.CLAUDE_CONFIG_DIR, 'projects', 'test');
    await mkdir(project, {recursive:true});
    const session = join(project, id + '.jsonl');
    let transcript = calls === 1 ? '' : await readFile(session, 'utf8');
    if (calls === 1) yield {type:'system', subtype:'init', session_id:id};
    while (produced < 60) {
      const row = {uuid:String(produced),message:{role:'user',content:[{type:'tool_result',tool_use_id:'t'+produced,content:[{type:'image',source:{type:'base64',media_type:'image/png',data}}]}]}};
      transcript += JSON.stringify(row) + '\n'; produced++;
      const bytes = Buffer.byteLength(transcript); maxBytes = Math.max(maxBytes, bytes);
      if (bytes > 32 * 1024 * 1024) {
        await writeFile(session, transcript);
        yield {type:'result',subtype:'error_during_execution',is_error:true,session_id:id,errors:['Request too large (max 32MB). Accumulated images and attachments in the conversation']};
        return;
      }
    }
    yield {type:'result',subtype:'success',is_error:false,session_id:id,result:'continued'};
  }});
  const res = await runTask({friendlyModel:'test',prompt:'task',cwd:dir,config:{test:{model:'claude-sonnet-4-5',baseURL:'https://example.invalid',apiKeyEnv:'FLEET_IMAGE_TEST_KEY'}},queryImpl,progress:{log(){},stop(){}}});
  console.log(JSON.stringify({produced,calls,maxBytes,ok:res.ok}));
  assert.equal(res.ok,true,res.error); assert.equal(produced,60); assert.ok(calls > 2);
  let attempts = 0;
  const alwaysOverflow = ({options}) => ({async interrupt(){}, async *[Symbol.asyncIterator]() {
    attempts++;
    const project = join(options.env.CLAUDE_CONFIG_DIR, 'projects', 'test');
    await mkdir(project, {recursive:true});
    const row = {message:{role:'user',content:[{type:'tool_result',tool_use_id:'x',content:[{type:'image',source:{type:'base64',data:'YQ==',media_type:'image/png'}}]}]}};
    await writeFile(join(project,id+'.jsonl'), JSON.stringify(row)+'\n');
    yield {type:'system',subtype:'init',session_id:id};
    yield {type:'result',subtype:'error_during_execution',is_error:true,session_id:id,errors:['Request too large (max 32MB). Accumulated images and attachments in the conversation']};
  }});
  const limited = await runTask({friendlyModel:'test',prompt:'task',cwd:dir,config:{test:{model:'claude-sonnet-4-5',baseURL:'https://example.invalid',apiKeyEnv:'FLEET_IMAGE_TEST_KEY'}},queryImpl:alwaysOverflow,progress:{log(){},stop(){}}});
  assert.equal(limited.ok,false); assert.equal(attempts,21);
  console.log(JSON.stringify({limitRecoveryAttempts:attempts-1}));
} finally {
  process.env.HOME = oldHome; if (oldRuns === undefined) delete process.env.AGENT_FLEET_RUNS_DIR; else process.env.AGENT_FLEET_RUNS_DIR = oldRuns;
  delete process.env.FLEET_IMAGE_TEST_KEY; await rm(dir,{recursive:true,force:true});
}
