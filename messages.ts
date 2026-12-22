// The texts people read. The tools' descriptions and answers, which the model reads, are not translated.

import { webSearchPlugin } from "./plugin.ts";

export const messages = webSearchPlugin.messages({
	en: {
		kindTitle: "Provider web search",
		toolsNote: "Agents search the web with the search tool built into their current model's provider.",
		toolsHidden: "Disabled here: agents here and below get no web search tools.",
		toolSearch: "Search the web",
		toolSearchLine: "Fails with a message when the current model's provider has no search tool.",
		toolUrls: "Read web addresses",
		toolUrlsLine: "Offered only while a model of the session supports it (Gemini).",
		cardSearching: (query: string) => `Searching the web for ${query}`,
		cardSearched: (query: string) => `Searched the web for ${query}`,
		cardSearchingNothing: "Searching the web",
		cardSearchedNothing: "Searched the web",
		cardReading: "Reading web addresses",
		cardRead: "Read web addresses",
	},
	"zh-Hans": {
		kindTitle: "供应商搜索",
		toolsNote: "Agent 用当前模型的供应商自带的搜索工具联网搜索。",
		toolsHidden: "已在此处停用：这里和下级的 Agent 没有联网搜索工具。",
		toolSearch: "联网搜索",
		toolSearchLine: "当前模型的供应商没有搜索工具时，调用会返回错误说明。",
		toolUrls: "读取网址",
		toolUrlsLine: "只有会话里的模型支持时才提供（Gemini）。",
		cardSearching: (query: string) => `正在搜索 ${query}`,
		cardSearched: (query: string) => `已搜索 ${query}`,
		cardSearchingNothing: "正在联网搜索",
		cardSearchedNothing: "已联网搜索",
		cardReading: "正在读取网址",
		cardRead: "已读取网址",
	},
});
