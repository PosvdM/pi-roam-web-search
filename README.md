# Provider Web Search / 供应商搜索

[pi](https://pi.dev) 扩展和 [Pi Roam](https://www.npmjs.com/package/@earendil-works/pi-roam) 插件，给 Agent 两个工具：`web_search` 和 `url_context`。同一个 npm 包支持两者，只装其中一个也能使用。搜索由当前模型自己的供应商自带的搜索工具完成，用这个模型提供商已有的登录，不需要另外填写密钥，也不使用 Exa、Tavily 这类第三方搜索接口。

工具的参数、说明和返回内容移植自 pi 的 npm 插件 [pi-web-search](https://github.com/ttttmr/pi-web-search) 1.7.0。

## 工具

- `web_search(query, urls?)`：联网搜索并回答，附上来源。`urls` 最多 20 个，和搜索结果一起分析。
- `url_context(query, urls)`：读取 1 到 20 个公开网址并回答问题。只支持 Gemini，仅在对话使用 Gemini 时提供（Roam 里看主对话的模型），可以读网页、文档、图片和 YouTube 视频。

每次调用都使用发起调用的对话当前选择的模型。模型不支持搜索时返回错误说明，不会改用其他模型。回答里的编号 `[n]` 对应文末 Sources 的第 n 条；回答因长度上限或供应商暂停而不完整时，结果里会注明。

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

安装后，所有会话默认都有 `web_search`，主对话使用 Gemini 时还有 `url_context`。如需确认安装成功，选择一个支持搜索的模型，让 Agent 搜索一条今天的新闻，能看到它调用 `web_search` 并返回结果即可。

如需停用，在“全局”或某个工作区的设置里展开“Agent 工具”，打开“Provider web search”（类型显示为“供应商搜索”），关闭“联网搜索”或“读取网址”。

## 使用中的限制

- **pi 的虚拟模型**：当前选择的是虚拟模型（由扩展决定每次请求用哪个模型）时不能搜索，需换成具体的模型。
- **Roam 的 `url_context` 只看主对话的模型**：主对话使用 Gemini 时，会话里的所有对话都能看到它，不支持的对话调用时得到错误说明。主对话使用其他模型时，Gemini 子代理也看不到它，可以改用带 `urls` 的 `web_search`。这样派出或归档子代理时工具列表不变，不会让主对话的提示词缓存失效；主对话在 Gemini 和其他模型之间切换时，工具列表才会改变。
- **耗时和费用**：一次搜索可能需要几分钟，费用计入该模型提供商。供应商连续 15 分钟没有返回数据时，搜索失败。搜索失败后不自动重试；搜索途中 Roam 重启时，Agent 会得知搜索被中断，由它决定是否再搜。
- **连接中断**：网络丢包严重时，较长的搜索可能以 `HTTP/2: connection unresponsive` 失败。Roam 默认不使用 `HTTPS_PROXY`，需要让它走代理时，在启动 Roam 的环境里设置 `NODE_USE_ENV_PROXY=1`。
- **网关代搜**：Magpie 这类网关会截下部分模型的搜索工具，由网关代为搜索。这时来源由网关给出，`url_context` 可能没有可核对的读取记录，结果里会注明。
- **Grok 网关**：模型名以 `grok` 开头时按 Grok 的格式发送请求。判断不对时，在 `models.json` 里给模型设置 `"compat": { "webSearchDialect": "grok" }` 或 `"openai"`。

## 开发

需要 Node.js 26.15.1 或更高版本（Roam 的要求）。

```sh
npm install --ignore-scripts
npm run check   # 类型、格式和 pi-roam plugin check
npm test        # Roam 插件和共用的搜索代码
npm run test:pi # pi 扩展，Node.js 22.19 或更高版本即可运行
```

实现方式和约束见[技术文档](docs/architecture.md)。

## 许可证

[GNU AGPL-3.0-or-later](LICENSE)。移植自 pi-web-search 的部分采用 MIT 许可证，见 [NOTICE.md](NOTICE.md)。
