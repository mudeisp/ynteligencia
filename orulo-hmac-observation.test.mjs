import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { verifyObservation, observe, runObserved } from './api/orulo-webhook.js';

const key = 'local-test-key', now = 1798430400000;
const raw = Buffer.from(' { "name": "BUILDING_UPDATE", "properties": {"building_id": 943406812, "status":"active"} }\n');
const body = JSON.parse(raw);
const ts = String(now/1000);
const eventId = '00000000-0000-4000-8000-000000000001';
function headers(bytes=raw, timestamp=ts) { return {
  'x-orulo-timestamp': timestamp, 'x-orulo-signature': 'v1='+createHmac('sha256',key).update(timestamp+'.').update(bytes).digest('hex'),
  'x-orulo-event-id': eventId
}; }
const base = {raw, headers:headers(), body, now, key};
const verify = overrides => verifyObservation({...base,...overrides});

test('valid exact bytes; no raw body, signature or secret in log',()=>{
  assert.deepEqual(verify({}),{state:'verified',eventId,buildingId:'943406812',status:'active'});
});
test('tampering, absent, duplicate, stale and wrong key are not verified',()=>{
  for (const args of [
    {raw:Buffer.concat([raw,Buffer.from(' ')])}, {headers:{}}, {headers:{...headers(),'x-orulo-signature':[headers()['x-orulo-signature']]}},
    {headers:headers(raw,String(now/1000-301))}, {key:'wrong'},
  ]) assert.equal(verify(args).state,'signature_invalid_or_missing');
});
test('missing key; raw unavailable; parsed mismatch; wrong scope',()=>{
  assert.equal(verify({key:''}).state,'key_missing');
  assert.equal(verify({raw:null}).state,'raw_unavailable');
  assert.equal(verify({raw:Buffer.alloc(65537)}).state,'raw_unavailable');
  assert.equal(verify({body:{}}).state,'body_mismatch');
  const other=Buffer.from('{"name":"OTHER","properties":{"building_id":1,"status":"active"}}');
  assert.equal(verify({raw:other,headers:headers(other),body:JSON.parse(other)}).state,'out_of_scope');
});
test('Vercel helper-style replayed raw stream; old body parser preserved',async()=>{
  const req=new PassThrough();
  req.method='POST';req.headers=headers();
  Object.defineProperty(req,'body',{configurable:true,get:()=>body});
  const result=observe(req,{now,key});
  req.end(raw);
  assert.equal((await result).state,'verified');
  assert.equal(req.body,body);
});
test('observer error, missing headers, logging errors cannot block or duplicate core',async()=>{
  for(const options of [
    {key,now,capture:()=>{throw Error('test')},log:()=>{}},
    {key,now,capture:async()=>raw,log:()=>{throw Error('log')}},
    {key:'',now,log:()=>{}}
  ]) {
    let calls=0;const req={method:'POST',headers:headers(),body},res={};
    assert.equal(await runObserved(req,res,(a,b)=>{calls++;assert.equal(a,req);assert.equal(b,res);assert.equal(a.body,body);return 200},options),200);
    assert.equal(calls,1);
  }
});
test('GET bypasses observation; legacy errors propagate unchanged',async()=>{
  const req={method:'GET'},res={};const err=new Error('legacy');
  await assert.rejects(runObserved(req,res,()=>{throw err},{log:()=>assert.fail('no log')}),error=>error===err);
});
test('missing raw stream times out and legacy still runs',async()=>{
  const req=new PassThrough();req.method='POST';req.headers=headers();req.body=body;
  let observation;
  const result=await runObserved(req,{},()=>200,{key,now,log:(label,json)=>{observation=JSON.parse(json)}});
  assert.equal(result,200);assert.equal(observation.state,'raw_unavailable');req.destroy();
});
