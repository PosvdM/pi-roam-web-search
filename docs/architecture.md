# 技术文档

本文说明搜索请求怎样发出、工具怎样提供给 Agent，以及修改时要遵守的约束。同一个 npm 包包含两个入口：pi 扩展 `pi/index.ts`（`package.json` 的 `pi.extensions`）和 Pi Roam 插件（根目录的 `plugin.json`）。下文把两者统称为宿主。

## 文件布局

| 路径 | 内容 |
| --- | --- |
| `contract.ts`、`server.ts`、`web.tsx`、`messages.ts` | `posvdm.web-search.tools` 这种 Agent 工具：开关、设置页和记录里的卡片，用 Roam 的 `toolSwitches` 系列函数实现 |
| `worker.ts` | 会话进程里的入口，按开关和模型提供工具 |
| `url-context-offer.ts` | 按主对话的模型判断会话是否提供 `url_context` |
| `tools.ts` | Roam 的工具 |
| `pi/index.ts` | pi 的工具和它们在终端里的显示 |
| `pi/url-context-tool.ts` | 按 pi 会话的模型决定是否提供 `url_context` |
| `names.ts` | 共用：工具的名称、参数说明和描述 |
| `answer.ts` | 共用：一次工具调用的结果和错误信息 |
| `request.ts` | 共用：发送一次搜索 |
| `fetch/` | 共用：网页下载、Chrome 读取、HTML 转 Markdown、定位和分页 |
| `scripts/parser.mjs` | 构建随包分发的 HTML 解析器和浏览器脚本 |
| `native/` | 共用：各协议的请求体、来源解析和结果格式，大部分移植自 pi-web-search |

共用的文件运行时不能导入任何一方的包，只能 `import type`：在 pi 里没有安装 Roam，手动装进 Roam 的插件也没有 `node_modules`。需要宿主的函数时由入口传入，例如 `Ask.clampThinkingLevel`。`test/pi/package.test.ts` 检查两个入口实际加载的包。

## 读取网页

`web_fetch` 在执行工具的进程里运行，不读取模型配置。两个宿主共用 `fetchPages` 选择加载方式，再交给 `readPages` 处理。默认 `direct` 不调用浏览器。每页的序号从 1 开始，与 `urls` 顺序一致。一个页面失败不影响其他页面，全部失败才把整次调用标为错误。取消会中止整批请求。

- `fetch/download.ts` 每一跳都检查协议、端口、凭据及全部 DNS 结果。只连接本次解析通过的公网 IP，保留原站的 Host 和 TLS 服务器名，最多跟随 5 次重定向。pi 启动后会根据 `httpProxy` 设置代理环境变量。通过代理访问时，插件按请求创建带 `proxyEnv` 的 HTTPS Agent。明文 HTTP 代理会根据 Host 重新构造请求地址，不能保证固定 IP，所以使用代理时只接受 HTTPS。域名始终在本机解析，不把被阻止的地址交给代理重新解析。只在响应明确标有 `cf-mitigated: challenge` 时提示 Cloudflare 验证，普通 403 保留原状态。下载限时 20 秒，按解压后的字节数限制大小。
- `fetch/html.ts` 用事件解析器读取 HTML，优先取 `main`，没有可读的 `main` 时取整页静态文本。忽略脚本、样式和导航等内容，解析相对链接，不下载子资源。提取不使用浏览器的布局和 CSS，结果不一定和渲染后相同。解析器限制标签嵌套深度、单层文本长度和各层累计处理量，深度嵌套的大文档可能在下载完成后触发处理上限。
- `fetch/read.ts` 在提取后的文本上按 Unicode 码点计算位置。`keyword` 按字面匹配，最长 200 个字符，返回首次匹配附近的片段。多页平分 10000 个字符和 1800 行，给标题和状态留出空间。续读会重新读取页面，网页变化时位置可能移动。网页内容不可信，不能当作工具指令。
- `scripts/parser.mjs` 用 esbuild 将 htmlparser2 的 `Parser` 和 entities 的解码表打包到 `fetch/parser.js`，同时附上许可证。`fetch/snapshot.ts` 单独编译成在 Chrome 里运行的脚本，作为字符串一起导出，避免依赖宿主的模块加载器。`npm run build` 生成该文件，检查、测试、打包前也会生成。升级依赖时核对产物包含的第三方代码和许可证。

