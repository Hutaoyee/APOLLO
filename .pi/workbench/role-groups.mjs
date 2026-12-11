import { closeSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { rolePanel } from "./role-panel.mjs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { clearAgentDiscoveryCache, discoverAgents } from "../npm/node_modules/pi-subagents/src/agents/agents.js";

const back = "返回上一层";
const system = "系统自带";
const root = "最外层";
const create = "＋ 新建分组";
const newRole = "＋ 创建角色";
const home = "角色管理首页";
const rename = "重命名分组";
const dissolve = "解散分组";
const move = "移动到其他位置";


function readLayout(path) {
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return "";
    throw err;
  }
}

// Dialogs may stay open while another Pi session edits the same project.
function save(path, original, layout) {
  const lock = path + ".lock";
  const handle = openSync(lock, "wx");
  const temp = path + "." + randomUUID();
  try {
    if (readLayout(path) !== original) throw new Error("分组已在其他会话更新，请重新打开菜单后再操作。");
    writeFileSync(temp, JSON.stringify(layout, null, 2) + "\n");
    renameSync(temp, path);
  } finally {
    closeSync(handle);
    unlinkSync(lock);
  }
}

function moveKey(map, oldName, newName) {
  if (!map) return false;
  if (Object.hasOwn(map, newName)) throw new Error("新名字已有配置，请换一个名字。");
  if (!Object.hasOwn(map, oldName)) return false;
  Object.defineProperty(map, newName, { value: map[oldName], enumerable: true, configurable: true, writable: true });
  delete map[oldName];
  return true;
}

function renameRole(agent, newName, path, original, layout) {
  const settingsPath = join(dirname(path), "settings.json");
  const before = readLayout(settingsPath);
  const settings = JSON.parse(before || "{}");
  const sub = settings.subagents ?? {};
  const maps = [sub.agentOverrides, ...Object.values(sub.agentOverridesByProvider ?? {})];
  const settingsChanged = maps.map(map => moveKey(map, agent.name, newName)).includes(true);
  const layoutChanged = moveKey(layout.placements, agent.name, newName);
  const source = readFileSync(agent.filePath, "utf8");
  const header = /^(---\r?\n(?:(?!^---\r?$)[\s\S])*?^name:[^\r\n]*)/m;
  if (!source.startsWith("---") || !header.test(source)) throw new Error("未找到角色定义中的 name。");
  const updated = source.replace(header, match => match.replace(/^name:[^\r\n]*/m, "name: " + JSON.stringify(newName)));
  const target = join(dirname(agent.filePath), newName + ".md");
  const lock = agent.filePath + ".rename.lock";
  const handle = openSync(lock, "wx");
  const undo = [];
  try {
    if (readFileSync(agent.filePath, "utf8") !== source) throw new Error("角色定义已更新，请重试。");
    writeFileSync(target, updated, {flag:"wx"});
    undo.push(() => unlinkSync(target));
    for (const [changed, file, old, data] of [[settingsChanged, settingsPath, before, settings], [layoutChanged, path, original, layout]]) {
      if (!changed) continue;
      save(file, old, data);
      undo.push(() => save(file, JSON.stringify(data, null, 2) + "\n", JSON.parse(old)));
    }
    unlinkSync(agent.filePath);
  } catch (error) {
    for (const rollback of undo.reverse()) rollback();
    throw error;
  } finally {
    closeSync(handle);
    unlinkSync(lock);
    clearAgentDiscoveryCache();
  }
}

