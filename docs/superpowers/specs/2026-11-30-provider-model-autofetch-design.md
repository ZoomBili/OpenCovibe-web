# 供应商模型自动获取与分组选择（Codex + Claude）

日期：2026-11-30
状态：已实现（opencovibe-web 0.3.9）
实现记录：
- 后端 `list_provider_models` 位于 `commands/diagnostics.rs`，dispatch/api 已接通。
- 前端供应商模型状态与分组在 `stores/cli-info.svelte.ts`；设置页/聊天页负责设置来源和轮询。
- 刷新间隔在“自动获取”区域配置（5–3600 秒，默认 20），持久化在凭据上。
- Codex 聊天切换供应商模型时同步写回 `codex_provider.model`。
- Codex 元数据：`list_provider_models` 每次拉取时把网关元数据写成
  `~/.opencovibe/codex-model-catalogs/<hash>.json`（`{"models":[...]}`），spawn 时传
  `-c model_catalog_json="<path>"`；文件不存在或缺少当前模型时，`ensure_provider_catalog`
  会补一个保守条目（272k context），消除 Codex 的 “fallback metadata” 警告。
- 模型下拉显示原始 id（`value`），网关的友好名称只作为次要说明。

## 1. 意图

用户在 OpenCovibe 里配置第三方供应商后，模型名目前只能手填（Codex）或填三个档位（Claude），
而且聊天里的模型下拉只反映一部分来源。目标是：

- 供应商支持 `GET /v1/models` 时，设置页可以“自动获取”全部模型，不需要手填；
- 刷新间隔可在“自动获取”里配置（默认 20 秒），设置页与聊天下拉都按该间隔刷新；
- 聊天上方的模型下拉按来源分组，方便在供应商模型和 agent 内置模型之间选择；
- Codex 与 Claude 使用同一套后端拉取能力和相同的刷新配置。

## 2. 目标 / 非目标

目标：

- Codex 供应商：模型字段增加“自动获取”，下拉列出供应商返回的全部模型，保存具体模型，按配置间隔刷新。
- Claude 供应商：Opus / Sonnet / Haiku 三个档位变成下拉，选项来自自动获取；聊天下拉分
  “供应商 / 内置”两组，内置组是 Claude CLI 的 `default/opus/sonnet/haiku` 别名（通过档位环境变量映射）。
- 两个 agent 的聊天模型下拉都按来源分组，并按供应商配置的间隔刷新。
- “自动获取”区域提供刷新间隔（秒），默认 20，范围 5–3600；非法值回退 20。
- 拉取失败时不清空已有选择，保留上次成功结果 + 错误提示。

非目标：

- Codex 的内置模型组：当前没有原生 Codex 认证，内置模型必然 404，本版不做。
- 会话中途切换供应商/认证：Codex 的 `model_providers.*` 在进程启动时绑定，切换来源仍需新会话。
- 修改 Claude 的档位映射语义：`resolve_model_tiers` 保持现状。

## 3. 现状（实现依据）

- Codex 供应商模型存放在 `UserSettings.codex_provider.model`；模型目录来自 `codex app-server model/list`。
  上一版已把供应商 pin 的单个模型合并进目录，但只有一项。
- Claude 供应商模型存放在 `PlatformCredential.models`（1~3 个档位），在 spawn 时由
  `resolve_model_tiers` 注入 `ANTHROPIC_MODEL` / `ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU}_MODEL`。
- Claude 内置模型来自 CLI 的 `initialize` 控制响应（`default/opus/sonnet/haiku`），CLI 不可用时用
  `fallback_cli_info()`。
- `getModelsForAgent()`（`src/lib/stores/cli-info.svelte.ts`）是聊天下拉的唯一数据源：
  Claude 在第三方 platform 配置了 models 时用其替换内置列表；Codex 用 `model/list` + 供应商 pin。
- 没有通用的“从供应商拉模型”命令；`commands/diagnostics.rs` 已有 HTTP 客户端、鉴权头和 URL 拼接可参考。