### 浏览器读取和确认

`browser` 和 `chrome` 每次只读一个网址，最多 2048 个字符。`fetch/browser.ts` 通过 Roam 的 `api.executeTool` 或 pi 的 `ctx.executeTool` 调用当前对话有权使用的 Chrome DevTools MCP。pi 通过 `reachesTools` 等待对应的 MCP 注册，Roam 为嵌套调用指定命名空间和键。恢复等待确认的调用时，Durable 要求每次嵌套调用有稳定的键，每个 MCP 方法在一次读取中只调用一次。宿主不提供对应工具、用户拒绝或读取失败时，插件不会更换浏览器。

- `browser` 调用 `chrome-blank` 的 `new_page`，用本次生成的 `isolatedContext` 识别新页，结束时尝试 `close_page`。中断时可能留下临时页。
- `chrome` 在调用 `chrome-mine` 前逐次确认。pi 用 `ctx.ui.confirm`，没有交互界面就拒绝。Roam 用 `contract.ts` 的 `ChromeRead`，请求由 `server.ts` 注册，`web.tsx` 显示表单。`tools.ts` 把请求编号和网址记在本次工具任务里，用 `RequestSettled` 等待会话管理员的答复。只有明确允许且网址未变才继续。确认后预留 75 秒供 Chrome 连接和读取，提取正文最多用其中 20 秒。`list_pages` 的结果只用于匹配唯一的完整网址，其他标签页不放进 `web_fetch` 的返回值。宿主可能记录嵌套工具的结果。
- 两种模式都会检查输入网址和本机 DNS。浏览器自行解析域名、执行脚本、加载子资源和跟随跳转，不能像 `direct` 那样固定每跳的 IP。`evaluate_script` 在读取正文前核对 `location.href`，页面地址变更时拒绝读取。临时页跳转时提示目标站点和路径，不展示查询参数和片段。临时页能取得导航状态码时，HTTP 4xx 和 5xx 作为失败处理。日常 Chrome 的页面可能在导航后切过路由，不用首次导航的状态码判断当前内容。脚本跳过表单值，短暂等待常见加载占位符消失，只返回简化的 HTML。临时页保留因渐显动画或弹窗而透明或标有 `aria-hidden` 的排版内容；日常 Chrome 跳过这些元素。宿主检查大小后按静态网页的方式提取 Markdown，在本机匹配关键词和分页。加载判断是启发式的，不能证明所有内容都已出现。

## 搜索请求

搜索通过宿主的模型接口发出，和对话请求走同一条路：Roam 用 `api.models.stream()`，pi 用 `ctx.modelRegistry.stream()`，两者的参数和行为相同。宿主找到模型提供商登记的请求代码，由它取得登录、拼接网址、加上配置的请求头和 `compat`。搜索只使用 pi-ai 提供的三个选项：

- `onPayload`：把请求体换成搜索请求。保留 pi-ai 为 Anthropic 生成的 `system`（订阅登录必需）、`betas` 和 `fallbacks`。
- `onProviderStreamEvent`：读取供应商的原始事件。pi-ai 整理后的回答不含来源。
- `fetch`：记下地址和请求头里的值，供错误信息脱敏；延长等待时间；复制一份 HTTP 错误的正文。请求的内容不变，响应原样交还。

约束：

- 不读取 `model.baseUrl` 拼接网址。它的含义由模型提供商决定，例如 pi-endpoints 给出的是不带 `/v1` 的服务根地址。
- 不把请求改发到其他地址，否则会绕过模型提供商的地址检查。因此不支持 DeepSeek 和 Ollama Cloud。
- 所有响应原样交还给模型提供商的请求代码，由它决定是否跟随跳转、遇到 401 时是否重新登录再试。只有整次调用最终失败时，才使用最后一次 HTTP 错误的正文。请求代码报告的是另一个原因（如重新登录失败）时，先显示该原因，再附上 HTTP 错误。
- 调用的取消信号总是合并到请求里，因为请求代码可能换用自己的信号。
- 使用 `stream()`，不使用 `streamSimple()`。后者会让 Roam 把搜索当成对话请求来保持提示缓存。pi 的虚拟模型只能用 `streamSimple()` 请求，因此不支持。
- 供应商的身份以 `onPayload` 收到的模型为准，那里的 `provider` 是 pi-ai 的供应商 id；其他地方的 `provider` 是模型提供商在宿主里的编号。

