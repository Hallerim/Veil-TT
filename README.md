# Veil-TT (v1.6.0)

兼容 **TauriTavern（TT 酒馆）**、**原版 SillyTavern** 与 **咕咕酒馆（GuGu Universe）** 的**全自动反全知**防读心、防剧透扩展，原生支持 **Gemini Decisions API**（`gemini-decision-1` / `gemini-decision-2`，0 输出 Token），同时支持 **OpenAI Chat 兼容模式**（任意便宜快模型如 Flash-Lite / GPT-4o-mini / DeepSeek / 本地模型即可零门槛开箱即用）。

## 主要功能
1. **开箱即自动反全知（MVU + 柏宝书 + 主流数据库 + WTracker 五源联动）**：默认开启自动发现，无需手动填表——自动只读联动 **MVU 变量**、**柏宝书（ST-BaiBai-Book）**、**龙血玄黄 / ACU 数据库（AutoCardUpdaterAPI）**、**记忆增强表格（st-memory-enhancement）** 与 **WTracker**，从结构化快照、摘要和表格中提取角色姓名、称呼、在场状态及地点（严格按白名单取字段），支持 48 人大账本热路径动态聚焦、繁简同名与外号分身自动归并、手动合并角色及智能秘密生命周期管理，随 Swipe / 删除 / 编辑无损回滚。
2. **防读心、世界书隔离盾与 Swipe 自动纠偏闭环**：AI 回复完成后自动检查越权泄密、偷听最近三条用户消息里的内心独白与平行场景串台（也支持在「泄密审计」页一键手动复审最新回复并查看最近认知变更时间线）；抓到严重越权时发出轻量提示，并在你点击刷卡（Swipe）重生成时自动注入脱敏纠偏约束，压制重复穿帮。
3. **双协议自适应（Decisions + OpenAI Chat 兼容）与全量拉取模型**：接口支持直接填通用 Base URL（如 `https://域名` 或 `https://域名/v1`），一键拉取远端全部模型并自带实时搜索筛选；模型名含 `decision` 自动走原生 Decisions（0 输出 Token），普通聊天模型自动切换 OpenAI Chat 结构化 JSON 判别（亦支持强制指定协议，甚至主模型与精审模型跨协议混搭）。三端自适应存储与路由：
   - **TauriTavern**：使用原生扩展存储与 `/proxy/` 通道；
   - **原版 SillyTavern**：使用原生 IndexedDB 持久化账本与独立凭据仓（不占 `localStorage` 配额），网络默认优先直连，自动对接 `worldNames` / `loadWorldInfo` 与 `WORLD_INFO_ACTIVATED`；
   - **咕咕酒馆（GuGu Universe）**：使用原生 IndexedDB + 移动端全屏响应式面板 + `/proxy/` 转发与 `registerSlashCommand` / `generate_interceptor` 原生挂载。
4. **可视化知情权矩阵 & 原生世界书防泄密隔离盾**：支持手动微调角色知情阶段、编辑角色外号、单格锁定、多世界书与 MOD 书自动加载与词条内容预览；原生世界书激活若触发未公开敏感设定（含换词表述检测），实时自动注入脱敏 `<WORLDINFO_ISOLATION_GUARD>` 隔离约束，不剧透真相也能拦住角色借世界书全知。
5. **统一只读语义总线 (`window.VEIL` / `veil`)**：供 EJS 模板与 MVU 脚本读取脱敏后的实时状态（`VEIL.knows()`、`VEIL.knowsTruth()`、`VEIL.suspects()`、`VEIL.isCombatActive()`）。

## 安装
- **TauriTavern / 原版 SillyTavern（酒馆内一键安装，推荐）**：
  打开酒馆的 **扩展 → 安装扩展**，粘贴仓库链接直接下载安装：
  `https://github.com/Hallerim/Veil-TT`
- **咕咕酒馆（GuGu Universe）**：
  在扩展管理中通过 Git 链接导入 `https://github.com/Hallerim/Veil-TT`，或下载仓库 ZIP 包直接导入安装。
- **手动安装**：
  将仓库解压到对应酒馆的第三方扩展目录（如 `extensions/Veil-TT/` 或 `public/scripts/extensions/third-party/Veil-TT/`），确保 `manifest.json` 位于文件夹根目录，重载即可。

## 快速上手
1. 点击输入框左侧**魔术棒菜单 → Veil 帷幕**（咕咕酒馆自动同步到顶栏「快捷栏」），或在扩展抽屉点击 **打开工作台** / 输入 `/veil`。
2. 切换到 **接口配置**，点击 **Google 官方 API** 或 **自定义 API 接口** 预设，填入通用 API 地址（如 `https://域名/v1`）和 API Key，点击 **拉取模型** 一键选择主模型与精审模型。
3. 确认已勾选 **启用 Veil** 与 **全自动反全知**，点击 **保存配置**，直接开始对话即可自动生效。

- 「角色与秘密」支持合并角色，以及归档、恢复秘密和撤销上次账本操作。归档保留知情记录，并暂停该秘密的探针与认知投影。长局探针优先覆盖手动添加、近期提及和刚捕获的秘密。
- 换场时可在「角色与秘密」点击「全部离场」，再次确认后让当前分支的非玩家角色离场，并解除旧的在场强锁。可用「撤销上次账本操作」恢复。外部名录明确标记旧角色在异地时，Veil 会优先复核其在场状态。
- 外部名录有人物时，正文中的陌生候选需使用显式说话人格式，或在最近消息中独立出现至少两次，才能进入语义验真。
- 在「状态总览」或「角色与秘密」点击「同步外部名录预览」，即可查看从五源读取到的姓名与来源。矩阵支持横向滑动，表头以「名录」和「自动」标记角色来源，手动添加的角色无标记。
- OpenAI Chat 兼容模式支持文本分片和数字、布尔字符串。思考分片和思考标签会被跳过，缺项或非法数值会报告答卷失败。
- 「接口配置」提供三档投影语气、配置导入和导出，以及可选的 L3 自动重生成。自动重生成默认关闭，每条分支的同一用户楼最多请求一次。再次检出 L3 时，纠偏规则仍可用于手动刷卡。
- 「世界书」可在本地扫描多本已加载书籍的剧透风险。点击结果会定位词条并预填秘密，点击保存后才写入绑定。
- 「状态总览」的「复制诊断信息」包含协议、模型、开关、名录与账本计数和近期事件码。报告隐藏自定义模型名、地址、凭据和剧情内容。

## 本地测试
本项目使用纯原生 ESM JavaScript，无第三方构建依赖，支持直接使用 Node.js 运行单元测试与回归套件：

```bash
node --test tests/engine.test.mjs tests/redteam.test.mjs
```

## 致谢与独立声明
- 感谢 **SillyTavern**、**TauriTavern**、**GuGu Universe（咕咕酒馆）**、**TavernHelper / MVU**、**ST-BaiBai-Book（柏宝书）**、**AutoCardUpdaterAPI（ACU/数据库生态）** 与 **st-memory-enhancement（记忆增强表格）** 社区生态提供的公开扩展与只读数据接口，以及 **Google Gemini Decisions API** 提供的语义判别能力。
- 本项目为独立原创的第三方社区扩展，仅在运行时通过公开接口与上述宿主及服务进行互操作，不包含第三方项目源码，亦与上述项目、社区及 Google 无官方隶属关系；相关名称与商标归各自所有者所有。

## 开源协议
本项目基于 [MIT License](./LICENSE) 开源。
