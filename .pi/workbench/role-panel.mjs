import { resolve, sep } from "node:path";
import { discoverAgents, mergeBuiltinAgentOverride, clearAgentDiscoveryCache, removeBuiltinAgentOverrideFields } from "../npm/node_modules/pi-subagents/src/agents/agents.js";

const labels = { description: "角色职责", systemPrompt: "系统提示词", model: "模型", thinking: "思考等级", skills: "指定 Skill", tools: "可用工具与 MCP" };
const back = "返回上一层";

function values(agent, ctx) {
  const tools = [...agent.tools ?? [], ...(agent.mcpDirectTools ?? []).map(name => "mcp:" + name)];
  return {
    description: agent.description, systemPrompt: agent.systemPrompt,
    model: agent.model || (ctx.model ? "继承主 Agent · " + ctx.model.provider + "/" + ctx.model.id : "继承主 Agent"),
    thinking: agent.thinking === false ? "off" : agent.thinking || "默认",
    skills: agent.skills?.join(", ") || "未单独指定",
    tools: tools.join(", ") || (agent.tools ? "无" : "继承")
  };
}

export async function selectTools(view, catalog, current, runtimeNames = false) {
  const groups = new Map();
  const known = new Set();
  function add(group, label, key) {
    if (!groups.has(group)) groups.set(group, new Map());
    groups.get(group).set(label, key);
    known.add(key);
  }
  for (const tool of catalog) {
    if (tool.exposure === "hidden") continue;
    const namespace = tool.namespace?.name;
    if (namespace?.startsWith("mcp__")) {
      const server = tool.namespace.aliases?.[0] || namespace.slice(5);
      const operation = tool.name.slice(namespace.length + 2);
      add("MCP · " + server, operation, runtimeNames ? tool.name : "mcp:" + server + "/" + operation);
    } else {
      const builtin = tool.sourceInfo?.source === "builtin" || tool.sourceInfo?.path?.startsWith("builtin:");
      add(builtin ? "Pi 工具" : "插件工具", tool.name, tool.name);
    }
  }
  for (const key of current) {
    if (known.has(key)) continue;
    const match = /^mcp:([^/]+)(?:\/(.+))?$/.exec(key);
    if (match) add("MCP · " + match[1], match[2] ?? "整个服务", key);
    else add("其他已配置工具", key, key);
  }
  const order = ["Pi 工具", "插件工具", ...[...groups.keys()].filter(key => key.startsWith("MCP · ")).sort(), "其他已配置工具"];
  const choices = order.filter(group => groups.has(group));
  if (!choices.length) return view.read(labels.tools, "当前没有可选项");
  while (true) {
    const group = await view.select(labels.tools, [...choices, back]);
    if (!group || group === back) return;
    const entries = groups.get(group);
    const options = [...entries.keys()].sort();
    const selection = await view.multiSelect(group, options, options.filter(label => current.includes(entries.get(label))));
    if (!selection) continue;
    const groupKeys = new Set(entries.values());
    return [...current.filter(key => !groupKeys.has(key)), ...selection.map(label => entries.get(label))];
  }
}

async function editField(agent, field, ctx, view, pi) {
  let value;
  if (field === "model" || field === "thinking") {
    const options = field === "model" ? (await ctx.modelRegistry.getAvailable()).map(m => m.provider + "/" + m.id)
      : ["off", "minimal", "low", "medium", "high", "xhigh"];
    value = await view.select(labels[field], ["继承", ...options, back]);
    if (!value || value === back) return;
    if (value === "继承") value = false;
  } else if (field === "tools") {
    const current = [...agent.tools ?? [], ...(agent.mcpDirectTools ?? []).map(name => "mcp:" + name)];
    value = await selectTools(view, pi.getAllTools(), current);
    if (!value) return;
    const inherited = agent.tools === undefined && current.length === 0;
    if (!inherited && value.length === current.length && value.every(item => current.includes(item))) return;
  } else if (field === "skills") {
    const current = agent.skills ?? [];
    const available = pi.getCommands().filter(command => command.source === "skill" &&
      command.sourceInfo?.path?.startsWith(resolve(ctx.cwd, ".pi/skills") + sep))
      .map(command => command.name.slice("skill:".length));
    const options = [...new Set(available)].sort();
    if (!options.length) return view.read(labels[field], "当前没有可选项");
    value = await view.multiSelect(labels[field], options, current.filter(item => options.includes(item)));
    if (!value) return;
    value.push(...current.filter(item => !options.includes(item)));
    if (value.length === current.length && value.every(item => current.includes(item))) return;
  } else {
    value = (await view.editor(labels[field], agent[field] ?? ""))?.trim();
    if (!value) return;
  }
  mergeBuiltinAgentOverride(ctx.cwd, agent.name, "project", { [field]: value });
  clearAgentDiscoveryCache();
}

export async function rolePanel(ctx, view, name, rpc, move, pi) {
  let selected = 0;
  while (true) {
    const agent = discoverAgents(ctx.cwd, "both", ctx.model?.provider).agents.find(a => a.name === name);
    if (!agent || agent.disabled) return;
    const data = values(agent, ctx);
    const keys = agent.runner?.type?.startsWith("external") ? ["description", "systemPrompt"] : Object.keys(labels);
    const rows = [
      ...(agent.source === "project" ? [{ label: "· 角色名", value: name, key: "name" }] : []),
      ...keys.map(key => ({ label: "· " + labels[key], value: data[key] || "未设置", key, reset: true })),
      ...["试跑角色", move, back].map(label => ({label}))
    ];
    const choice = await view.details(name, rows, selected);
    if (!choice) return;
    selected = choice.index;
    const row = rows[selected];
    if (row.label === back || row.label === move) return row.label;
    if (row.key === "name") return "重命名角色";
    try {
      if (choice.reset && row.reset) {
        removeBuiltinAgentOverrideFields(ctx.cwd, name, "project", [row.key]);
        clearAgentDiscoveryCache();
      } else if (row.key) {
        await editField(agent, row.key, ctx, view, pi);
      } else {
        const task = (await view.editor("输入试跑任务 · Enter 启动", ""))?.trim();
        if (task) {
          const reply = await rpc("spawn", { agent: name, task });
          await view.read("试跑已提交", reply.text || "进入任务数据查看进度。");
        }
      }
    } catch (error) {
      await view.read("角色操作失败", error.message);
    }
  }
}
