import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {request as httpRequest} from 'node:http';
import {request as httpsRequest} from 'node:https';
import {setTimeout as delay} from 'node:timers/promises';
import Fastify, {type FastifyInstance, type RawServerBase} from 'fastify';
import { MongoClient, MongoError, MongoNetworkError, MongoServerSelectionError, type Collection } from 'mongodb';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

export interface Snapshot { taskId: string; status: string; outputs?: unknown[]; errors?: unknown[] }
export interface Task {
  _id: string; imageUrl: string; strategy: string; created: Date; due?: Date;
  submission?: 'pending' | 'unknown' | 'accepted' | 'rejected';
  checked?: {at:Date; result:Record<string,unknown>};
  version: number; done: boolean; snapshot?: Snapshot; lease?: string; error?: string;
}
type Store = Collection<Task>;
export type Call = (name: string, args: Record<string, string>) => Promise<Record<string, unknown>>;
const terminal = new Set(['succeeded','partial_success','failed','rejected']);

export function database(monitorCommands = false) {
  const password = process.env.MONGODB_PASSWORD;
  if (!password) throw new Error('缺少 MONGODB_PASSWORD');
  const mongo = new MongoClient('mongodb://127.0.0.1:' + (process.env.MONGODB_PORT || '27017'), {
    monitorCommands, auth: { username: 'apollo', password }, authSource: 'admin', serverSelectionTimeoutMS: 5000
  });
  return { mongo, tasks: mongo.db('apollo').collection<Task>('generation_tasks') };
}

export async function enqueue(tasks: Store, imageUrl: string, strategy: string) {
  if (new URL(imageUrl).protocol !== 'https:' || !strategy?.trim()) throw new Error('需要 HTTPS 参考图和策略');
  const id = randomUUID();
  await tasks.insertOne({ _id: id, imageUrl, strategy, created: new Date(), submission: 'pending', done: false, version: 0 });
  return id;
}

function asSnapshot(value: unknown): Snapshot | undefined {
  if (!value || typeof value !== 'object' || !('taskId' in value) || typeof value.taskId !== 'string'
      || !('status' in value) || typeof value.status !== 'string') return;
  return value as Snapshot;
}

export function callbackServer(tasks: Store, secret: string, tls?: { cert: Buffer; key: Buffer }, wake?: (id:string)=>void) {
  if (!secret) throw new Error('缺少 Webhook 签名密钥');
  if (tls) return registerCallback(Fastify({ https: tls }), tasks, secret, wake);
  return registerCallback(Fastify(), tasks, secret, wake);
}

function registerCallback<S extends RawServerBase>(app: FastifyInstance<S>, tasks: Store, secret: string, wake?: (id:string)=>void) {
  if (wake) registerWake(app,secret,wake);
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
  app.post('/webhooks/esperanta', async (req, reply) => {
    const timestamp = req.headers['x-esperanta-timestamp'];
    const signature = req.headers['x-esperanta-signature'];
    if (typeof timestamp !== 'string' || !/^\d+$/.test(timestamp) || Math.abs(Date.now()/1000 - Number(timestamp)) > 300 ||
        typeof signature !== 'string' || !/^sha256=[a-f0-9]{64}$/.test(signature)) return reply.code(401).send();
    const raw = req.body as Buffer;
    const digest = createHmac('sha256', secret).update(timestamp + '.').update(raw).digest();
    if (!timingSafeEqual(digest, Buffer.from(signature.slice(7), 'hex'))) return reply.code(401).send();
    let event;
    try { event = JSON.parse(raw.toString()); } catch { return reply.code(400).send(); }
    const snapshot = asSnapshot(event?.task);
    if (!snapshot || !Number.isSafeInteger(event.version) || event.version < 1) return reply.code(400).send();
    const result = await tasks.updateOne({ _id: snapshot.taskId, version: { $lt: event.version },
      ...(terminal.has(snapshot.status) ? {} : { done: false }) }, {
      $set: { version: event.version, snapshot, done: terminal.has(snapshot.status), submission: 'accepted' },
      $unset: { lease: '', error: '' }
    });
    if (!result.matchedCount && !await tasks.findOne({ _id: snapshot.taskId }, { projection: { _id: 1 } })) return reply.code(404).send();
    return reply.code(204).send();
  });
  return app;
}

function errorMessage(error: unknown) {
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object' && 'code' in error)
    return [error.code, 'message' in error && error.message].filter(Boolean).join(' · ');
  return '上游响应异常';
}

