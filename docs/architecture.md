# 技术文档

本文说明搜索请求怎样发出、工具怎样提供给 Agent，以及修改时要遵守的约束。

## 文件布局

| 路径 | 内容 |
| --- | --- |
| `contract.ts`、`server.ts`、`web.tsx`、`messages.ts` | `posvdm.web-search.tools` 这种 Agent 工具：开关、设置页和记录里的卡片，用 Roam 的 `toolSwitches` 系列函数实现 |
| `worker.ts` | 会话进程里的入口，按开关和模型提供两个工具 |
| `url-context-offer.ts` | 判断会话是否提供 `url_context` |
| `tools.ts` | 工具的参数、说明和错误信息 |
| `request.ts` | 发送一次搜索 |
| `native/` | 各协议的请求体、来源解析和结果格式，大部分移植自 pi-web-search |

## 请求

搜索通过 `api.models.stream()` 发出，和对话请求走同一条路：Roam 找到模型提供商登记的请求代码（`ModelProviderCode`），由它取得登录、拼接网址、加上配置的请求头和 `compat`。插件只使用 pi-ai 提供的三个选项：

- `onPayload`：把请求体换成搜索请求。保留 pi-ai 为 Anthropic 生成的 `system`（订阅登录必需）、`betas` 和 `fallbacks`。
- `onProviderStreamEvent`：读取供应商的原始事件。pi-ai 整理后的回答不含来源。
- `fetch`：记下请求头里的值，供错误信息脱敏；HTTP 出错时保留服务返回的原文。请求本身原样转交。

约束：

- 不读取 `model.baseUrl` 拼接网址。它的含义由模型提供商决定，例如 pi-endpoints 给出的是不带 `/v1` 的服务根地址。
- 不把请求改发到其他地址，否则会绕过模型提供商的地址检查。因此不支持 DeepSeek 和 Ollama Cloud。
- 3xx 响应原样交还，由模型提供商的请求代码决定是否跟随。
- 使用 `stream()`，不使用 `streamSimple()`。后者会让 Roam 把搜索当成对话请求来保持提示缓存。
- 供应商的身份以 `onPayload` 收到的模型为准，那里的 `provider` 是 pi-ai 的供应商 id；其他地方的 `provider` 是模型提供商在 Roam 里的编号。

会话的思考档位只用于 OpenAI 的请求，按模型的 `thinkingLevelMap` 转换。关闭思考时不发送 `reasoning`，因为部分模型拒绝 `none`。

## `url_context` 的提供范围

Roam 的工具注册在会话上，同一会话的对话共用一份，不能按对话的模型分别隐藏。`UrlContextOffer` 从 `SessionSettings` 取得会话和各对话选择的模型，向 `SessionModels` 读取它们的协议，只要有一个支持就提供。模型或模型提供商变化时重新判断。调用时按发起对话的模型再检查一次。

## 脱敏

Roam 自带的模型提供商会清理错误信息里的密钥，其他插件的不一定会，而且 `request.ts` 保留的 HTTP 错误原文不经过它们。`native/secrets.ts` 因此把请求头里除固定用途以外的值都从错误信息里去掉；密钥短到无法可靠去除时，整段不显示。

## 与 pi-web-search 的差异

- 不支持 DeepSeek、Ollama Cloud 和 Antigravity，不读取 `web-search.json`。
- 失败的结果标为错误（`isError`），文字内容相同。
- OpenAI 的回答分成多段时，段间空一行，引用编号按所在段落计算位置。pi-web-search 按整篇计算，编号会插到错误的位置。
- 结果的详情不含供应商原始数据，以免会话记录过大。
- 解析 Google 来源的跳转链接最多用 10 秒，超时保留原链接。

## 测试

- `test/tools.test.ts`：用 pi-ai 真实的请求代码访问本机的假服务，覆盖请求体、来源、取消、脱敏和不支持的模型，以及自己拼接网址的模型提供商。
- `test/session.test.ts`：启动真实的 Roam 服务和会话进程，把插件复制进插件目录，验证登录、切换模型和开关。
- `test/links.mjs`：在 Windows 上让 `pi-roam plugin check` 使用目录联接。普通账户没有创建符号链接的权限，直接运行会报 `EPERM`。

开发依赖使用 1.11.0。升级依赖或改动请求部分后，也要在 1.10.0 上运行测试，它是 `peerDependencies` 允许的最低版本，npm 上没有发布，需要从已安装的 Roam 里复制 `node_modules`。
