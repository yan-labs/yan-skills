import { compressReadImage, recoverImageSession } from '../src/image-budget.mjs';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {deflateSync} from 'node:zlib';
import {createServer} from 'node:http';import {writeFileSync} from 'node:fs';import {query} from '@anthropic-ai/claude-agent-sdk';
const dir=mkdtempSync(join(tmpdir(),'fleet-image-sdk-'));
const crc=b=>{let c=-1;for(const x of b){c^=x;for(let i=0;i<8;i++)c=(c>>>1)^(-(c&1)&0xedb88320)}return(c^-1)>>>0};
const chunk=(t,b)=>{const x=Buffer.concat([Buffer.from(t),b]),h=Buffer.alloc(4),e=Buffer.alloc(4);h.writeUInt32BE(b.length);e.writeUInt32BE(crc(x));return Buffer.concat([h,x,e])};
const w=1024,h=853,raw=Buffer.alloc((w*3+1)*h);for(let y=0;y<h;y++)randomBytes(w*3).copy(raw,y*(w*3+1)+1);const ih=Buffer.alloc(13);ih.writeUInt32BE(w);ih.writeUInt32BE(h,4);ih[8]=8;ih[9]=2;for(let i=0;i<30;i++){raw[1]=i;const png=Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',ih),chunk('IDAT',deflateSync(raw)),chunk('IEND',Buffer.alloc(0))]);assert.ok(png.length>2500000);writeFileSync(dir+'/image-'+i+'.png',png)}
let count=0,maxBytes=0;const server=createServer((req,res)=>{let b='';req.on('data',x=>b+=x);req.on('end',()=>{if(!req.url.startsWith('/v1/messages')){res.end('{}');return}if(req.url.includes('count_tokens')){res.end('{"input_tokens":100}');return}const x=JSON.parse(b);count++;maxBytes=Math.max(maxBytes,Buffer.byteLength(b));res.writeHead(200,{'content-type':'text/event-stream'});let send=(e,d)=>res.write(`event: ${e}\ndata: ${JSON.stringify(d)}\n\n`);send('message_start',{type:'message_start',message:{id:'m'+count,type:'message',role:'assistant',model:x.model,content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:100,output_tokens:1}}});send('content_block_start',{type:'content_block_start',index:0,content_block:count<=30?{type:'tool_use',id:'t'+count,name:'Read',input:{}}:{type:'text',text:''}});send('content_block_delta',{type:'content_block_delta',index:0,delta:count<=30?{type:'input_json_delta',partial_json:JSON.stringify({file_path:dir+'/image-'+(count-1)+'.png'})}:{type:'text_delta',text:'done'}});send('content_block_stop',{type:'content_block_stop',index:0});send('message_delta',{type:'message_delta',delta:{stop_reason:count<=30?'tool_use':'end_turn',stop_sequence:null},usage:{output_tokens:10}});send('message_stop',{type:'message_stop'});res.end()})});await new Promise(r=>server.listen(0,'127.0.0.1',r));let sessionId; const options={model:'claude-sonnet-4-5',cwd:dir,env:{...process.env,ANTHROPIC_BASE_URL:`http://127.0.0.1:${server.address().port}`,ANTHROPIC_API_KEY:'fake',CLAUDE_CONFIG_DIR:dir+'/config',ENABLE_TOOL_SEARCH:'false',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',DISABLE_TELEMETRY:'1'},settingSources:[],permissionMode:'bypassPermissions',allowDangerouslySkipPermissions:true,persistSession:true,maxTurns:35,tools:['Read'],hooks:{PostToolUse:[{matcher:'Read',hooks:[compressReadImage]}]}};
let q=query({prompt:'Read image',options});
try{
  for await(const m of q){if(m.session_id)sessionId=m.session_id;if(m.type==='result'){assert.equal(m.is_error,false);assert.equal(m.subtype,'success')}}
  q.close();
  assert.ok(await recoverImageSession(dir+'/config',sessionId)>=27);
  q=query({prompt:'Continue the task',options:{...options,resume:sessionId}});
  let resumed;for await(const m of q)if(m.type==='result')resumed=m;
  assert.equal(resumed?.is_error,false);assert.equal(resumed?.session_id,sessionId);
}finally{q.close();server.close();rmSync(dir,{recursive:true,force:true})}

assert.equal(count,32);assert.ok(maxBytes<32*1024*1024);console.log(JSON.stringify({requests:count,maxRequestBytes:maxBytes}));
