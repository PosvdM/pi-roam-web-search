# Provider Web Search / 供应商搜索

[pi](https://pi.dev) 扩展和 [Pi Roam](https://www.npmjs.com/package/@earendil-works/pi-roam) 插件，共用一个 npm 包，任选其一即可。联网搜索使用当前模型供应商的工具和已有登录，不用额外的搜索密钥。只想读网页原文时，可以让 Agent 从本机直接访问网址，不经过搜索服务。

供应商搜索移植自 pi 的 npm 插件 [pi-web-search](https://github.com/ttttmr/pi-web-search) 1.7.0。

## 工具

- `web_search(query, urls?, resultsOnly?)`：联网搜索并回答，附上来源。`urls` 最多 20 个，和搜索结果一起分析。设 `resultsOnly: true` 只返回供应商给出的网址、标题和可用的摘要。请求仍会调用模型并计费。
- `web_fetch(urls, mode?, offset?, limit?, keyword?)`：默认并行读取 1 到 5 个公开网页，也可以从 Chrome 读取一个页面。返回 Markdown 或纯文本，逐页标明范围、截断或失败原因。适用于所有模型。
- `url_context(query, urls)`：读取 1 到 20 个公开网址并回答问题。只支持 Gemini，仅在对话使用 Gemini 时提供（Roam 里看主对话的模型），可以读网页、文档、图片和 YouTube 视频。

例如，先用 `web_search` 搜索并列出网址，再用 `web_fetch` 在选定的页面里查找原话：

```json
{"urls":["https://nodejs.org/api/http.html"],"keyword":"request.end","limit":800}
```

`offset` 从正文第 1 个字符算起。`keyword` 查找从该位置开始的第一个匹配，不区分大小写。`limit` 默认每页 6000 个字符，最多 10000 个；多页平分 10000 个字符的总额度。续读时去掉 `keyword`，使用结果提示的下一个 `offset`。

`web_search` 和 `url_context` 使用发起调用的对话当前选择的模型。模型不支持搜索时返回错误说明，不会改用其他模型。回答里的编号 `[n]` 对应文末 Sources 的第 n 条；回答因长度上限或供应商暂停而不完整时，结果里会注明。

## 从 Chrome 读取（可选）

`web_fetch` 默认使用 `mode: "direct"`，不启动浏览器，也不会在失败后自动连接你的 Chrome。动态页面可以选择另外两种模式，每次一个网址：

- `browser`：用 `chrome-blank` 打开临时标签页，运行网页脚本，读取渲染后的正文，再尝试关掉这个标签页。适合只有页面框架、没有正文的网页。
- `chrome`：用 `chrome-mine` 读取日常 Chrome 中已经打开的标签页。先自行打开页面，按网站要求登录或完成验证，等正文显示后，再把地址栏里的完整网址交给 Agent。网址要唯一匹配，包括 `#` 后的部分。每次读取都需要在 pi 终端或 Roam 的请求卡片里确认，Chrome 还可能询问是否允许连接。插件不会在日常 Chrome 里打开、刷新或关闭页面。

例如，已打开 Node.js 文档时，按关键词读取这个标签页：

```json
{"urls":["https://nodejs.org/api/http.html"],"mode":"chrome","keyword":"request.end","limit":800}
```

两种模式都需要宿主提供 [Chrome DevTools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp)。已按下面的名称配置时不用再安装。使用 pi 1.11 或 Pi Roam 1.10 及以上版本，在 `~/.pi/agent/mcp.json`（pi）或 `~/.config/pi/mcp.json`（Roam）现有的 `mcpServers` 里添加需要的条目，重启相应宿主。示例需要本机能运行 `npx`；只用临时浏览器时省略 `chrome-mine`。

```json
{
  "mcpServers": {
    "chrome-blank": {"command":"npx","args":["-y","chrome-devtools-mcp@1.17.0","--isolated","--headless","--idleTimeout=60s","--no-usage-statistics","--no-performance-crux"]},
    "chrome-mine": {"command":"npx","args":["-y","chrome-devtools-mcp@1.17.0","--autoConnect","--no-usage-statistics","--no-performance-crux"]}
  }
}
```

**只把 `chrome-blank` 指向临时浏览器。** `chrome-mine` 需要 Chrome 允许远程调试。启用 MCP 也会把它自己的工具提供给 Agent，`web_fetch` 的确认只管通过本插件发起的读取。浏览器工具可能在本机留下标签页列表和正文快照，返回的片段会进入模型对话。不要授权读取含敏感信息的页面。

## 支持范围

按模型使用的协议判断，与模型提供商的种类无关：内置提供商、兼容端点和其他扩展、插件提供的模型提供商（如 pi-endpoints）都可以使用。

如需查看模型的协议，在模型提供商的设置里点开模型，看“API”一项。没有这一项时，可以直接让 Agent 搜索一次，模型不支持搜索时，工具返回的错误会写明它的协议。

验证情况中的 Magpie 是一个模型网关，用同一个地址提供多家供应商的模型。

| 协议 | `web_search` | `url_context` | 验证情况 |
| --- | --- | --- | --- |
| `anthropic-messages`（Anthropic 和兼容网关） | 支持 | 不支持 | 已通过 Magpie 实际搜索 |
| `openai-responses`（OpenAI、xAI、GitHub Copilot、OpenCode 和兼容网关） | 支持 | 不支持 | 已通过 Magpie 实际搜索 GPT，其余未实测 |
| `google-generative-ai`（Google Gemini 和兼容网关） | 支持 | 支持 | 已通过 Magpie 实际搜索 |
| `azure-openai-responses`、`openai-codex-responses` | 支持 | 不支持 | 未实测 |
| `openai-completions`、`mistral-conversations` 等其他协议 | 不支持 | 不支持 | |

协议受支持不代表服务一定提供搜索。服务拒绝搜索请求时，工具返回服务给出的错误。

pi-web-search 支持、本插件不支持的供应商：

- **DeepSeek、Ollama Cloud**：它们的搜索不在模型自己的请求地址上，而搜索请求必须全程经过模型提供商的请求代码和地址检查。
- **Antigravity 账号直连**：pi 和 Roam 都没有自带使用这种协议的模型提供商。经网关使用 Antigravity 的模型时，按网关给出的协议判断，不受影响。

## 安装到 pi

需要 pi 1.9.1 或更高版本。

```sh
pi install npm:pi-roam-web-search
```

pi-web-search 提供同名的工具，不能同时使用。装过它时先运行 `pi remove npm:pi-web-search`。安装后，运行中的 pi 需执行 `/reload`。

## 安装到 Pi Roam

需要 Pi Roam 1.10 或更高版本。

在 macOS 和 Linux 上：

```sh
pi-roam plugin install npm:pi-roam-web-search
```

Windows 版 Pi Roam 没有附带 npm，不能安装 `npm:` 来源，要手动把包解压到插件目录。在 PowerShell 里运行：

```powershell
$version = (Invoke-RestMethod https://registry.npmjs.org/pi-roam-web-search/latest).version
$folder = "$HOME\.config\pi\plugins\pi-roam-web-search"
$archive = "$env:TEMP\pi-roam-web-search.tgz"
Invoke-WebRequest "https://registry.npmjs.org/pi-roam-web-search/-/pi-roam-web-search-$version.tgz" -OutFile $archive
if (Test-Path $folder) { Remove-Item $folder -Recurse }
New-Item -ItemType Directory $folder | Out-Null
& "$env:SystemRoot\System32\tar.exe" -xzf $archive -C $folder --strip-components=1
```

如果 Roam 正在运行，再执行下面的命令加载插件。如果 Roam 尚未启动，跳过这一步，下次启动时会自动加载。

```powershell
pi-roam apply
```

命令里写系统自带 `tar.exe` 的全路径，是因为 Git 附带的 `tar` 会把 `C:` 当成远程主机，解压失败。不需要在解压出的文件夹里运行 `npm install`。更新时重新执行以上步骤。更新后插件页可能显示“需要安装”，这是因为 `package.json` 有变化。插件没有需要安装的依赖，可以正常使用，重启 Roam 后提示消失。

从只有两个工具的版本升级时，Roam 会迁移开关设置。原来关闭了 `web_search` 的地方也会关闭 `web_fetch`。迁移后的数据不能直接降级使用，如需保留回退能力，请在升级前停服备份 Roam 的数据目录。

新安装的所有会话默认都有 `web_search` 和 `web_fetch`，主对话使用 Gemini 时还有 `url_context`。如需确认安装成功，选择一个支持搜索的模型，让 Agent 搜索一条今天的新闻，能看到它调用 `web_search` 并返回结果即可。

如需停用，在“全局”或某个工作区的设置里展开“Agent 工具”，打开“Provider web search”（类型显示为“供应商搜索”），分别控制“联网搜索”“用 Gemini 读取网址”和“读取网页”。

## 使用中的限制

- **直接读取网页**：`direct` 只访问标准端口的公网 HTTP(S) 地址，不携带登录信息、不执行网页脚本。需要登录、运行脚本或进行人机验证时，可能只能得到页面的一部分或错误信息。每页下载限时 20 秒，解压后限 3 MiB。不要在网址里放密钥。
- **浏览器读取**：只接受标准端口的 HTTP(S) 网址，目标域名需要本机解析到公网 IP。页面跳转后需按最终网址重试。浏览器使用自己的网络和代理设置。只读取页面当时加载的内容，折叠、按需加载和嵌入的内容可能不完整。识别到常见加载提示或验证页时会报错。
- **网页代理**：`direct` 读取进程里的 `HTTPS_PROXY`、`HTTP_PROXY` 和 `NO_PROXY`（包括 pi 的 `httpProxy` 设置）。`NO_PROXY` 中的 `example.com` 包括子域名，`*.example.com` 只匹配子域名。通过代理访问网页时要用 HTTPS 网址和支持内置代理的 Node.js（22.21+ 或 24.5+）。目标域名仍需本机解析到公网 IP。代理的 fake-IP 模式可能导致读取失败。
- **只列搜索结果**：部分供应商只返回网址，没有摘要。若没有可用的结构化链接，`resultsOnly` 会报错，不会把模型回答当作搜索结果。
- **pi 的虚拟模型**：当前选择的是虚拟模型（由扩展决定每次请求用哪个模型）时不能搜索，需换成具体的模型。
- **Roam 的 `url_context` 只看主对话的模型**：主对话使用 Gemini 时，会话里的所有对话都能看到它，不支持的对话调用时得到错误说明。主对话使用其他模型时，Gemini 子代理也看不到它，可以改用带 `urls` 的 `web_search`。这样派出或归档子代理时工具列表不变，不会让主对话的提示词缓存失效；主对话在 Gemini 和其他模型之间切换时，工具列表才会改变。
- **耗时和费用**：一次搜索可能需要几分钟，费用计入该模型提供商。供应商连续 15 分钟没有返回数据时，搜索失败。搜索失败后不自动重试；搜索途中 Roam 重启时，Agent 会得知搜索被中断，由它决定是否再搜。
- **连接中断**：网络丢包严重时，较长的搜索可能以 `HTTP/2: connection unresponsive` 失败。Roam 默认不使用 `HTTPS_PROXY`，需要让它走代理时，在启动 Roam 的环境里设置 `NODE_USE_ENV_PROXY=1`。
- **网关代搜**：Magpie 这类网关会截下部分模型的搜索工具，由网关代为搜索。这时来源由网关给出，`url_context` 可能没有可核对的读取记录，结果里会注明。
- **Grok 网关**：模型名以 `grok` 开头时按 Grok 的格式发送请求。判断不对时，在 `models.json` 里给模型设置 `"compat": { "webSearchDialect": "grok" }` 或 `"openai"`。

## 开发

需要 Node.js 26.15.1 或更高版本（Roam 的要求）。

```sh
npm ci --ignore-scripts
npm run build   # 从源码直接加载前生成 HTML 解析器和浏览器脚本。以下检查和测试也会自动生成。
npm run check   # 类型、格式和 pi-roam plugin check
npm test        # Roam 插件和共用的搜索代码
npm run test:pi # pi 扩展，Node.js 22.19 或更高版本即可运行
```

实现方式和约束见[技术文档](docs/architecture.md)。

## 许可证

[GNU AGPL-3.0-or-later](LICENSE)。第三方代码及许可证见 [NOTICE.md](NOTICE.md)。
