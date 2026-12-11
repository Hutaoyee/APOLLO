import { mainSettings } from "../workbench/main-settings.mjs";
import { workbenchChat } from "../workbench/chat.mjs";
import { configureVariables } from "../workbench/variables.mjs";
import { runWorkbench } from "../workbench/menu.mjs";
import { pluginRequest, taskPanel } from "../workbench/tasks.mjs";
import { manageRoles } from "../workbench/role-groups.mjs";

// Project-local Pi extension. All dialogs run inside the current Pi session.
export default function apollo(pi) {
  const chat = "主Agent";
  const roles = "角色管理";
  const reload = "重载工作台";
  const reloadFinished = "apollo:workbench-reload-finished";
  const exit = "退出";
  const rootMenu = process.env.APOLLO_OPEN_WORKBENCH === "1";
  const data = "任务数据";
  const rpc = (method, params) => pluginRequest(pi.events, method, params);
  const chatPage = workbenchChat(pi);
  let menuOpen = false;

  function showChatFooter(ctx, visible) {
    ctx.ui.setFooter(visible ? undefined : () => ({ render: () => [], invalidate() {} }));
  }

  async function open(ctx) {
    if (!ctx.hasUI || menuOpen) return;
    if (!ctx.isIdle()) {
      ctx.ui.notify("主 Agent 正在运行，请等当前回复结束后打开工作台。", "info");
      return;
    }
    menuOpen = true;
    showChatFooter(ctx, false);
    try {
      const { result, error } = await runWorkbench(ctx, async view => {
        while (true) {
          const choice = await view.select("APOLLO", [chat, roles, data, "变量配置", reload, exit], { brand: true, canBack: !rootMenu });
          if (choice === exit || choice === reload) return choice;
          if (!choice && rootMenu) continue;
          if (choice === chat) {
            let command = await view.chat(chatPage);
            while (command?.settings) {
              try { await mainSettings(ctx, view, pi); }
              catch (error) { await view.read("主 Agent 配置失败", String(error)); }
              command = await view.chat(chatPage);
            }
            if (!command) continue;
            ctx.ui.setEditorText(command);
            showChatFooter(ctx, true);
            return;
          }
          if (!choice) {
            showChatFooter(ctx, true);
            return;
          }
          if (choice === roles) await manageRoles(ctx, view, rpc, pi);
          if (choice === "变量配置") await configureVariables(view);
          if (choice === data) await taskPanel(ctx, view, rpc);
        }
      });
      if (error) throw error;
      if (result === reload) {
        pi.sendUserMessage("/apollo reload", { expandPromptTemplates: true });
        return;
      }
      if (result === exit) ctx.shutdown();
    } catch (error) {
      ctx.ui.notify("工作台操作失败：" + String(error), "error");
    } finally {
      menuOpen = false;
    }
  }

  pi.on("session_start", (event, ctx) => {
    if (ctx.mode !== "tui") return;
    const reopen = (rootMenu && event.reason === "startup") ||
      (event.reason === "reload" && process.env.APOLLO_REOPEN_AFTER_RELOAD === String(process.pid));
    showChatFooter(ctx, !reopen);
    if (reopen && event.reason === "reload") {
      process.once(reloadFinished, () => void open(ctx));
    } else if (reopen) {
      setImmediate(() => void open(ctx));
    }
  });
  pi.registerShortcut("f2", { description: "打开 APOLLO 中文工作台", handler: open });
  pi.registerCommand("apollo", { description: "打开 APOLLO 中文工作台", handler: async (args, ctx) => {
    if (args.trim() !== "reload") return open(ctx);
    if (!ctx.isIdle()) return ctx.ui.notify("请等当前回复结束后再重载工作台。", "info");
    process.env.APOLLO_REOPEN_AFTER_RELOAD = String(process.pid);
    try {
      await ctx.reload();
      process.emit(reloadFinished);
    }
    finally { delete process.env.APOLLO_REOPEN_AFTER_RELOAD; }
  } });
}
