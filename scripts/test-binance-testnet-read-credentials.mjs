// Actual credential loader/decrypter, synthetic rows only; no venue/network.
import test from 'node:test';import assert from 'node:assert/strict';
import{registerHooks}from'node:module';import{existsSync}from'node:fs';
registerHooks({resolve(s,c,n){if(s.startsWith('.')&&c.parentURL){const u=new URL(s+'.ts',c.parentURL);if(u.protocol==='file:'&&existsSync(u))return n(u.href,c)}return n(s,c)}});
const{loadBinanceCreds,loadFuturesCreds}=await import('../src/lib/exchanges/loadCreds.ts');
const{encryptSecret}=await import('../src/lib/exchanges/crypto.ts');
const old=process.env.EXCHANGE_ENCRYPTION_KEY;process.env.EXCHANGE_ENCRYPTION_KEY='ab'.repeat(32);
test.after(()=>{if(old===undefined)delete process.env.EXCHANGE_ENCRYPTION_KEY;else process.env.EXCHANGE_ENCRYPTION_KEY=old});
function fixture(change={}){
 const row={id:'connection',user_id:'owner',exchange_id:'binance',is_testnet:true,has_withdrawal:false,api_key:'fixture-key',api_secret_enc:encryptSecret('fixture-secret'),...change};let returned=0;const filters=[];
 const sb={from(table){assert.equal(table,'exchange_connections');return{select(){return this},eq(k,v){filters.push([k,v]);return this},async maybeSingle(){const data=filters.every(([k,v])=>row[k]===v)?row:null;if(data)returned++;return{data,error:null}}}}};
 return{sb,filters,returned:()=>returned};
}
test('TESTNET-only read narrows owner/environment/venue before returning credentials',async()=>{const f=fixture(),r=await loadBinanceCreds(f.sb,'owner','connection',{testnetOnly:true});assert.equal(r.ok,true);assert.equal(r.secret,'fixture-secret');assert.equal(r.isTestnetRaw,true);assert.deepEqual(f.filters,[['id','connection'],['user_id','owner'],['is_testnet',true],['exchange_id','binance']]);});
for(const[name,change]of [['LIVE',{is_testnet:false}],['unknown environment',{is_testnet:null}],['truthy raw string',{is_testnet:'true'}],['Gate',{exchange_id:'gate'}],['foreign owner',{user_id:'other'}],['foreign connection',{id:'other'}]])test('narrowed reader obtains no credential row: '+name,async()=>{const f=fixture(change),r=await loadBinanceCreds(f.sb,'owner','connection',{testnetOnly:true});assert.equal(r.ok,false);assert.equal(f.returned(),0);assert.equal(r.key,undefined);assert.equal(r.secret,undefined);});
test('default futures loader retains existing LIVE behavior on synthetic data',async()=>{const f=fixture({is_testnet:false}),r=await loadFuturesCreds(f.sb,'owner','connection');assert.equal(r.ok,true);assert.equal(r.testnet,false);assert.deepEqual(f.filters,[['id','connection'],['user_id','owner']]);});
test('default futures loader retains existing Gate behavior on synthetic data',async()=>{const f=fixture({exchange_id:'gate'}),r=await loadFuturesCreds(f.sb,'owner','connection');assert.equal(r.ok,true);assert.equal(r.exchange,'gate');assert.deepEqual(f.filters,[['id','connection'],['user_id','owner']]);});
test('withdrawal flag blocks before decrypting malformed fixture ciphertext',async()=>{const f=fixture({has_withdrawal:true,api_secret_enc:'malformed'}),r=await loadBinanceCreds(f.sb,'owner','connection',{testnetOnly:true});assert.equal(r.ok,false);assert.equal(r.error,'withdrawal_key_blocked');});
