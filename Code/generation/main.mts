import { readFileSync } from 'node:fs';
import { database, callbackServer, enqueue, notifyWorker, submitOnce, recoverPending, recoverAfterDatabaseFailure, checkUpstream, withMcp, type Call } from './service.mts';
const remote: Call = (name,args)=>withMcp(call=>call(name,args));
const [command, imageUrl, strategy] = process.argv.slice(2);
if (command === 'strategies') {
  const result = await withMcp(call => call('list_wallpaper_strategies', {}));
  if (!Array.isArray(result.strategies)) throw new Error('无法读取 Esperanta 策略列表，请检查 MCP 地址、Token 和账号绑定');
  const strategies = result.strategies.map((item: unknown) => {
    if (!item || typeof item !== 'object' || !('id' in item) || typeof item.id !== 'string' || !item.id.trim()) throw new Error('Esperanta 返回无效策略 ID');
    return {id: item.id, name: 'name' in item && typeof item.name === 'string' ? item.name : item.id,
      description: 'description' in item && typeof item.description === 'string' ? item.description : ''};
  });
  console.log(JSON.stringify(strategies));
} else await handleTaskCommand();

async function handleTaskCommand() {
  const {mongo,tasks} = database();
  try {
    if (command === 'enqueue') {
      const id=await enqueue(tasks,imageUrl,strategy);
      console.log(id + (await notifyWorker(id) ? ' · 已通知 Worker' : ' · 已入库，Worker 未确认通知；待启动恢复'));
    } else if (command === 'check') console.log(JSON.stringify(await checkUpstream(tasks,imageUrl,remote),null,2));
    else if (command === 'list') console.log(JSON.stringify(await tasks.find().sort({created:-1}).limit(20).toArray(),null,2));
    else if (command === 'serve') {

      const cert = process.env.APOLLO_CALLBACK_TLS_CERT;
      const key = process.env.APOLLO_CALLBACK_TLS_KEY;
      if (Boolean(cert) !== Boolean(key)) throw new Error('TLS 证书和私钥必须同时配置');
      const tls = cert && key ? { cert: readFileSync(cert), key: readFileSync(key) } : undefined;

      const controller = new AbortController();
      const active=new Set<Promise<void>>();
      function start(action:()=>Promise<void>) {
        const job=recoverAfterDatabaseFailure(action,controller.signal);
        active.add(job);
        void job.finally(()=>active.delete(job));
      }
      const app=callbackServer(tasks, process.env.APOLLO_ESPERANTA_WEBHOOK_SECRET || '',tls,
        id=>start(()=>submitOnce(tasks,id,remote)));
      for (const signal of ['SIGTERM','SIGINT'] as const) process.once(signal,()=>controller.abort());
      try {
        console.log(await app.listen({host:'127.0.0.1',port:Number(process.env.APOLLO_GENERATION_PORT || 4317)}));
        start(()=>recoverPending(tasks,remote));
        if (!controller.signal.aborted) await new Promise<void>(resolve=>controller.signal.addEventListener('abort',()=>resolve(),{once:true}));
      } finally { controller.abort(); await app.close(); await Promise.allSettled(active); }
    } else throw new Error('使用 serve、enqueue 或 list');
  } finally { await mongo.close(); }
}
