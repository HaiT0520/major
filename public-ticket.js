"use strict";

window.PublicTicket = (() => {
  const workerUrl = new URL("public-ticket-worker.js", document.currentScript.src);
  const local=location.port==="8764" && ["localhost","127.0.0.1","[::1]"].includes(location.hostname);
  let configEndpoint=null, configExpires=0, configPending=null;
  let configFailure=null;
  const cacheKey="major-query-endpoint-v1";
  function safeEndpoint(value) {
    try {const u=new URL(value);return u.protocol==="https:"&&!u.username&&!u.password?u.href:null;} catch {return null;}
  }
  function rememberedEndpoint() {
    try {const c=JSON.parse(localStorage.getItem(cacheKey));return Date.now()-c.time<86400000?safeEndpoint(c.endpoint):null;} catch {return null;}
  }
  function remember(endpoint) {
    try {if(endpoint)localStorage.setItem(cacheKey,JSON.stringify({endpoint,time:Date.now()}));else localStorage.removeItem(cacheKey);} catch {}
  }
  async function json(url,options,timeout,signal) {
    const controller=new AbortController(), abort=()=>controller.abort();
    if(signal?.aborted)throw new DOMException("已取消","AbortError");
    signal?.addEventListener("abort",abort,{once:true});
    const timer=setTimeout(abort,timeout);
    try {
      const response=await fetch(url,{...options,signal:controller.signal});
      if(!response.ok)throw Object.assign(Error("查询服务暂不可用"),{status:response.status});
      return await response.json();
    } finally {clearTimeout(timer);signal?.removeEventListener("abort",abort);}
  }
  function runtime() {
    if(Date.now()<configExpires)return Promise.resolve(configEndpoint);
    if(!configPending){
      configPending=(async()=>{
        configFailure=null;
        for(let attempt=0;attempt<2;attempt++){
          try {
            const config=await json("data/runtime.json",{cache:"no-store",credentials:"omit"},6000);
            const value=safeEndpoint(config.ticketEndpoint);
            remember(value);configFailure=value?null:"disabled";return value;
          } catch {
            const saved=configEndpoint||rememberedEndpoint();
            if(saved)return saved;
          }
        }
        configFailure="config";return null;
      })().then(endpoint=>{
        configEndpoint=endpoint;configExpires=Date.now()+(configFailure==="config"?3000:30000);return endpoint;
      }).finally(()=>{configPending=null;});
    }
    return configPending;
  }
  function endpoint(signal) {
    return new Promise((resolve,reject)=>{
      if(signal?.aborted){reject(new DOMException("已取消","AbortError"));return;}
      const abort=()=>reject(new DOMException("已取消","AbortError"));
      signal?.addEventListener("abort",abort,{once:true});
      runtime().then(value=>{signal?.removeEventListener("abort",abort);resolve(value);});
    });
  }
  function browser(feed,card,signal) {
    return new Promise((resolve, reject) => {
      if(signal?.aborted){reject(new DOMException("已取消","AbortError"));return;}
      const worker = new Worker(workerUrl);
      const finish=(error,result)=>{
        clearTimeout(timer);signal?.removeEventListener("abort",abort);worker.terminate();
        error?reject(error):resolve(result);
      };
      const abort=()=>finish(new DOMException("已取消","AbortError"));
      const timer=setTimeout(()=>finish(new Error("本地样本下载超时，请检查网络后重试")),45000);
      signal?.addEventListener("abort",abort,{once:true});
      worker.onmessage = ({data}) => {
        finish(data.error?new Error(data.error):null,data.result);
      };
      worker.onerror = () => finish(new Error("未能加载该阶段的竞猜计算程序"));
      worker.postMessage({key:feed.key, teams:feed.teams, card,
        settled:feed.kind==="final" || feed.pickem?.kind==="settled"});
    });
  }
  function valid(result,key) {
    const probability=p=>Number.isFinite(p)&&p>=0&&p<=1;
    return result?.snapshotKey===key && probability(result.passProbability) &&
      Number.isFinite(result.expectedHits) && result.expectedHits>=0 && result.expectedHits<=10 &&
      Number.isFinite(result.samples) && result.samples>0 &&
      Array.isArray(result.hitProbabilities) && result.hitProbabilities.length===11 && result.hitProbabilities.every(probability) &&
      Array.isArray(result.interval95) && result.interval95.length===2 && result.interval95.every(probability);
  }
  async function evaluate(feed,card,{signal,onStatus=()=>{}}={}) {
    if(feed.kind==="final" || feed.pickem?.kind==="settled"){
      onStatus("settled");
      return {...await browser(feed,card,signal),computation:"settled",approximate:false};
    }
    onStatus("server");
    const target=local?new URL("api/ticket",location.href).href:await endpoint(signal);
    let fallbackReason=configFailure || "network";
    if(signal?.aborted)throw new DOMException("已取消","AbortError");
    if(target){
      try {
        const result=await json(target,{method:"POST",credentials:"omit",headers:{"Content-Type":"application/json"},
          body:JSON.stringify({snapshot:feed.key,card})},12000,signal);
        if(!valid(result,feed.key))throw Object.assign(Error("查询结果与当前数据不同步"),{status:409});
        return {...result,computation:"server",approximate:false};
      } catch (error) {
        fallbackReason=error.status===409?"stale":error.status===429?"busy":error.status?"service":error.name==="AbortError"?"timeout":"network";
        // A quick tunnel can move while this tab remains open. Re-resolve once
        // before falling back, and only retry when the address actually changed.
        if(!local && !signal?.aborted){
          configExpires=0;
          const fresh=await endpoint(signal);
          if(fresh && fresh!==target){
            try {
              const result=await json(fresh,{method:"POST",credentials:"omit",headers:{"Content-Type":"application/json"},
                body:JSON.stringify({snapshot:feed.key,card})},12000,signal);
              if(valid(result,feed.key))return {...result,computation:"server",approximate:false};
            } catch {}
          }
        }
      }
    }
    if(signal?.aborted)throw new DOMException("已取消","AbortError");
    onStatus("browser");
    const result=await browser(feed,card,signal);
    return {...result,computation:"browser",approximate:true,fallbackReason};
  }
  if(!local)void runtime();
  return {evaluate};
})();
