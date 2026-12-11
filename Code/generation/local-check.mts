import { MongoNetworkError } from 'mongodb';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { database, enqueue, submitOnce, checkUpstream, callbackServer, notifyWorker, recoverPending,
  recoverAfterDatabaseFailure, type Call, type Task } from './service.mts';

const {mongo,tasks:production}=database(true);
const store=mongo.db(production.dbName).collection<Task>('check_'+randomUUID());
const input='https://cdn.example.org/test.webp';
const secret=randomUUID();
const creates=new Map<string,number>();
let checks=0;
const queued:Call=async(name,args)=>{
  assert.equal(name,'create_wallpaper_final');
  creates.set(args.taskId,(creates.get(args.taskId)||0)+1);
  return {taskId:args.taskId,status:'queued'};
};
const jobs:Promise<void>[]=[];
const app=callbackServer(store,secret,undefined,id=>jobs.push(submitOnce(store,id,queued)));
const base=await app.listen({host:'127.0.0.1',port:0});
delete process.env.APOLLO_CALLBACK_TLS_CERT;
process.env.APOLLO_GENERATION_PORT=new URL(base).port;
process.env.APOLLO_ESPERANTA_WEBHOOK_SECRET=secret;
async function post(id:string, version:number,status:string,key:string=secret) {
  const body=JSON.stringify({version,task:{taskId:id,status,outputs:[]}});
  const timestamp=String(Math.floor(Date.now()/1000));
  const signature=createHmac('sha256',key).update(timestamp+'.'+body).digest('hex');
  return (await fetch(base+'/webhooks/esperanta',{method:'POST',body,headers:{
    'content-type':'application/json','x-esperanta-timestamp':timestamp,'x-esperanta-signature':'sha256='+signature
  }})).status;
}
const create=()=>enqueue(store,input,'wallpaper_enhance');
try {
  const id=await create();
  assert.deepEqual(await Promise.all([notifyWorker(id),notifyWorker(id)]),[true,true]);
  await Promise.all(jobs);
  assert.equal(creates.get(id),1);
  assert.equal((await store.findOne({_id:id}))?.snapshot?.status,'queued');
  assert.equal(await post(id,9,'failed','wrong'),401);
  assert.equal(await post(id,2,'succeeded'),204);
  assert.equal(await post(id,2,'succeeded'),204);
  assert.equal(await post(id,1,'running'),204);

  const unknown=await create();
  await submitOnce(store,unknown,async(name,args)=>{await queued(name,args);throw Error('模拟超时');});
  assert.equal((await store.findOne({_id:unknown}))?.submission,'unknown');
  const pending=await create();
  const legacy=randomUUID();
  await store.insertOne({_id:legacy,done:false,version:0,created:new Date(),imageUrl:input,strategy:'old'});
  const crashed=await create();
  await store.updateOne({_id:crashed},{$set:{submission:'unknown'}});
  await recoverPending(store,queued);
  await recoverPending(store,queued);
  assert.equal(creates.get(unknown),1);
  assert.equal(creates.get(pending),1);
  assert(!creates.has(legacy) && !creates.has(crashed));
  await checkUpstream(store,unknown,async(name,args)=>{
    assert.equal(name,'get_task_status');assert.equal(args.taskId,unknown);checks++;
    assert.equal(await post(unknown,3,'succeeded'),204);
    return {taskId:unknown,status:'running'};
  });
  assert.equal((await store.findOne({_id:unknown}))?.snapshot?.status,'succeeded');
  const denied=await create();
  await submitOnce(store,denied,async()=>({error:{code:'INVALID_STRATEGY',message:'策略无效'}}));
  assert.equal((await store.findOne({_id:denied}))?.submission,'rejected');
  const late=await create();
  await submitOnce(store,late,async(name,args)=>{
    assert.equal(await post(late,1,'succeeded'),204);
    return queued(name,args);
  });
  assert.equal((await store.findOne({_id:late}))?.snapshot?.status,'succeeded');
  let attempts=0;
  await recoverAfterDatabaseFailure(async()=>{
    if (++attempts===1) throw new MongoNetworkError('模拟数据库暂不可用');
    await recoverPending(store,queued);
  },new AbortController().signal);
  assert.equal(attempts,2);
  assert.equal(checks,1);
  assert([...creates.values()].every(count=>count===1));
  const failedWrite=await create();
  const update=store.updateOne.bind(store);
  store.updateOne=async()=>{throw new MongoNetworkError('模拟回执写入失败');};
  try {
    await assert.rejects(submitOnce(store,failedWrite,queued),MongoNetworkError);
    const failure=await post(failedWrite,1,'succeeded');
    assert(failure>=500 && failure<=599);
  } finally {store.updateOne=update;}
  await recoverPending(store,queued);
  assert.equal(creates.get(failedWrite),1);
  assert.equal(await post(failedWrite,1,'succeeded'),204);
  let idleCommands=0;
  mongo.on('commandStarted',()=>idleCommands++);
  const wakeCount=jobs.length;
  await pause(1200);
  assert.equal(jobs.length,wakeCount);
  assert.equal(idleCommands,0);
  console.log('通过：事件通知、并发去重、离线恢复、旧任务、提交超时、明确拒绝、签名、回调乱序及竞态、显式单次查单、数据库恢复');
} finally {
  await app.close();
  try { await store.drop(); } finally {await mongo.close();}
}
