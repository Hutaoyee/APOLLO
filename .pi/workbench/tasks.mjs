import { execFile } from "node:child_process";
import { promisify } from "node:util";
const exec = promisify(execFile);
async function generationCommand(...args) {
  const { stdout } = await exec(process.execPath, ["--env-file=.env", "generation/main.mts", ...args], {
    cwd: new URL("../../Code/", import.meta.url)
  });
  return stdout.trim();
}

import { randomUUID } from "node:crypto";

export function pluginRequest(events, method, params = {}) {
  const requestId = randomUUID();
  return new Promise((resolve, reject) => {
    const off = events.on("subagents:rpc:v1:reply:" + requestId, reply => {
      clearTimeout(timer);
      off();
      if (reply.success) resolve(reply.data);
      else reject(new Error(reply.error?.message || "插件操作失败"));
    });
    const timer = setTimeout(() => {
      off();
      reject(new Error("插件未及时响应，请刷新任务列表确认状态。"));
    }, 15000);
    events.emit("subagents:rpc:v1:request", { version: 1, requestId, method, params });
  });
}

function generationState(task) {
  if (task.snapshot) return task.snapshot.status === "queued" ? "已排队，等待回调" : task.snapshot.status;
  if (task.submission === "pending") return "待提交";
  if (task.submission === "rejected") return "提交被拒绝";
  return "提交结果未知，等待回调";
}

async function generationTasks(view) {
  const back = "返回上一层";
  while (true) {
    const tasks = JSON.parse(await generationCommand("list"));
    const rows = tasks.map(task => generationState(task) + " · " + task._id);
    const index = await view.select("最近 20 条生图任务", [...rows, back], {returnIndex:true});
    const task = tasks[index];
    if (!task) return;
    const action = await view.select(generationState(task) + " · " + task._id, ["查看本地记录", "查询上游状态", back]);
    if (action === "查看本地记录") await view.read("本地任务", JSON.stringify(task, null, 2));
    if (action === "查询上游状态") await view.read("本次上游查询", await generationCommand("check",task._id));
  }
}

export async function taskPanel(ctx, view, rpc) {
  const back = "返回上一层";
  const refresh = "刷新";
  while (true) {
    try {
      const status = await rpc("status");
      const runs = status.asyncSnapshot?.runs ?? [];
      const labels = runs.map(run => run.label + " · " + run.state + " · " + run.id);
      const count = ctx.sessionManager.getBranch().filter(entry => entry.type === "message").length;
      const picked = await view.select("任务数据 · 当前分支 " + count + " 条消息", ["新建生图任务", "查看生图任务", ...labels, "查看运行摘要", refresh, back]);
      if (!picked || picked === back) return;
      if (picked === "新建生图任务") {
        const url = (await view.input("参考图 HTTPS 地址"))?.trim();
        if (!url) continue;
        let strategies;
        try {
          strategies = JSON.parse(await generationCommand("strategies"));
        } catch {
          await view.read("获取策略失败", "请检查「变量配置 → 生成」中的 MCP 地址、Token 和账号绑定，然后重试。");
          continue;
        }
        if (!strategies.length) {
          await view.read("暂无可用策略", "Esperanta 为当前账号返回了空列表。");
          continue;
        }
        const labels = strategies.map(({ name }) => name.replace(/[\x00-\x1f\x7f]/g, " "));
        const index = await view.select("选择 Esperanta 生成策略", [...labels, back], { returnIndex: true });
        const strategy = strategies[index];
        if (strategy) await view.read("任务已入库", await generationCommand("enqueue", url, strategy.id));
        continue;
      }
      if (picked === "查看生图任务") {
        await generationTasks(view);
        continue;
      }
      if (picked === refresh) continue;
      if (picked === "查看运行摘要") {
        await view.read("运行摘要", status.text || "暂无运行记录");
        continue;
      }
      const { id, label } = runs[labels.indexOf(picked)];
      while (true) {
        const latest = await rpc("status", { id });
        const action = await view.select(label, ["查看进度与结果", "查看执行记录", "追加指令", "停止任务", back]);
        if (!action || action === back) break;
        if (action === "查看进度与结果") await view.read(label, latest.text);
        if (action === "查看执行记录") await view.read(label, (await rpc("status", { id, view: "transcript" })).text);
        if (action === "追加指令") {
          const message = (await view.editor("发给运行中角色的指令", ""))?.trim();
          if (message) await view.read(label, (await rpc("steer", { id, message })).text || "指令已提交");
        }
        if (action === "停止任务" && await view.confirm("停止任务？", label)) {
          await rpc("stop", { id });
          await view.read(label, "已请求停止。");
        }
      }
    } catch (error) {
      await view.read("任务操作失败", error.message);
      return;
    }
  }
}