export async function submitOnce(tasks: Store, id: string, call: Call) {
  const task = await tasks.findOneAndUpdate({_id:id, submission:'pending',done:false}, {
    $set:{submission:'unknown'}
  }, {returnDocument:'after'});
  if (!task) return;
  // Persist intent before network I/O. Unknown outcomes must never be dispatched again.
  const filter = {_id:id, submission:'unknown' as const, version:task.version};
  let result;
  try {
    result = await call('create_wallpaper_final',{taskId:id,imageUrl:task.imageUrl,strategy:task.strategy});
  } catch (error) {
    const authFailure = error instanceof MissingTokenError ||
      (typeof error === 'object' && error !== null && 'code' in error && [401,403].includes(Number(error.code)));
    await tasks.updateOne(filter,{$set:{error:errorMessage(error),submission:authFailure?'rejected':'unknown'}});

    return;
  }
  const snapshot = asSnapshot(result);
  if (snapshot?.taskId === id) {
    await tasks.updateOne(filter,{$set:{snapshot,submission:'accepted',done:terminal.has(snapshot.status)}});
    return;
  }
  const reason = result.error;
  const rejected = reason && typeof reason === 'object' && 'code' in reason &&
    ['INVALID_ARGUMENT','INVALID_STRATEGY','TASK_ID_CONFLICT','UNAUTHORIZED','FORBIDDEN'].includes(String(reason.code));
  await tasks.updateOne(filter,{$set:{submission:rejected?'rejected':'unknown',error:errorMessage(reason)}});
}

export async function checkUpstream(tasks: Store,id: string,call: Call) {
  if (!await tasks.findOne({_id:id},{projection:{_id:1}})) throw new Error('本地任务不存在');
  let result;
  try { result = await call('get_task_status',{taskId:id}); }
  catch (e) { result = {error:errorMessage(e)}; }
  if (!result.error && asSnapshot(result)?.taskId !== id) result = {error:'回执任务号不匹配'};
  const checked = {at:new Date(),result};
  // A manual observation never overwrites the authoritative webhook snapshot.
  await tasks.updateOne({_id:id},{$set:{checked}});
  return checked;
}

export async function recoverPending(tasks: Store,call: Call) {
  for await (const task of tasks.find({submission:'pending',done:false},{projection:{_id:1}}))
    await submitOnce(tasks,task._id,call);
}

// Retry only an interrupted local database operation; no timer is scheduled when idle.
export async function recoverAfterDatabaseFailure(action:()=>Promise<void>,signal:AbortSignal) {
  let wait = 1000;
  while (!signal.aborted) {
    try { await action(); return; }
    catch (e) {
      console.error('本地任务操作失败：',errorMessage(e));
      const transient = e instanceof MongoNetworkError || e instanceof MongoServerSelectionError ||
        (e instanceof MongoError && (e.hasErrorLabel('RetryableWriteError') || e.hasErrorLabel('ResetPool')));
      if (!transient) return;
      await delay(wait,undefined,{signal}).catch(()=>{});
      wait = Math.min(wait*2,30000);
    }
  }
}

const wakePath = '/internal/generation/';
function wakeSignature(id:string,secret:string) {
  return createHmac('sha256',secret).update('apollo:wake:'+id).digest();
}

export function registerWake<S extends RawServerBase>(app:FastifyInstance<S>,secret:string,wake:(id:string)=>void) {
  app.post(wakePath+':id', async (req,reply)=>{
    const {id}=req.params as {id:string};
    const signature=req.headers['x-apollo-wake'];
    if (!/^[a-f0-9-]{36}$/.test(id) || typeof signature!=='string' || !/^[a-f0-9]{64}$/.test(signature) ||
      !timingSafeEqual(wakeSignature(id,secret),Buffer.from(signature,'hex'))) return reply.code(403).send();
    wake(id);
    return reply.code(202).send();
  });
}

export async function notifyWorker(id:string) {
  const secret=process.env.APOLLO_ESPERANTA_WEBHOOK_SECRET;
  if (!secret) return false;
  const cert=process.env.APOLLO_CALLBACK_TLS_CERT;
  const ca=cert && (process.env.APOLLO_CALLBACK_TLS_CA || new URL('../../.runtime/callback-tls/ca.pem',import.meta.url));
  return new Promise<boolean>(resolve=>{
    const request=cert?httpsRequest:httpRequest;
    const req=request({hostname:'127.0.0.1',port:Number(process.env.APOLLO_GENERATION_PORT||4317),
      method:'POST',path:wakePath+id,headers:{'x-apollo-wake':wakeSignature(id,secret).toString('hex')},
      ...(ca?{ca:readFileSync(ca)}:{})},res=>{res.resume();resolve(res.statusCode===202);});
    req.setTimeout(3000,()=>req.destroy());
    req.on('error',()=>resolve(false));
    req.end();
  }).catch(()=>false);
}

class MissingTokenError extends Error {}

export async function withMcp<T>(run: (call: Call) => Promise<T>) {
  const token = process.env.APOLLO_ESPERANTA_TOKEN;
  if (!token) throw new MissingTokenError('缺少生图 MCP Token');
  const config = JSON.parse(readFileSync(new URL('../../.pi/mcp.json', import.meta.url), 'utf8'));
  const client = new Client({name:'apollo-generation',version:'1'});
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(config.mcpServers.esperanta.url), {
      requestInit: { headers: { Authorization: 'Bearer ' + token } }
    }));
    return await run(async (name,args) => {
      const result = await client.callTool({name,arguments:args});
      if (!result.structuredContent) throw new Error('Esperanta 未返回结构化结果');
      return result.structuredContent as Record<string,unknown>;
    });
  } finally { await client.close(); }
}