会话的思考档位只用于 OpenAI 的请求，按模型的 `thinkingLevelMap` 转换。关闭思考时不发送 `reasoning`，因为部分模型拒绝 `none`。判断要在换算档位之前，否则不能关闭思考的模型会被换算成最低档。

### 等待时间

Node 的 `fetch` 在 5 分钟没有数据时放弃请求，响应头之前和正文的两段数据之间都是如此，pi-ai 的 `timeoutMs` 无法延长它。`native/patience.ts` 通过 `fetch` 的 `dispatcher` 选项把这两个限制设为 15 分钟，再转交给进程原有的 dispatcher，因此代理设置仍然有效。Google 的 SDK 用同样的方法取消限制。

undici 有新旧两种 dispatcher 接口，互不接受对方的 handler。pi 加载的 undici 比 Node 24 自带的新，进程里会同时有两种 dispatcher，而 `fetch` 仍使用旧接口，因此按每个请求的 handler 选择，不按 Node 的版本或 dispatcher 是否存在来选。Node 不提供全局 dispatcher 时，仍按 5 分钟处理。

### 重启

Roam 的工具都不设 `replay: "safe"`。搜索是付费请求，重启后自动重做会在用户不知情时再次收费；不设时，Agent 收到搜索被中断的结果。

## 回答和引用

正文的编号必须与 Sources 的条目对应。各协议都先把来源加入 `SourceList`（解析跳转、规范化地址、去重、排除压缩包等不是网页的地址），再用它返回的编号插入标记。列表确定后不再排序或过滤，没有列入的来源不插编号。没有正文时不插编号，否则只有编号的结果会被当成回答。

- **OpenAI**：回答按 `output_index` 和 `content_index` 分段，引用位置从所在段落的开头算起。GitHub Copilot 的每个事件带有不同的 `item_id`，因此只在没有 `output_index` 时才使用它。最终响应里的条目按文字匹配到段落，因为有的网关会省略部分条目，使序号改变。
- **Gemini**：引用位置按 UTF-8 字节计算。元数据可能分几次到达，最后还可能跟一个空对象，因此合并所有片段。Google 的 SDK 会丢弃 `url_context_metadata` 这种写法，读取网址时从响应正文的副本里读取它。
- **Anthropic**：搜索词在 `input_json_delta` 里分段到达，`content_block_start` 里的 `input` 通常是空对象。
- **Grok**：正文自带 `[[n]](网址)`，编号改为列表里的编号。

默认模式没有收到流式文字时，使用最终消息里的文字；仍然没有时返回错误，并保留用量。

### 只返回搜索结果

`resultsOnly` 只改变插件的输出，搜索请求仍由同一个模型处理，计费方式不变。`answer.ts` 不转发生成过程中的回答，`native/list.ts` 按网址合并供应商返回的结构化记录。合并时忽略 `utm_*` 参数和普通页内锚点，保留 `lang` 等查询参数和 `#/`、`#!/` 路由。展示时使用首次出现的网址，排除非 HTTP(S) 链接和带登录凭据的地址。OpenAI 的 `action.url` 只是操作目标，只有它出现在搜索结果或引用里时才列出。摘要取自供应商的片段或 Anthropic 的 `cited_text`，不拿 Gemini 的 `groundingSupports.segment.text` 当原文，因为它是回答中的一段。仅有链接没有回答时仍可返回列表；只有回答没有结构化链接时报错。

### Roam 工具开关

开关名同时出现在工具类型的契约和每个设置项保存的值里。两处都要升版本：`contract.ts` 用 `evolve` 更新 `disabled`、`switchTool` 和创建参数，`server.ts` 的 `migrate` 保留旧开关，并在 `web_search` 关闭的地方默认关闭 `web_fetch`。之后可独立开关。

