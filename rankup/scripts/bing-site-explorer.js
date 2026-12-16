window.__done=false;window.__prog=0;window.__res=null;(async()=>{
 try{
 const site=window.__site; const filters=window.__filters||[0];
 const res={};
 const host=new URL(site).hostname+"/";
 for(const f of filters){
  const urls=[]; const seen=new Set();
  async function walk(fo,depth){
   const key=fo.ParentFolderPath+"|"+fo.FolderName;
   if(depth>8||seen.has(key))return; seen.add(key);
   window.__prog++; let page=1;
   while(true){
    const r=await window.__call("siteexplorer/urls",{FilterBy:f,Folder:fo.FolderName,ParentFolderPath:fo.ParentFolderPath,SortBy:2,SiteUrl:site,Pagination:{PageNum:page,PageSize:200}});
    if(!r||!r.Urls)break;
    for(const u of r.Urls)urls.push({p:u.UrlPath,h:u.HttpCode,s:u.CrawlStatus,c:u.LastCrawlDate,d:u.DiscoveredDate,i:u.ImpressionCount,k:u.ClickCount});
    if(r.IsLastPage||!r.Urls.length)break; page++; if(page>40)break;
   }
   if(fo.ContainsSubFolders===false)return;
   let fp=1;
   while(true){
    const fr=await window.__call("siteexplorer/folders",{FilterBy:f,ParentFolderPath:fo.ParentFolderPath,SiteUrl:site,Folder:fo.FolderName,SortBy:2,ParentHirarchy:fo.Hirarchy,Pagination:{PageNum:fp,PageSize:100}});
    if(!fr||!fr.Folders)break;
    for(const sf of fr.Folders) await walk(sf,depth+1);
    if(fr.IsLastPage||!fr.Folders.length)break; fp++; if(fp>20)break;
   }
  }
  // root folders
  const rf=await window.__call("siteexplorer/folders",{FilterBy:f,ParentFolderPath:"",SiteUrl:site,Folder:"",SortBy:2,Pagination:{PageNum:1,PageSize:200}});
  if(rf&&rf.Folders) for(const fo of rf.Folders) await walk(fo,0);
  res[f]=urls;
 }
 window.__res=JSON.stringify(res);
 }catch(e){window.__res=JSON.stringify({error:String(e)})}
 window.__done=true;
})();
'started'
