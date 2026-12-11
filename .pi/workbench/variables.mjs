import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

const root = new URL("../../", import.meta.url);
const envFile = fileURLToPath(new URL("Code/.env", root));
const mcpFile = fileURLToPath(new URL(".pi/mcp.json", root));
const groups = {
  生成: [["生图 MCP 地址", "url"], ["生图 MCP Token", "APOLLO_ESPERANTA_TOKEN"], ["Webhook 签名密钥", "APOLLO_ESPERANTA_WEBHOOK_SECRET"], ["本机回调地址", "callback"]],
  分发: [["分发 MCP KEY", "APOLLO_SMART_CONTENT_KEY"]]
};

export function maskCredential(value) {
  if (!value) return "";
  if (value.length <= 2) return "••••";
  const count = value.length >= 12 ? 4 : 1;
  return value.slice(0, count) + "••••" + value.slice(-count);
}

function readEnv() {
  try { return readFileSync(envFile, "utf8"); }
  catch (error) { if (error.code === "ENOENT") return ""; throw error; }
}

function save(file, contents) {
  const temp = file + "." + randomUUID();
  writeFileSync(temp, contents, { mode: 0o600, flag: "wx" });
  renameSync(temp, file);
}

export async function configureVariables(view) {
  while (true) {
    const group = await view.select("变量配置", [...Object.keys(groups), "返回上一层"]);
    if (!groups[group]) return;
    await configureGroup(view, group, groups[group]);
  }
}

async function configureGroup(view, group, fields) {
  while (true) {
    const config = JSON.parse(readFileSync(mcpFile, "utf8"));
    const lines = readEnv().split("\n");
    const rows = fields.map(([label, key]) => {
      if (key === "callback") return label;
      if (key === "url") return label + " · " + config.mcpServers.esperanta.url;
      const configured = lines.find(line => line.startsWith(key + "="))?.slice(key.length + 1) || process.env[key];
      return label + " · " + (maskCredential(configured) || "待填写");
    });
    const picked = await view.select("变量配置 · " + group, [...rows, "返回上一层"]);
    const field = fields[rows.indexOf(picked)];
    if (!field) return;
    const [label, key] = field;
    if (key === "callback") {
      const port = process.env.APOLLO_GENERATION_PORT || lines.find(l => l.startsWith("APOLLO_GENERATION_PORT="))?.split("=")[1] || "4317";
      const cert = process.env.APOLLO_CALLBACK_TLS_CERT ?? lines.find(l => l.startsWith("APOLLO_CALLBACK_TLS_CERT="))?.slice("APOLLO_CALLBACK_TLS_CERT=".length);
      await view.read(label, (cert ? "https" : "http") + "://127.0.0.1:" + port + "/webhooks/esperanta");
      continue;
    }
    if (key === "url") {
      const raw = await view.editor(label, config.mcpServers.esperanta.url);
      if (raw === undefined) continue;
      let url;
      try { url = new URL(raw.trim()); } catch {}
      if (!url || url.username || url.password || url.search || url.hash ||
          !(url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) {
        await view.read(label, "请输入 HTTPS 服务地址，本机调试也可使用 HTTP 回环地址。");
        continue;
      }
      const latest = JSON.parse(readFileSync(mcpFile, "utf8"));
      latest.mcpServers.esperanta.url = url.href;
      save(mcpFile, JSON.stringify(latest, null, 2) + "\n");
    } else {
      const value = await view.secret(label + " · 输入新值");
      if (!value) continue;
      if (/\s|[\x00-\x1f\x7f]/.test(value)) {
        await view.read(label, "凭据不能包含空白或控制字符。");
        continue;
      }
      const current = readEnv().split("\n").filter(line => !line.startsWith(key + "="));
      if (current.at(-1) === "") current.pop();
      save(envFile, [...current, key + "=" + value, ""].join("\n"));
    }
    await view.read(label, "已保存。重启 APOLLO 后生效；部署环境注入的凭据优先。");
  }
}