## `url_context` 的提供范围

### pi

pi 的每个会话有自己的工具列表和模型，子代理也是单独的会话，因此只看会话当前的模型。`UrlContextTool` 在会话开始、切换分支和切换模型时用 `setActiveTools()` 增减这个工具。它只恢复由自己移除的工具，用户或其他扩展停用的不恢复。

重新打开会话或切换分支时，pi 按会话记录恢复工具列表，记录里看不出工具是由谁移除的。因此移除和恢复时用 `appendEntry()` 在会话里记一条 `pi-roam-web-search.url-context`，之后按当前分支上最后一条判断。这种记录不发给模型。pi 到下一次发消息时才把工具的变化写进会话记录，因此最后一条是“已恢复”，而其后没有用户消息，会话记录也没有提到这个工具时，仍按由自己移除处理。两种记录都没有时，pi 会启用这个工具，打开会话时不追加记录，以免只是打开旧会话也改动文件。执行 `/reload` 时，pi 会重新启用扩展注册的工具，再由 `session_start` 判断。

### Roam

Roam 的工具注册在会话上，同一会话的对话共用一份，不能按对话的模型分别隐藏。工具列表在提示词的最前面，每次变化都可能使主对话的整段缓存重新写入，因此只由主对话的模型决定，子代理和分支不影响它。调用时按发起对话的模型再检查一次。

`UrlContextOffer` 从 `SessionSettings` 取得主对话的模型，向 `SessionModels` 读取它的协议。Roam 同时调用 `effect` 和 `ready`，不保证先后，设置变化的通知也可能晚于 `ready`，因此 `ready` 先核对当前的设置，再等到按当前设置和模型列表完成的读取。提供商列表、主对话所用提供商的模型列表或其刷新时间变化时重新读取。`UrlContextOffer` 只保留一个读取，即按当前情况所做的那个。情况变化时用新的读取替换它，被替换的读取返回后不起作用；读取返回时还会先核对当前的设置。修改时不要另外保存“上次的答案”再与它比较，否则快速来回切换模型时，晚到的读取会覆盖正确的答案。

工具被隐藏或 `url_context` 的开关关闭时，不订阅模型，也不参与 `ready`。Roam 对同一个 part 只运行一次 `effect`，因此始终提供 `effect`，由 `want` 决定是否订阅。订阅异常结束时不再等待，下次调用 `ready` 时重新订阅。

只修改某个模型的协议而模型列表不变时，要到下次切换模型或会话进程重启后才生效，因为公开接口不通知这种变化。

## 脱敏

Roam 自带的模型提供商会清理错误信息里的密钥，其他插件的不一定会，而且 `request.ts` 保留的 HTTP 错误原文不经过它们。`native/secrets.ts` 因此自行处理，长度规则与 Roam 的 `held-provider.ts` 相同：

- 除协议固定使用的请求头以外，所有请求头的值都去掉；短于 4 个字符时无法可靠去除，整段不显示。
- `User-Agent`、`X-Title` 等标明客户端的请求头只去掉 8 个字符以上的值，因为 pi 自己会填入 `pi` 这样的短名称。pi-ai 增加这类请求头时要同步加入列表，否则短值会使所有错误都不显示。
- `Cookie` 按每一项的值处理，短值连同名称一起去掉，不会使整段不显示。`Authorization` 类请求头还单独去掉第一个词之后的部分。
- 地址里的用户名、密码和名称像密钥的查询参数也去掉。
- 每个值同时匹配原文、百分号编码和 JSON 转义（包括 `\/` 和 `\u0026`）的写法。连续的反斜杠作为整体匹配、不回溯，避免反斜杠很多的错误正文耗费大量时间。值过长、正则引擎无法处理时，整段不显示。

先对全文脱敏再截断，否则跨过截断处的密钥无法识别。pi-ai 已经截断的错误，另外去掉末尾残留的密钥开头。

## 与 pi-web-search 的差异

