import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { randomBytes } from 'node:crypto';
import { compressReadImage, trimTranscript, recoverImageSession, isImageOverflow } from '../src/image-budget.mjs';

const dir = await mkdtemp(join(tmpdir(), 'image-budget-test-'));
try {
  const crc = b => { let c = -1; for (const x of b) { c ^= x; for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (-(c & 1) & 0xedb88320); } return (c ^ -1) >>> 0; };
  const chunk = (t,b) => { const x=Buffer.concat([Buffer.from(t),b]), h=Buffer.alloc(4), e=Buffer.alloc(4); h.writeUInt32BE(b.length); e.writeUInt32BE(crc(x)); return Buffer.concat([h,x,e]); };
  const w=1024,h=853,raw=Buffer.alloc((w*3+1)*h);
  for(let y=0;y<h;y++) randomBytes(w*3).copy(raw,y*(w*3+1)+1);
  const ih=Buffer.alloc(13); ih.writeUInt32BE(w); ih.writeUInt32BE(h,4); ih[8]=8; ih[9]=2;
  const png=Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',ih),chunk('IDAT',deflateSync(raw)),chunk('IEND',Buffer.alloc(0))]);
  const output=await compressReadImage({tool_response:{type:'image',file:{type:'image/png',base64:png.toString('base64'),dimensions:{originalWidth:w,originalHeight:h,displayWidth:w,displayHeight:h}}}});
  let image;
  if (process.platform === 'darwin') {
    image=output.hookSpecificOutput.updatedToolOutput.file;
    assert.equal(image.type,'image/jpeg'); assert.ok(image.base64.length <= 1_000_000); assert.ok(Math.max(image.dimensions.displayWidth,image.dimensions.displayHeight)<=1568);
  } else {
    // A host without sips keeps the original; transcript recovery still works.
    if (!output.hookSpecificOutput) assert.deepEqual(output,{});
    image=output.hookSpecificOutput?.updatedToolOutput.file ?? {type:'image/png',base64:Buffer.alloc(1024).toString('base64')};
  }
  assert.deepEqual(await compressReadImage({tool_response:{type:'text'}}),{});
  const mcp = {content:[{type:'text',text:'screenshot'},{type:'image',data:png.toString('base64'),mimeType:'image/png'}]};
  const result = await compressReadImage({tool_response:mcp});
  if (process.platform === 'darwin') {
    assert.equal(result.hookSpecificOutput.updatedToolOutput.content[0].text,'screenshot');
    assert.equal(result.hookSpecificOutput.updatedToolOutput.content[1].mimeType,'image/jpeg');
    assert.ok(result.hookSpecificOutput.updatedToolOutput.content[1].data.length <= 1_000_000);
    const anthropic = await compressReadImage({tool_response:[{type:'image',source:{type:'base64',media_type:'image/png',data:png.toString('base64')}}]});
    assert.equal(anthropic.hookSpecificOutput.updatedToolOutput[0].source.media_type,'image/jpeg');
  }
  const direct = JSON.stringify({message:{content:[{type:'image',source:{type:'base64',data:'abc'}}]}});
  assert.equal(trimTranscript(direct).removed,1);
  assert.ok(isImageOverflow('Request too large (max 32MB). Accumulated images and attachments in the conversation'));
  assert.ok(!isImageOverflow('Request too large (max 32MB). Other error'));
  const id='12345678-1234-4123-8123-123456789abc';
  const rows=Array.from({length:30},(_,i)=>({uuid:String(i),message:{role:'user',content:[{type:'tool_result',tool_use_id:'t'+i,content:[{type:'text',text:'text-'+i},{type:'image',source:{type:'base64',data:image.base64,media_type:image.type}}]}]},toolUseResult:{type:'image',file:{base64:image.base64}}}));
  const original=rows.map(x=>JSON.stringify(x)).join('\n')+'\n';
  const trimmed=trimTranscript(original);assert.equal(trimmed.removed,27);
  const parsed=trimmed.text.trim().split('\n').map(JSON.parse);
  assert.equal(parsed[0].message.content[0].content[0].text,'text-0');
  assert.equal(parsed[29].message.content[0].content[1].type,'image');
  assert.ok(Buffer.byteLength(trimmed.text)<32*1024*1024);
  const config=join(dir,'config'), project=join(config,'projects','test'); await mkdir(project,{recursive:true});
  const session=join(project,id+'.jsonl');await writeFile(session,original);assert.equal(await recoverImageSession(config,id),27);assert.equal(await readFile(session,'utf8'),trimmed.text);
  assert.equal(await recoverImageSession(config,'../../bad'),0);
  const oldHome=process.env.HOME, oldRuns=process.env.AGENT_FLEET_RUNS_DIR;
  process.env.HOME=dir; process.env.AGENT_FLEET_RUNS_DIR=join(dir,'runs'); process.env.FLEET_IMAGE_TEST_KEY='fake';
  try {
    const { runTask } = await import('../src/run-task.mjs');
    const calls=[];
    const config={test:{model:'claude-sonnet-4-5',baseURL:'https://example.invalid',apiKeyEnv:'FLEET_IMAGE_TEST_KEY'}};
    const queryImpl=({options})=>({async interrupt(){},async *[Symbol.asyncIterator](){
      calls.push(options.resume || null);
      if(calls.length===1){
        const project=join(options.env.CLAUDE_CONFIG_DIR,'projects','test'); await mkdir(project,{recursive:true});
        await writeFile(join(project,id+'.jsonl'),original);
        yield {type:'system',subtype:'init',session_id:id};
        yield {type:'result',subtype:'error_during_execution',is_error:true,session_id:id,errors:['Request too large (max 32MB). Accumulated images and attachments in the conversation']};
      } else {
        const recovered=await readFile(join(options.env.CLAUDE_CONFIG_DIR,'projects','test',id+'.jsonl'),'utf8');
        assert.equal(recovered,trimmed.text);
        yield {type:'result',subtype:'success',is_error:false,session_id:id,result:'continued'};
      }
    }});
    const res=await runTask({friendlyModel:'test',prompt:'task',cwd:dir,config,queryImpl,progress:{log(){},stop(){}}});
    assert.equal(res.ok,true,res.error); assert.deepEqual(calls,[null,id]);
  } finally { process.env.HOME=oldHome; if(oldRuns===undefined) delete process.env.AGENT_FLEET_RUNS_DIR; else process.env.AGENT_FLEET_RUNS_DIR=oldRuns; delete process.env.FLEET_IMAGE_TEST_KEY; }
  console.log(JSON.stringify({fixtureBytes:png.length,base64Before:png.toString('base64').length,base64After:image.base64.length,transcriptBefore:Buffer.byteLength(original),transcriptAfter:Buffer.byteLength(trimmed.text),removed:trimmed.removed}));
} finally { await rm(dir,{recursive:true,force:true}); }
