import { maskCredential } from "./variables.mjs";
import { readFileSync } from "node:fs";
import { createLogoHeader } from "./logo-header.mjs";
import { Editor, Input, wrapTextWithAnsi, stripTerminalSequences, getCapabilities, matchesKey, truncateToWidth, visibleWidth } from "../../Code/node_modules/@earendil-works/pi-tui/dist/index.js";

const { version } = JSON.parse(readFileSync(new URL("../../Code/package.json", import.meta.url), "utf8"));
const logoCells = JSON.parse(readFileSync(new URL("./logo-cells.json", import.meta.url), "utf8"));
const navy = "\x1b[48;2;16;27;45m";
const white = "\x1b[38;2;232;237;242m";
const red = "\x1b[38;2;255;121;108m";
const grey = "\x1b[38;2;154;170;189m";
const reset = "\x1b[0m";

// Keep one overlay mounted until the user leaves the workbench.
export function runWorkbench(ctx, navigate) {
  return ctx.ui.custom((tui, theme, _keys, close) => {
    let page;
    let pending = false;
    function present(makePage) {
      return new Promise(resolve => {
        pending = true;
        page = makePage(value => {
          if (!pending) return;
          pending = false;
          resolve(value);
        });
        tui.requestRender();
      });
    }

    function edit(title, initial, multiline, secret = false) {
      return present(done => {
        const input = multiline
          ? new Editor(tui, { borderColor: text => theme.fg("dim", text) })
          : new Input();
        if (multiline) input.setText(initial);
        input.focused = true;
        input.onSubmit = done;
        return {
          render(width) {
            const lines = [title, ...(secret ? [maskCredential(input.getValue())] : input.render(width)), "Enter 确认 · Esc 返回"];
            const height = tui.terminal.rows;
            return lines.slice(0, height).concat(Array(Math.max(0, height - lines.length)).fill("")).map(line => {
              const clipped = truncateToWidth(line, width, "");
              return navy + clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped))) + reset;
            });
          },
          handleInput(key) {
            if (matchesKey(key, "escape") || matchesKey(key, "ctrl+c")) return done(undefined);
            input.handleInput(key);
            tui.requestRender();
          }
        };
      });
    }

    const view = {
      chat: makePage => present(done => makePage(ctx, tui, done)),
      read: (title, body) => present(done => {
        let offset = 0;
        return {
          render(width) {
            const height = tui.terminal.rows;
            const size = Math.max(1, height - 2);
            const lines = stripTerminalSequences(String(body)).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "").split("\n")
              .flatMap(line => wrapTextWithAnsi(line, Math.max(1, width - 2)));
            offset = Math.max(0, Math.min(offset, lines.length - size));
            const page = [title, ...lines.slice(offset, offset + size)];
            while (page.length < height - 1) page.push("");
            page.push("↑↓ 滚动 · Enter / Esc 返回");
            return page.slice(0, height).map(line => {
              const clipped = truncateToWidth(" " + line, width, "");
              return navy + white + clipped + " ".repeat(width - visibleWidth(clipped)) + reset;
            });
          },
          handleInput(key) {
            if (matchesKey(key, "enter") || matchesKey(key, "escape") || matchesKey(key, "ctrl+c")) return done();
            if (matchesKey(key, "up")) offset--;
            if (matchesKey(key, "down")) offset++;
            tui.requestRender();
          }
        };
      }),
      details: (title, rows, selected) => present(done => {
        let cursor = selected;
        return {
          render(width) {
            const lines = [];
            let focus = 0;
            for (const [i, row] of rows.entries()) {
              if (i === cursor) focus = lines.length;
              lines.push((i === cursor ? "› " : "  ") + row.label);
              if (row.value) {
                const value = stripTerminalSequences(row.value).replace(/[\x00-\x09\x0b-\x1f\x7f]/g, "");
                for (const line of value.split("\n")) lines.push(...wrapTextWithAnsi(line, Math.max(1, width - 3)).map(part => "  " + part));
                lines.push("");
              }
            }
            const height = Math.max(1, tui.terminal.rows - 2);
            const start = Math.max(0, Math.min(focus - 1, lines.length - height));
            const page = [title, ...lines.slice(start, start + height)];
            while (page.length < height + 1) page.push("");
            page.push("↑↓ 选择 · Enter " + (rows[cursor].key ? "修改" : "打开") + (rows[cursor].reset ? " · Ctrl+R 恢复原配置" : "") + " · Esc 返回");
            return page.map(line => {
              const text = truncateToWidth(" " + line, width, "");
              return navy + white + text + " ".repeat(Math.max(0, width - visibleWidth(text))) + reset;
            });
          },
          handleInput(key) {
            if (matchesKey(key, "escape") || matchesKey(key, "ctrl+c")) return done();
            if (matchesKey(key, "enter")) return done({index: cursor});
            if (matchesKey(key, "ctrl+r") && rows[cursor].reset) return done({index: cursor, reset:true});
            if (matchesKey(key, "down")) cursor = (cursor + 1) % rows.length;
            else if (matchesKey(key, "up")) cursor = (cursor + rows.length - 1) % rows.length;
            else return;
            tui.requestRender();
          }
        };
      }),
      select: (title, rows, options) => present(done => menuPage(tui, done, title, rows, options)),
      multiSelect: (title, rows, current) => present(done =>
        menuPage(tui, done, title, rows, { checked: new Set(current) })),
      secret: title => edit(title, "", false, true),
      input: title => edit(title, "", false),
      editor: (title, initial) => edit(title, initial, true),
      confirm: async (title, message) => (await view.select(title + "　" + message, ["取消", "确认"])) === "确认"
    };
    navigate(view).then(result => close({ result }), error => close({ error }));
    return {
      invalidate() { page?.invalidate?.(); },
      render(width) { return page?.render(width) ?? []; },
      handleInput(key) { if (pending) page.handleInput(key); }
    };
  }, { overlay: true, overlayOptions: { width: "100%", maxHeight: "100%", row: 0, col: 0, margin: 0 } });
}