- 不支持 DeepSeek、Ollama Cloud 和 Antigravity，不读取 `web-search.json`。
- Roam 里的 `url_context` 只在主对话使用 Gemini 时提供。
- 失败的结果标为错误（`isError`）。没有得到回答时返回错误，不返回 “No answer available.”。
- 回答不完整时注明原因，拒答的内容会显示。
- 引用编号与 Sources 一致，同一网址只列一次。pi-web-search 的 Gemini 编号按搜索结果的顺序、来源按引用的顺序，过滤来源后编号也不更新。
- OpenAI 的回答分成多段时，段间空一行，引用编号按所在段落计算位置。pi-web-search 按整篇计算，编号会插到错误的位置。
- 模型自己写了 “## Sources” 时，编号对应的列表以 “## Cited Sources” 列出，pi-web-search 会省略它。
- Gemini 分几次给出的元数据合并使用，pi-web-search 只保留最后一次。
- 详情里有 Claude 的搜索词，不含供应商原始数据，以免会话记录过大。
- 解析 Google 来源的全部跳转链接，最多用 10 秒，超时保留原链接。pi-web-search 只解析前 20 个，没有时限。

## 测试

- `test/fetch.test.ts`：用本机代理和模拟响应检查代理设置、公网地址限制、重定向、取消、解压上限、验证页、Markdown、关键词和批量分页。
- `test/browser.test.ts`：检查标签页匹配、可见正文、加载占位和临时页清理。两端的会话测试用 `test/chrome.mjs` 模拟 Chrome DevTools MCP，不连接真实浏览器。
- `test/upgrade.test.ts`：先用 v1 的开关定义写盘，再用当前插件读取同一份数据并操作开关。
- `test/tools.test.ts`、`test/answers.test.ts`、`test/requests.test.ts`：经 `test/call.ts` 用 pi-ai 真实的请求代码访问本机的假服务，分别覆盖请求体和不支持的模型、回答和引用、脱敏和等待时间等请求过程。
- `test/url-context-offer.test.ts`：模拟 Roam 的调用顺序，检查 `url_context` 的判断和就绪时机。
- `test/session.test.ts`：启动真实的 Roam 服务和会话进程，把插件复制进插件目录，验证登录、切换模型、开关、Chrome 请求的同意和拒绝、搜索途中的重启。
- `test/pi/extension.test.ts`：启动真实的 pi 会话，按 pi 的方式加载扩展，由本机的假模型调用工具，验证搜索、错误、截断、中止，以及 `url_context` 在切换模型、重新打开会话和切换分支时的增减。
- `test/pi/package.test.ts`：检查版本号一致、两个入口只加载各自宿主提供的包。
- `test/links.mjs`：在 Windows 上让 `pi-roam plugin check` 使用目录联接。普通账户没有创建符号链接的权限，直接运行会报 `EPERM`。

`npm test` 只运行 `test/` 根目录的测试，需要 Roam 要求的 Node.js 版本。`npm run test:pi` 运行 `test/pi/`，检查工作流在 Node.js 22.19 和 24 上各运行一次，因为不同版本自带的 `fetch` 使用的 dispatcher 接口不同。

开发依赖使用 1.11.0。升级依赖或改动请求部分后，也要在 1.10.0 上运行测试，它是 `peerDependencies` 允许的最低版本，npm 上没有发布，需要从已安装的 Roam 里复制 `node_modules`。

## 发布流程

npm 包由 GitHub Actions 通过 npm 的 Trusted Publishing（OIDC）发布，不使用 npm 令牌：

1. 用 `npm version <版本> --no-git-tag-version` 修改 `package.json` 和 `package-lock.json` 的版本号，把 `plugin.json` 的 `version` 改成相同的值，提交并推送到 main。
2. 在这个提交上创建 GitHub Release，标签写成 `v<版本>`，如 `v0.1.0`。
3. Release 发布后触发 `.github/workflows/publish.yml`：运行检查和两组测试，确认标签、`package.json` 和 `plugin.json` 的版本一致，然后运行 `npm publish`。

npm 上的 Trusted Publisher 配置为 GitHub Actions、`PosvdM/pi-roam-web-search`、工作流文件 `publish.yml`、不指定环境。修改工作流文件名后，要在 npm 上删除旧配置并重建。

`package.json` 的 `files` 决定包里有哪些文件。在根目录以外新增运行时要用的文件夹时，要同步加入。
