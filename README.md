# Veil-TT (v0.3.2)

面向 **TauriTavern（TT 酒馆）** 的**全自动反全知**角色认知与防泄密扩展，基于 Google Gemini Decisions API，同时支持 **`gemini-decision-1`** 与 **`gemini-decision-2`**。

## 主要功能
1. **开箱即自动反全知**：默认开启自动发现，无需手动填表——自动从角色卡与对话中识别活跃 NPC、追踪在场/离场状态、捕获私密事件与平行幕后场景，自动隔离玩家内心独白与非现实层（回忆/梦境/OOC），离场角色回归后自动屏蔽其不在场时发生的内幕，并随 Swipe / 删除 / 编辑无损回滚。
2. **角色知情权矩阵（支持人工精调）**：自动捕获的人物与秘密均可随时查看、切换认知阶段、单格锁定、删除拉黑或导入导出 JSON 备份，也支持手动录入复杂多级线索剧本。
3. **生成后越权与读心审计**：AI 回复完成后自动检查越权泄密、读心术与平行视口穿帮；支持**快慢双模型分工**（生成前热路径用 `gemini-decision-1` 保速度，生成后精审可选 `gemini-decision-2` 提精度）。
4. **原生世界书按需加载与防泄密审计**：启动毫秒级拉取书单、按需单本加载词条（支持接管 `[原生停用]` 词条），支持按聊天隔离秘密门控与原生激活泄密审计。
5. **统一只读语义总线 (`window.VEIL` / `veil`)**：供 EJS 模板与 MVU 脚本读取脱敏后的实时观测结果（`VEIL.knows()`、`VEIL.knowsTruth()`、`VEIL.suspects()`、`VEIL.isCombatActive()`）。

## 安装

- 在 TauriTavern 打开 **扩展 → 安装扩展**，粘贴 `https://github.com/Hallerim/Veil-TT`，按提示完成安装。
- 手动安装时，将仓库解压到 TauriTavern 数据目录下的 `default-user/extensions/Veil-TT/`，确认 `manifest.json` 直接位于 `Veil-TT/` 内，然后重载 TauriTavern。[TauriTavern 扩展目录说明](https://github.com/Darkatse/TauriTavern/blob/main/ExtensionDEV.md#11-扩展目录)

## 快速上手
1. 在右侧扩展抽屉点击 **打开工作台**（或输入 `/veil`），切换到 **接口配置**。
2. 点击 **Google 官方 API** 或 **自定义反代 / 中转网关** 预设，核对端点地址并填入 API Key（独立保存在 TT 安全表，不写入 `localStorage`）。
3. 确认已勾选 **启用 Veil** 与 **全自动反全知**，点击 **保存配置**，直接开始对话即可自动生效。