export async function manageRoles(ctx, view, rpc, pi) {
  const path = join(import.meta.dirname, "..", "apollo-role-groups.json");
  let folder = root;
  let reopen;
  while (true) {
    const agents = discoverAgents(ctx.cwd, "both", ctx.model?.provider).agents
      .filter(agent => !agent.disabled).sort((a, b) => a.name.localeCompare(b.name));
    const original = readLayout(path);
    const layout = original ? JSON.parse(original) : { groups: [], placements: {} };
    const placements = new Map(Object.entries(layout.placements));
    const location = agent => placements.get(agent.name) ?? (agent.source === "builtin" ? system : root);
    const folders = [...layout.groups, system];
    if (folder !== root && !folders.includes(folder)) folder = root;
    const entries = new Map();
    const reserved = [back, home, root, rename, dissolve, newRole, create];
    if (folder === root) {
      for (const name of folders) entries.set("分组:" + name, { name });
    }
    for (const agent of agents.filter(agent => location(agent) === folder)) {
      // Older layouts can contain a group with the same name as a role.
      let label = agent.name;
      while (entries.has(label) || reserved.includes(label)) label += "（角色）";
      entries.set(label, { agent });
    }
    if (folder === root) {
      entries.set(newRole, {});
      entries.set(create, {});
    } else if (folder !== system) {
      entries.set(rename, {});
      entries.set(dissolve, {});
    }
    const title = folder === root ? "角色管理" : "角色管理 · " + folder;
    const roleNames = [...entries].filter(([, entry]) => entry.agent).map(([label]) => label);
    const picked = [...entries].find(([, item]) => reopen && item.agent?.name === reopen)?.[0] ?? await view.select(title, [...entries.keys(), back], {
      roles: folder === root ? undefined : roleNames
    });
    reopen = undefined;
    if (!picked || picked === back) {
      if (folder === root) return;
      folder = root;
      continue;
    }
    const entry = entries.get(picked);
    if (entry.name) {
      folder = entry.name;
      continue;
    }
    if (picked === newRole) {
      const name = (await view.input("角色名（用于委派，例如 finder 或 找图助手）"))?.trim();
      if (!name) continue;
      if (!/^[\p{L}\p{N}][\p{L}\p{N}_-]{0,63}$/u.test(name) ||
          [...reserved, ...folders, ...agents.map(agent => agent.name)].includes(name)) {
        ctx.ui.notify("请使用未占用的角色名，可用文字、数字、连字符和下划线，最长 64 字。", "warning");
        continue;
      }
      const description = (await view.input("角色职责（主 Agent 会据此委派任务）"))?.trim();
      if (!description) continue;
      const prompt = (await view.editor("系统提示词", description))?.trim();
      if (!prompt) continue;
      const dir = join(dirname(path), "agents");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, name + ".md"), [
        "---", "name: " + JSON.stringify(name), "description: " + JSON.stringify(description),
        "---", "", prompt, ""
      ].join("\n"), { flag: "wx" });
      clearAgentDiscoveryCache();
      ctx.ui.notify("已创建项目角色：" + name, "info");
      continue;
    }
    if (entry.agent) {
      const action = await rolePanel(ctx, view, entry.agent.name, rpc, move, pi);
      if (action === "重命名角色") {
        reopen = entry.agent.name;
        const name = (await view.input("新的角色名（同时用于委派）"))?.trim();
        if (!name || name === entry.agent.name) continue;
        const names = discoverAgents(ctx.cwd, "both", ctx.model?.provider).agents.map(a => a.name.toLowerCase());
        if (!/^[\p{L}\p{N}][\p{L}\p{N}_-]{0,63}$/u.test(name) ||
            [...reserved, ...folders].includes(name) || names.includes(name.toLowerCase())) {
          ctx.ui.notify("请使用有效且未占用的角色名。", "warning");
          continue;
        }
        try {
          renameRole(entry.agent, name, path, original, layout);
          reopen = name;
          ctx.ui.notify("已更新角色名和委派名：" + name, "info");
        } catch (error) { ctx.ui.notify("重命名失败：" + error.message, "error"); }
        continue;
      }
      if (action !== move) continue;
      const options = [root, ...folders.filter(name => name !== system || entry.agent.source === "builtin")];
      const targets = options.filter(name => name !== folder);
      const labels = targets.map(name => name === root ? home : "分组:" + name);
      const selected = await view.select("将 " + entry.agent.name + " 移至", labels);
      const destination = targets[labels.indexOf(selected)];
      if (!destination) continue;
      placements.set(entry.agent.name, destination);
    } else if (picked === dissolve) {
      if (!await view.confirm("解散「" + folder + "」？", "组内角色将恢复默认位置：内置角色回到系统自带，自建角色回到角色管理首页。")) continue;
      layout.groups = layout.groups.filter(name => name !== folder);
      for (const [key, value] of placements) if (value === folder) placements.delete(key);
      folder = root;
    } else {
      const name = (await view.input(picked === create ? "新分组名称" : "新的分组名称"))?.trim();
      if (!name) continue;
      if ([...reserved, ...folders, ...agents.map(agent => agent.name)].includes(name) || /[\x00-\x1f\x7f]/.test(name)) {
        ctx.ui.notify("请使用未占用的单行分组名称。", "warning");
        continue;
      }
      if (picked === create) layout.groups.push(name);
      else {
        layout.groups[layout.groups.indexOf(folder)] = name;
        for (const [key, value] of placements) if (value === folder) placements.set(key, name);
        folder = name;
      }
    }
    layout.placements = Object.fromEntries(placements);
    save(path, original, layout);
  }
}