## 4. 方案

浏览器不能直连供应商：CORS、API Key 暴露、局域网混合内容都不可控。唯一合理做法是后端代拉：

后端新增 `list_provider_models`，用 `base_url + api_key + auth_style` 请求模型列表；前端按配置的间隔调用。

## 5. 后端设计

### 5.1 新命令

`commands/diagnostics.rs`（或新增 `commands/provider_models.rs`，优先复用 diagnostics 的 HTTP/鉴权代码）：

```
list_provider_models({ baseUrl, apiKey?, authStyle? }) -> ProviderModelList
```

- URL：`base = baseUrl.trim_end_matches('/')`；若 `base` 以 `/v1` 结尾 → `{base}/models`，
  否则 → `{base}/v1/models`。覆盖 Codex（`.../v1`）、Claude（`.../anthropic`、裸 `host:port`）。
- 鉴权：
  - `authStyle = "bearer"` → `Authorization: Bearer <key>`（Codex 默认）；
  - `authStyle = "x-api-key"` → `x-api-key: <key>` + `anthropic-version: 2023-06-01`（Claude 的 `ANTHROPIC_API_KEY`）；
  - 空 key → 不带鉴权头（Ollama 等 keyless）。
- 10 秒超时；失败返回可读字符串错误（HTTP 状态 + body 摘要）。
- 解析兼容：`{"data":[{id, display_name?, displayName?, name?, description?}]}`、`{"models":[...]}`、裸数组。
  按 `id` 去重，保留供应商顺序。
- 返回：`ProviderModelList { models: [{ id, displayName?, description? }], fetchedAt }`。

### 5.2 数据契约

- Rust `CodexProviderCredential` 增加 `model_auto: bool`（`#[serde(default)]`，false 不序列化）
  与 `model_refresh_secs: Option<u32>`（缺省视为 20）。
- Rust `PlatformCredential` 增加 `models_auto: bool` 与 `model_refresh_secs: Option<u32>`（同上）。
- `src/lib/types.ts` 同步两个字段；运行 `bash scripts/check-serde-sync.sh`。
- 自动模式只影响 UI 与设置持久化；spawn 仍然使用保存下来的具体模型/档位，语义不变。

## 6. 前端设计

### 6.1 共享 store（`cli-info.svelte.ts`）

新增供应商模型状态：

- `providerSource`：`{ agent, baseUrl, apiKey, authStyle, refreshSecs } | null`；
- `providerModels`、`providerModelsError`、`providerModelsFetchedAt`、`loading`；
- `setProviderModelSource(source)`：配置或间隔变化时重置刷新定时器并清空旧列表；
- `refreshProviderModels(force)`：调用 `api.listProviderModels`，失败保留上次成功结果；
- `getProviderModels()` / `getProviderModelsError()`；
- `getModelsForAgent()` 组装分组结果（给 `CliModelInfo` 增加 TS-only 可选字段 `source: "provider" | "builtin"`）。

组装规则：

- Codex：
  - 有供应商 → `providerModels`（source=provider）；若供应商 pin 的模型不在列表里，补在最前；
  - 无供应商 → `model/list` 目录（source=builtin）。
- Claude：
  - 第三方 platform（`auth_mode=api` 且 platform 有 base_url/key）→ 供应商组 + 内置别名组；
  - 原生 anthropic / CLI auth → 只有内置别名组。
  - 供应商拉取失败时，供应商组回退到 `credential.models`（已保存的档位）。

### 6.2 设置页

Codex（连接 → 供应商）：

- 模型字段增加“自动获取”开关，持久化为 `codex_provider.model_auto`；
- 开启后：模型变为下拉，选项来自自动获取，默认第一个；下方显示“刷新间隔（秒）”输入，
  持久化为 `codex_provider.model_refresh_secs`（默认 20，范围 5–3600）；附“刷新”按钮、最后更新时间、错误提示；
