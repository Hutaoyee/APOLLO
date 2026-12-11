# APOLLO

APOLLO 旨在用 Agent 串联壁纸选题、参考图筛选、图片生成、分发审核和效果复盘。目前已验证通过 Pi 和小红书 MCP 获取参考图。

- [后台代码与运行依赖](Code/) · [Pi 项目配置与业务 Skills](.pi/) · [共享开发 Skills](.agents/skills/)
- [工作台设计规范](Docs/DESIGN.md)
- [壁纸类型参考](Docs/Pi/wallpaper_type.md)
- [项目总计划](Docs/Plan/PLAN.md) · [开发日志](Docs/Daily/)
- [Agent 协作规则](AGENTS.md)

运行 `apollo`（或在项目根目录运行 `./apollo`）进入 APOLLO 中文工作台。直接在项目目录运行 `pi` 进入对话，按 **F2** 可打开工作台，用方向键和 Enter 选择功能。已有会话可重新启动 Pi 加载插件。终端占用 F2 时也可输入 `/apollo`。
在项目目录及子目录中，交互式 zsh 的 `pi` 与 `apollo` 均使用项目安装的 Pi。两个入口都从项目根目录启动，由 Pi 自动发现[项目指令](AGENTS.md)。已有终端可执行 `source ~/.zshrc` 加载命令路由。

「角色管理」优先显示自建分组，内置角色收在「系统自带」中。选「＋ 创建角色」填写名称、职责和系统提示词，新角色会显示在角色管理首页。选择「＋ 新建分组」创建分组；选中角色可移动位置，进入自建分组可改名或解散。

本地生图联调：在工作台「变量配置 → 生成」设置 Esperanta MCP 地址、Token 和 Webhook 签名密钥。在 Code 目录运行 `npm run generation -- serve` 启动 Worker 及 HTTP 回调接收端，然后在「任务数据 → 新建生图任务」填写参考图 URL，从 Esperanta 实时列表选择生成策略。Worker 离线时先入库，启动时仅恢复尚未尝试提交的任务。之后由 Webhook 更新进度。「查看生图任务」读取本地最近 20 条；选择任务后可显式「查询上游状态」，每次只查一次。当前本机回调为 `https://127.0.0.1:4317/webhooks/esperanta`。Code/.env 中的 APOLLO_CALLBACK_TLS_CERT 和 APOLLO_CALLBACK_TLS_KEY 分别指定证书与私钥（相对路径以 Code 目录为基准）。同机 Esperanta API 启动时，通过 NODE_EXTRA_CA_CERTS 指向 APOLLO 下 .runtime/callback-tls/ca.pem 的绝对路径。证书文件仅存本机。运行 `node --env-file=.env generation/local-check.mts` 可用临时集合验证本地流程。