function menuPage(tui, done, title, rows, { brand = false, roles, canBack = true, returnIndex = false, checked } = {}) {
  const logo = brand && createLogoHeader();
  let cursor = 0;
  const paint = (code, text) => process.env.NO_COLOR !== undefined ? text : code + text;
  return {
    invalidate() {},
    render(width) {
      const content = [];
      const showImage = logo && width >= 20 && getCapabilities().images && process.env.NO_COLOR === undefined;
      if (brand && !showImage) {
        const cells = logoCells.find(variant => variant.width <= width - 2);
        if (cells) {
          for (const [redPart, rest] of cells.rows) {
            content.push(paint(red, redPart) + paint(white, rest));
          }
        } else {
          content.push(paint(red, "A") + paint(white, "POLLO"));
        }
      } else if (!brand) {
        content.push(paint(white, title));
      }
      if (brand) content.push(paint(grey, "v" + version + "：带Pi不老铁？"));
      content.push("");
      const first = Math.max(0, cursor - 9);
      for (const [offset, row] of rows.slice(first, first + 10).entries()) {
        if (offset > 0 && first + offset === roles?.length) content.push("");
        const pointer = offset + first === cursor ? "› " : "  ";
        content.push(paint(red, pointer) + paint(white, (checked ? (checked.has(row) ? "[✓] " : "[ ] ") : "") + row));
      }
      let count = "";
      if (roles) {
        const index = roles.indexOf(rows[cursor]);
        count = (index < 0 ? roles.length + " 个角色" : (index + 1) + "/" + roles.length) + "　";
      }
      content.push("", paint(grey, count + (checked ? "↑↓ 选择 · 空格勾选 · Enter 保存" : "↑↓ 选择 · Enter 打开") + (canBack ? " · Esc 返回" : "")));
      const panel = (brand ? content : ["", ...content, ""]).map(line => {
        const clipped = truncateToWidth("  " + line, width, "");
        return paint(navy, clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)))) + paint(reset, "");
      });
      let screen = panel;
      if (showImage) {
        screen = [...logo(width), ...panel];
      }
      const height = tui.terminal.rows;
      // Cover the Pi transcript while the workbench owns the viewport.
      const blank = paint(navy, " ".repeat(width)) + paint(reset, "");
      if (screen.length > height) {
        const selected = screen.findIndex(line => line.includes("› "));
        const start = Math.max(0, Math.min(selected, screen.length - height));
        return screen.slice(start, start + height);
      }
      return screen.concat(Array(height - screen.length).fill(blank));
    },
    handleInput(key) {
      if (matchesKey(key, "escape") || matchesKey(key, "ctrl+c")) return done(undefined);
      if (checked && key === " ") {
        const row = rows[cursor];
        if (checked.has(row)) checked.delete(row);
        else checked.add(row);
        tui.requestRender();
        return;
      }
      if (checked && matchesKey(key, "enter")) return done([...checked]);
      if (matchesKey(key, "enter")) return done(returnIndex ? cursor : rows[cursor]);
      if (matchesKey(key, "up")) cursor = (cursor + rows.length - 1) % rows.length;
      else if (matchesKey(key, "down")) cursor = (cursor + 1) % rows.length;
      else return;
      tui.requestRender();
    }
  };
}
