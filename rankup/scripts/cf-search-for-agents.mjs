#!/usr/bin/env node
/**
 * cf-search-for-agents.mjs —— 查询或开启 Cloudflare 各 zone 的 Search for Agents（同时回读 content_converter 状态）。
 * 用法：node cf-search-for-agents.mjs status|enable|disable [--zones domain1,domain2] [--allow-metered]
 * 凭据：经 lib-cf-auth.mjs 读取 CLOUDFLARE_EMAIL + CLOUDFLARE_API_KEY；自动校验单账号范围与 Workers Paid 订阅。
 * 计费护栏：未显式传入 --allow-metered 时 enable 不改设置，防止按量计费在未确认额度前被开启。
 * Cloudflare zone settings API: https://developers.cloudflare.com/api/resources/zones/subresources/settings/
 * 2026-12-01: https://developers.cloudflare.com/ai-search/how-to/search-for-agents/
 * 创建实例会自动启动首次同步；仅在没有 job 时才主动提交。
 */
import { cfAuthHeaders } from './lib-cf-auth.mjs';
const [action,...rawArgs] = process.argv.slice(2);
const usage = 'Usage: cf-search-for-agents.mjs status|enable|disable [--zones domain1,domain2] [--allow-metered]';
if (action === '--help' || action === '-h') {
  console.log(usage); process.exit(0);
}
const metered=rawArgs.includes('--allow-metered');
const args=rawArgs.filter(x=>x!=='--allow-metered');
if (!['status','enable','disable'].includes(action) || (args.length && (args.length!==2 || args[0]!=='--zones' || !args[1]))) {
  console.error(usage); process.exit(2);
}
const filter = args[1]?.split(',').map(x=>x.trim());
const headers=cfAuthHeaders();
async function api(path,method='GET',body) {
  const r=await fetch('https://api.cloudflare.com/client/v4'+path,{method,headers:{...headers,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(20000)});
  const j=await r.json();
  if(!r.ok || !j.success) throw Error('HTTP '+r.status+' API '+(j.errors||[]).map(x=>x.code).join(','));
  return j;
}
const zones=[];
for(let page=1;;page++){
  const j=await api('/zones?per_page=50&page='+page);
  zones.push(...j.result);
  if(page>=j.result_info.total_pages) break;
}
if(new Set(zones.map(z=>z.account.id)).size!==1) throw Error('Expected exactly one account; refusing ambiguous scope');
const subscriptions=(await api('/accounts/'+zones[0].account.id+'/subscriptions')).result;
const paid=subscriptions.some(x=>x.rate_plan?.id==='workers_paid');
console.error('Workers Paid: '+paid);
const selected=zones.filter(z=>!filter||filter.includes(z.name));
if(filter?.some(x=>!selected.some(z=>z.name===x))) throw Error('Unknown zone filter');
async function read(path){try{return (await api(path)).result;}catch(e){return {value:'unknown',error:e.message};}}
const instanceBase='/accounts/'+zones[0].account.id+'/ai-search/namespaces/default/instances';
const instances=[];
for(let page=1;;page++){
 const j=await api(instanceBase+'?per_page=100&page='+page);
 if(!Array.isArray(j.result)) throw Error('Unexpected instance list format');
 instances.push(...j.result);
 if(typeof j.result_info?.total_count!=='number') throw Error('Missing instance pagination count');
 if(instances.length>=j.result_info.total_count) break;
 if(!j.result.length) throw Error('Incomplete instance pagination');
}
if(action==='disable'){
 const results=[];
 for(const z of selected){
   const path='/zones/'+z.id+'/settings/search_for_agents';
   let error=null;
   try { const before=(await api(path)).result; if(before.value!=='off') await api(path,'PATCH',{value:'off'}); }
   catch(e){error=e.message;}
   const after=await read(path);
   results.push({zone:z.name,id:z.id,search:after.value,error:error||after.error||null});
 }
 const targets=instances.filter(i=>typeof i.id==='string' && i.id.startsWith('search-for-agents-') && (!filter || selected.some(z=>i.id==='search-for-agents-'+z.id || i.id.startsWith('search-for-agents-'+z.id+'-'))));
 const deleted=[];
 for(const i of targets){
   const zone=results.find(z=>i.id==='search-for-agents-'+z.id || i.id.startsWith('search-for-agents-'+z.id+'-'));
   if(!zone || zone.error || zone.search!=='off'){deleted.push({id:i.id,ok:false,error:'Zone not confirmed off; instance retained'});continue;}
   try{await api(instanceBase+'/'+encodeURIComponent(i.id),'DELETE');deleted.push({id:i.id,ok:true});}catch(e){deleted.push({id:i.id,ok:false,error:e.message});}
 }
 const remaining=[];
 for(let page=1;;page++){
   const j=await api(instanceBase+'?per_page=100&page='+page);
   if(!Array.isArray(j.result)||typeof j.result_info?.total_count!=='number') throw Error('Invalid instance pagination');
   remaining.push(...j.result);
   if(remaining.length>=j.result_info.total_count) break;
   if(!j.result.length) throw Error('Incomplete instance pagination');
 }
 const left=remaining.filter(i=>typeof i.id==='string' && i.id.startsWith('search-for-agents-') && (!filter || selected.some(z=>i.id==='search-for-agents-'+z.id || i.id.startsWith('search-for-agents-'+z.id+'-'))));
 console.log(JSON.stringify({zones:results,deleted,remaining:left.map(i=>i.id),otherInstances:remaining.filter(i=>!i.id.startsWith('search-for-agents-')).map(i=>i.id)},null,2));
 if(results.some(r=>r.search!=='off'||r.error)||deleted.some(d=>!d.ok)||left.length)process.exitCode=1;
 process.exit();
}
const rows=[];
for(const z of selected){
 const base='/zones/'+z.id+'/settings/';
 const id='search-for-agents-'+z.id;
 let [s,m]=await Promise.all([read(base+'search_for_agents'),read(base+'content_converter')]);
 const binding={zone_id:z.id,zone_name:z.name,hostname:z.name};
 const matches=i=>{const b=i?.metadata?.search_for_agents;return b?.zone_id===z.id && b?.zone_name===z.name && b?.hostname===z.name;};
 const bound=instances.filter(matches);
 let instance=bound[0]??instances.find(i=>i.id===id);
 let outcome='not changed', jobs=[];
 try {
   if(bound.length>1) throw Error('Multiple bound instances');
   if(z.status!=='active') outcome='skipped: inactive zone';
   else if(action==='enable' && metered){
     if(!instance){
       instance=(await api(instanceBase,'POST',{id,type:'web-crawler',source:'https://'+z.name,source_params:{web_crawler:{parse_type:'discover',discover_options:{source:'all'}}},hybrid_search_enabled:true,metadata:{search_for_agents:binding}})).result;
       outcome='created';
     }
     if(instance.source!=='https://'+z.name || instance.type!=='web-crawler') throw Error('Instance source mismatch');
     if(!matches(instance)){
       if(instance.metadata?.search_for_agents) throw Error('Conflicting instance binding');
       instance=(await api(instanceBase+'/'+instance.id,'PUT',{metadata:{...instance.metadata,search_for_agents:binding}})).result;
       if(!matches(instance)) throw Error('Binding readback mismatch');
       outcome='bound';
     }
     if(s.value==='off'){
       if(s.editable===false) throw Error('Setting not editable');
       await api(base+'search_for_agents','PATCH',{value:'on'});
       s=await read(base+'search_for_agents');
     }
   } else if(action==='enable') outcome='blocked: requires --allow-metered';
   if(instance){
     jobs=(await api(instanceBase+'/'+instance.id+'/jobs')).result;
     if(!Array.isArray(jobs)) throw Error('Unexpected job list format');
     if(!jobs.length && z.status==='active' && action==='enable' && metered){
       await api(instanceBase+'/'+instance.id+'/jobs','POST',{});
       jobs=(await api(instanceBase+'/'+instance.id+'/jobs')).result;
     }
   }
 }catch(e){outcome=e.message;}
 const latest=jobs.slice().sort((a,b)=>String(b.started_at).localeCompare(String(a.started_at)))[0];
 rows.push({zone:z.name,zoneStatus:z.status,search:s.value,editable:s.editable??null,markdown:m.value,instance:instance?.id??null,instanceStatus:instance?.status??null,bound:bound.length<=1&&matches(instance),latestSync:latest?{started:latest.started_at,ended:latest.ended_at,reason:latest.end_reason}:null,outcome,markdownError:m.error||null});
}
console.log(JSON.stringify(rows,null,2));
if(action==='enable'&&rows.some(x=>x.zoneStatus==='active'&&(x.search!=='on'||!x.instance||!x.bound||!x.latestSync)))process.exitCode=1;
