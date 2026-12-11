import { Input, matchesKey, stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "../../Code/node_modules/@earendil-works/pi-tui/dist/index.js";

function messageText(message) {
  if (message.role === "toolResult") return message.toolName + (message.isError ? " · 失败" : " · 完成");
  if (message.role !== "user" && message.role !== "assistant") return "";
  const text = typeof message.content === "string" ? message.content
    : message.content.filter(part => part.type === "text").map(part => part.text).join("");
  const body = text || message.errorMessage;
  return body ? (message.role === "user" ? "你　" : "主 Agent　") + body : "";
}

export function workbenchChat(pi) {
  let refresh, live, submitting = false;
  const running = new Map();
  for (const event of ["message_start", "message_update", "message_end"]) {
    pi.on(event, ({message}) => {
      live = event === "message_end" ? undefined : message;
      refresh?.();
    });
  }
  pi.on("tool_execution_start", e => { running.set(e.toolCallId, e.toolName); refresh?.(); });
  pi.on("tool_execution_end", e => { running.delete(e.toolCallId); refresh?.(); });
  pi.on("agent_end", () => { submitting = false; refresh?.(); });
  pi.on("session_start", () => { live = undefined; running.clear(); submitting = false; });

  let draft = "";
  return (ctx, tui, done) => {
    const input = new Input();
    input.focused = true;
    input.setValue(draft);
    draft = "";
    let offset = 0;
    refresh = () => tui.requestRender();
    function leave(command) { refresh = undefined; done(command); }
    input.onSubmit = raw => {
      const text = raw.trim();
      if (!text) return;
      if (text.startsWith("/")) return leave(text);
      if (submitting || !ctx.isIdle()) return;
      input.setValue("");
      submitting = true;
      offset = 0;
      pi.sendUserMessage(text);
      refresh?.();
    };
    return {
      handleInput(key) {
        if (matchesKey(key, "f3") && ctx.isIdle()) {
          draft = input.getValue();
          return leave({settings: true});
        }
        if (matchesKey(key, "escape")) return leave();
        if (matchesKey(key, "pageUp")) offset += Math.max(1, tui.terminal.rows - 5);
        else if (matchesKey(key, "pageDown")) offset = Math.max(0, offset - Math.max(1, tui.terminal.rows - 5));
        else input.handleInput(key);
        refresh?.();
      },
      render(width) {
        const lines = [];
        const add = text => {
          if (!text) return;
          for (const line of stripTerminalSequences(text).replace(/[\x00-\x09\x0b-\x1f\x7f]/g, "").split("\n"))
            lines.push(...wrapTextWithAnsi(line, Math.max(1, width - 2)));
        };
        for (const entry of ctx.sessionManager.getBranch()) if (entry.type === "message") add(messageText(entry.message));
        if (live && live.role === "assistant") add(messageText(live));
        for (const name of running.values()) add(name + " · 执行中");
        const editor = input.render(width);
        const height = Math.max(1, tui.terminal.rows - editor.length - 3);
        offset = Math.min(offset, Math.max(0, lines.length - height));
        const body = lines.slice(Math.max(0, lines.length - offset - height), lines.length - offset);
        while (body.length < height) body.push("");
        const status = submitting || !ctx.isIdle() ? "回复中" : "Enter 发送";
        const usage = ctx.getContextUsage()?.percent;
        const info = [ctx.model?.id, pi.getThinkingLevel(), "上下文 " + (usage == null ? "未知" : usage.toFixed(1) + "%")].filter(Boolean).join(" · ");
        return ["APOLLO · 主 Agent", ...body, info, ...editor, status + " · F3 配置" + " · PgUp/PgDn 翻页 · Esc 返回"].map(line => {
          const clipped = truncateToWidth(line, width, "");
          return "\x1b[48;2;16;27;45m" + clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped))) + "\x1b[0m";
        });
      }
    };
  };
}