- 按配置间隔刷新（仅自动模式且页面可见）；间隔修改后立即按新值重设定时器；刷新时保留仍然存在的当前选择；
- 关闭后恢复文本输入，行为与现在一致。

Claude（连接 → 平台凭据）：

- 模型区域增加“自动获取”开关，持久化为 `credential.models_auto`；
- 开启后：Opus/Sonnet/Haiku 三个输入变成下拉，选项来自自动获取，默认前三个（不足三个沿用
  `expandModelsToTiers` 规则）；下方显示“刷新间隔（秒）”，持久化为 `credential.model_refresh_secs`；
- 按配置间隔刷新（仅自动模式且页面可见）；间隔修改后立即按新值重设定时器；保留仍然存在的档位选择；
- 保存时仍用 `compressModelsFromTiers` 写入 `models`。

### 6.3 聊天模型下拉

- `SessionStatusBar` 与 `/model` 斜杠菜单都按 `source` 渲染分组标题：
  “供应商” / “内置”（新增 i18n key，en + zh-CN 同步）。
- 按当前生效供应商配置的 `model_refresh_secs` 刷新（缺省 20 秒）；页面隐藏时暂停，可见时立即刷新一次；
  深链/切换平台后使用新的间隔。
- 选择行为：
  - Codex 供应商模型：写 AgentSettings/run model，同时把 `codex_provider.model` 更新为该模型
    （否则 spawn 的供应商 pin 会覆盖选择）；
  - Claude 供应商模型：沿用现有 AgentSettings/run model 写入，`--model` 直接生效；
  - Claude 内置别名：写入别名，依赖已注入的档位环境变量映射到具体供应商模型。
- 供应商列表为空且拉取失败：保留已保存的模型/档位条目，不清空下拉。

## 7. 边界与错误处理

- 供应商不支持 `/models`：显示错误；自动模式下允许用上次成功列表/已保存值继续保存。
- 当前选择在刷新后消失：下拉仍保留该条目（标记为已保存但未在列表返回），不自动改用户选择。
- 多个页面同时轮询：store 内去重并发请求；页面卸载清理 interval。
- API Key 只在后端请求中使用，不写入日志。

## 8. 测试

- Rust：URL 拼接（含/不含 `/v1`）、鉴权头、三种响应形状解析、去重、空列表、HTTP 错误。
- 前端：`getModelsForAgent` 分组与回退（Codex 有/无供应商；Claude 第三方/原生；拉取失败回退已保存值）；
  设置页 auto 开关、间隔校验（5–3600，非法回退 20）与刷新合并逻辑（fake timers）。
- 回归：`npm test`、`npm run check`、`npm run i18n:check`、`bash scripts/check-serde-sync.sh`、
  `cargo test`、rustfmt。
- 手工：用当前 magpie（`/v1/models` 可通）验证 Codex 与 Claude 两个下拉、间隔修改后的刷新频率、断开网关后的回退。

## 9. 已确认的决定

- 用户：刷新间隔做成配置，放在“自动获取”区域（不是固定 20 秒）。
- 用户：Claude 采用“档位下拉 + 双组（供应商 / 内置别名）”。
- 用户：Codex 本版不做内置组（没有原生认证）。
- 用户：自动获取保存具体模型，不是空值。
- 我方：间隔默认 20 秒，范围 5–3600，非法值回退 20；持久化在各自供应商凭据上。
- 我方：刷新只在设置页/聊天页可见时运行；设置页仅自动模式轮询。
- 我方：Codex 选择供应商模型时同步写回 `codex_provider.model`。
- 我方：内置组（Claude）使用 CLI 返回的别名，不硬编码模型 id。

## 10. 留给实现者的细节

- 新命令放在 `diagnostics.rs` 还是独立模块，按现有 dispatch 组织选择。
- 分组标题的具体样式、下拉高度与移动端表现。
- 自动模式默认档位取供应商返回顺序前三个；是否允许恢复“手动模式”时保留自动选出的值。
