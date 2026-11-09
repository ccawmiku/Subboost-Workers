const { Miniflare, convertV4MiniflareOptions } = require('miniflare');
const { SignJWT } = require('jose');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
// Uses a fresh in-memory Workers runtime and D1 database. No remote resources or real credentials.
process.chdir(path.resolve(__dirname, '../..'));
(async () => {
 const bindings = { JWT_SECRET: randomBytes(40).toString('hex'), ENCRYPTION_KEY: randomBytes(40).toString('hex'), AUTH_PEPPER: randomBytes(40).toString('hex'), APP_URL:'http://127.0.0.1:8787', NODE_ENV:'production' };
 const mf = new Miniflare(convertV4MiniflareOptions({name:"api-check",modulesRoot:path.resolve('local/dist/server'),modules:[{type:'ESModule',path:path.resolve('local/dist/server/index.js')},...fs.readdirSync('local/dist/server',{recursive:true}).filter(file=>/\.m?js$/.test(file)&&file!=='index.js').map(file=>({type:'ESModule',path:path.resolve('local/dist/server',file)}))],compatibilityDate:'2026-09-26',compatibilityFlags:['nodejs_compat'],d1Databases:{DB:'api-check'},queueProducers:{YAML_QUEUE:'jobs'},queueConsumers:{jobs:{maxBatchSize:1}},bindings}));
 try {
  const db=await mf.getD1Database('DB');
  for(const file of fs.readdirSync('local/cloudflare/migrations').filter(f=>f.endsWith('.sql')).sort()) {
   const sql=fs.readFileSync(path.join('local/cloudflare/migrations',file),'utf8').replace(/^\s*--.*$/gm,'');
   for(const statement of sql.split(';').map(s=>s.trim()).filter(Boolean)) await db.prepare(statement).run();
  }
  await db.prepare('INSERT INTO LocalAdmin (id,username,passwordHash,updatedAt,authVersion) VALUES (?,?,?,?,0)').bind('runtime-admin','runtime','test-only-password-hash',new Date().toISOString()).run();
  const session=await new SignJWT({username:'runtime',authVersion:0}).setProtectedHeader({alg:'HS256'}).setIssuer('subboost-local').setSubject('runtime-admin').setIssuedAt().setExpirationTime('1h').sign(new TextEncoder().encode(bindings.JWT_SECRET));
  const cookie={Cookie:`subboost_local_session=${session}`};
  async function call(url,method='GET',data,headers={}) {
   const response=await mf.dispatchFetch('http://127.0.0.1:8787'+url,{method,headers:{'Content-Type':'application/json',...headers},...(data===undefined?{}:{body:JSON.stringify(data)})});
   const text=await response.text(); let body;try{body=JSON.parse(text)}catch{body=text}
   return {status:response.status,body,headers:response.headers};
  }
  const keyResult=await call('/api/settings/api-keys','POST',{name:'runtime AI',permission:'write',expiresInDays:7},cookie);
  assert.equal(keyResult.status,201,JSON.stringify(keyResult.body));
  const auth={Authorization:`Bearer ${keyResult.body.key}`};
  const created=await call('/api/subscriptions','POST',{name:'Runtime subscription',nodes:[{name:'Entry',type:'ss',server:'entry.example.test',port:443,cipher:'aes-128-gcm',password:'test-only'},{name:'VPS',type:'ss',server:'vps.example.test',port:443,cipher:'aes-128-gcm',password:'test-only'}],config:{enabledGroups:['final'],dialerProxyGroups:[{id:'relay',name:'Relay',type:'select',preserveDirect:true,relayNodes:['Entry'],targetNodes:['VPS']}],proxyGroupAdvanced:{final:{groupType:'fallback',testInterval:30,excludedMembers:[{kind:'node',name:'Entry'}],extraMembers:[{kind:'dialer',id:'relay'}],memberOrder:[{kind:'node',name:'VPS'},{kind:'dialer',id:'relay'}]}}}},cookie);
  assert.equal(created.status,201,JSON.stringify(created.body));
  const url='/api/subscriptions/'+created.body.subscription.id;
  assert.equal((await call('/api/subscriptions','GET',undefined,auth)).status,200);
  assert.equal((await call('/api/subscriptions/schema','GET',undefined,auth)).body.openapi,'3.1.0');
  const read=await call(url,'GET',undefined,auth);
  assert.equal(read.status,200,JSON.stringify(read.body));
  const etag=read.headers.get('etag');assert.ok(etag);
  const modified={...read.body.subscription.config,proxyGroupAdvanced:{...read.body.subscription.config.proxyGroupAdvanced,final:{...read.body.subscription.config.proxyGroupAdvanced.final,testInterval:60}}};
  const saved=await call(url,'PUT',{config:modified},{...auth,'If-Match':etag});
  assert.equal(saved.status,200,JSON.stringify(saved.body));
  const browser=await call(url,'GET',undefined,cookie);
  assert.equal(browser.body.subscription.config.proxyGroupAdvanced.final.testInterval,60);
  assert.equal(browser.body.subscription.config.dialerProxyGroups[0].preserveDirect,true);
  assert.equal((await call(url,'PUT',{name:'stale'},{...auth,'If-Match':etag})).status,409);
  assert.equal((await call(url,'PUT',{name:'missing-version'},auth)).status,428);
  assert.equal((await call(url,'DELETE',undefined,auth)).status,401);
  assert.equal((await call('/api/settings/api-keys','POST',{name:'escalation'},auth)).status,401);
  const latest=await call(url,'GET',undefined,auth);
  const broken={...modified,dialerProxyGroups:[{...modified.dialerProxyGroups[0],relayNodes:['🐟 漏网之鱼']}]};
  assert.equal((await call(url,'PUT',{config:broken},{...auth,'If-Match':latest.headers.get('etag')})).status,400);
  assert.equal((await call(url,'GET',undefined,cookie)).body.subscription.config.proxyGroupAdvanced.final.testInterval,60);
  const ro=await call('/api/settings/api-keys','POST',{name:'readonly',permission:'read',expiresInDays:7},cookie);
  const roAuth={Authorization:`Bearer ${ro.body.key}`};
  assert.equal((await call(url,'GET',undefined,roAuth)).status,200);
  assert.equal((await call(url,'PUT',{name:'not allowed'},{...roAuth,'If-Match':latest.headers.get('etag')})).status,403);
  const revoked=await call('/api/settings/api-keys/'+keyResult.body.metadata.id,'DELETE',undefined,cookie);
  assert.equal(revoked.status,200);
  assert.equal((await call(url,'GET',undefined,auth)).status,401);
  const listed=await call('/api/settings/api-keys','GET',undefined,cookie);
  assert.equal(JSON.stringify(listed.body).includes(ro.body.key),false);
  const storage=await db.prepare('SELECT keyHash,prefix FROM SubscriptionApiKey').all();
  assert.equal(JSON.stringify(storage.results).includes(ro.body.key),false);
  console.log('PASS: local D1 migrations, key lifecycle, shared frontend/API save, ETag conflict, invalid-cycle rejection, scope restrictions and revocation');
 } finally {await mf.dispose();}
})().catch(error=>{console.error(error);process.exitCode=1});
