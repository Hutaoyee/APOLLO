import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FileSettingsStorage } from "../../Code/node_modules/@earendil-works/pi-coding-agent/dist/core/settings-manager.js";
import { getAgentDir } from "../../Code/node_modules/@earendil-works/pi-coding-agent/dist/config.js";
import { getSupportedThinkingLevels } from "../../Code/node_modules/@earendil-works/pi-ai/dist/compat.js";
import { selectTools } from "./role-panel.mjs";

export async function mainSettings(ctx, view, pi) {
  const storage = new FileSettingsStorage(ctx.cwd, getAgentDir());
  const save = patch => storage.withLock("project", raw =>
    JSON.stringify({ ...JSON.parse(raw ?? "{}"), ...patch }, null, 2) + "\n");
  const back = "返回聊天";
  while (true) {
    const field = await view.select("主 Agent 配置", ["模型", "思考等级", "项目指令", "当前会话工具与 MCP", "已加载资源", back]);
    if (!field || field === back) return;
    if (field === "模型") {
      const models = await ctx.modelRegistry.getAvailable();
      const names = models.map(model => model.provider + "/" + model.id);
      const choice = await view.select("模型 · " + (ctx.model?.id ?? "未选择"), [...names, back]);
      const model = models[names.indexOf(choice)];
      if (!model) continue;
      if (!await pi.setModel(model)) throw new Error("模型不可用");
      save({ defaultProvider: model.provider, defaultModel: model.id });
    } else if (field === "思考等级") {
      if (!ctx.model) { await view.read(field, "请先选择模型"); continue; }
      const levels = getSupportedThinkingLevels(ctx.model);
      const level = await view.select("思考等级 · " + pi.getThinkingLevel(), [...levels, back]);
      if (!levels.includes(level)) continue;
      pi.setThinkingLevel(level);
      save({ defaultThinkingLevel: pi.getThinkingLevel() });
    } else if (field === "项目指令") {
      const file = join(ctx.cwd, "AGENTS.md");
      const original = readFileSync(file, "utf8");
      const edited = await view.editor("项目指令 · 下次启动 APOLLO 时生效", original);
      if (edited !== undefined && edited !== original) writeFileSync(file, edited);
    } else if (field === "当前会话工具与 MCP") {
      const tools = await selectTools(view, pi.getAllTools(), pi.getActiveTools(), true);
      if (tools) pi.setActiveTools(tools);
    } else {
      const commands = pi.getCommands();
      const list = source => commands.filter(c => c.source === source).map(c => "/" + c.name).join("\n") || "无";
      const extensions = [...new Set([...commands.filter(c => c.source === "extension"), ...pi.getAllTools()]
        .map(item => item.sourceInfo?.path).filter(path => path && !path.startsWith("builtin:")))];
      await view.read(field, ["项目指令", "AGENTS.md", "", "Skill", list("skill"), "", "提示词模板", list("prompt"),
        "", "注册命令或工具的扩展", ...extensions].join("\n"));
    }
  }
}
