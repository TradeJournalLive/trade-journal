const test=require('node:test');
const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const fs=require('node:fs');
const path=require('node:path');
const Module=require('node:module');
const ts=require('typescript');

test('only a configured worker can read the one bound non-trading session',async()=>{
  const filename=path.join(__dirname,'../app/api/algo/rsi-kernal/session/route.ts');
  const mod=new Module(filename,module);
  const names=['RSI_FYERS_WORKER_KEY_SHA256','RSI_FYERS_ACCOUNT_ID','RSI_FYERS_MARKET_DATA_APP_ID'];
  const prior=names.map(k=>process.env[k]);
  const account='11111111-2222-3333-4444-555555555555',key='ab'.repeat(32);
  let lookups=0,appId='TESTAPP-100';
  mod.require=id=>{
    if(id==='next/server')return {NextResponse:Response};
    if(id.endsWith('/accountConnections'))return {readAccountConnection:async(user,kind)=>{
      assert.equal(user,account);assert.equal(kind,'fyers');lookups++;return 'test-device';
    }};
    if(id.endsWith('/fyersConnection'))return {readFyers:async device=>{
      assert.equal(device,'test-device');return {appId,accessToken:'fixture-token',secret:'must-not-escape'};
    }};
    return require(id);
  };
  mod._compile(ts.transpileModule(fs.readFileSync(filename,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,filename);
  const request=value=>new Request('https://panel.example/api/algo/rsi-kernal/session',{method:'POST',headers:value?{authorization:'Bearer '+value}:{}});
  try{
    names.forEach(k=>delete process.env[k]);
    assert.equal((await mod.exports.POST(request(key))).status,404);
    [createHash('sha256').update(key).digest('hex'),account,'TESTAPP-100'].forEach((v,i)=>{process.env[names[i]]=v;});
    assert.equal((await mod.exports.POST(request('cd'.repeat(32)))).status,401);
    assert.equal(lookups,0);
    appId='OTHERAPP-100';
    assert.equal((await mod.exports.POST(request(key))).status,409);
    appId='TESTAPP-200';
    assert.equal((await mod.exports.POST(request(key))).status,409);
    appId='TESTAPP-100';
    const response=await mod.exports.POST(request(key));
    assert.equal(response.status,200);
    assert.equal(response.headers.get('cache-control'),'private, no-store');
    assert.deepEqual(await response.json(),{appId,accessToken:'fixture-token'});
  }finally{
    names.forEach((k,i)=>{if(prior[i]===undefined)delete process.env[k];else process.env[k]=prior[i];});
  }
});
