import http from 'node:http';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {test} from 'node:test';
import {makeServer} from '../server.mjs';

const testKey='synthetic-test-telemetry-credential-only';
async function local(t, enabled) {
  const server=makeServer({env:{STAGING_OWNER_ACCESS:testKey,STAGING_TELEMETRY:enabled},now:()=>180000});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  return function request(path,{method='GET',cookie,body}={}) {
    const headers={...cookie&&{cookie},...body&&{'Content-Type':'application/json'}};
    return new Promise((resolve,reject)=>{
      const req=http.request({hostname:'127.0.0.1',port:server.address().port,path,method,headers,agent:false},res=>{
        let text='';res.setEncoding('utf8');res.on('data',chunk=>text+=chunk);res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:JSON.parse(text)}));
      });
      req.on('error',reject);req.end(body?JSON.stringify(body):undefined);
    });
  };
}

async function localCookie(call) {
  const response=await call('/api/owner/session',{method:'POST',body:{accessCode:testKey}});
  assert.equal(response.status,200);
  return response.headers['set-cookie'][0].split(';')[0];
}

test('only a local owner session can read optional counters, with no request attributes',async t=>{
  const call=await local(t,'1');
  assert.equal((await call('/api/owner/telemetry')).status,401);
  const cookie=await localCookie(call);
  assert.equal((await call('/api/owner/draft?tag=ignore_this_test_value')).status,401);
  const res=await call('/api/owner/telemetry',{cookie});
  assert.deepEqual(res.body,{ok:true,metrics:{windowMinutes:5,counters:{completed:2,denied:1,throttled:0,server_errors:0,audit_failures:0},signals:[]}});
  assert.equal(res.headers['cache-control'],'no-store');
  assert.equal((await call('/api/owner/telemetry',{cookie,method:'POST',body:{}})).status,404);
});

test('server telemetry is off by default and nonliteral opt-in does not enable it',async t=>{
  const call=await local(t,'true');
  const cookie=await localCookie(call);
  assert.deepEqual((await call('/api/owner/telemetry',{cookie})).body,{ok:true,metrics:null});
});
