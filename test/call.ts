// Calls a tool through pi-ai's real request code, on a provider on this machine.

import { type Api, BACKGROUND_CONTEXT, type Model, withAbortSignal } from "@earendil-works/pi-roam/v1";
import {
	anthropicMessagesApi,
	createModels,
	createProvider,
	googleGenerativeAIApi,
	mistralConversationsApi,
	openAICompletionsApi,
	openAIResponsesApi,
	type ProviderStreams,
	type ToolExecutionApi,
	type ToolExecutionResult,
} from "@earendil-works/pi-roam/v1/worker";
import type { Raw } from "../native/types.ts";
import { urlContextTool, webSearchTool } from "../tools.ts";
import type { FakeProvider } from "./fake-provider.ts";

export const KEY = "sk-test-0123456789";
export const HEADER = "configured-header-value";

export type Setup = {
	readonly api: Api;
	readonly path?: string;
	readonly model?: Partial<Model<Api>>;
	readonly provider?: string;
	readonly thinking?: string;
	/** Headers of the login, beside the usual one. */
	readonly headers?: Record<string, string>;
	/** The provider's own request code, over pi-ai's of the model's protocol. */
	readonly code?: (streams: ProviderStreams) => ProviderStreams;
};

/** Runs a tool as a conversation on the model `setup` says, whose provider is `fake`. */
export const callOn =
	(fake: () => FakeProvider) =>
	async (
		name: "web_search" | "url_context",
		args: Raw,
		{
			api,
			path = "",
			model = {},
			provider = "n_provider",
			thinking = "off",
			headers = {},
			code = (streams) => streams,
		}: Setup,
		signal?: AbortSignal,
	): Promise<ToolExecutionResult & { text: string; details: Raw }> => {
		const models = createModels();
		models.setProvider(
			createProvider({
				id: provider,
				name: "Fake",
				auth: {
					apiKey: {
						name: "key",
						resolve: async () => ({ auth: { apiKey: KEY, headers: { "x-gateway-pass": HEADER, ...headers } } }),
					},
				},
				api: {
					"anthropic-messages": code(anthropicMessagesApi()),
					"openai-responses": code(openAIResponsesApi()),
					"openai-completions": openAICompletionsApi(),
					"google-generative-ai": code(googleGenerativeAIApi()),
					"mistral-conversations": mistralConversationsApi(),
				},
				models: [
					{
						id: "m1",
						name: "Model",
						api,
						provider,
						baseUrl: `${fake().url}${path}`,
						reasoning: false,
						input: ["text"],
						cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 100_000,
						maxTokens: 9000,
						...model,
					} as Model<Api>,
				],
			}),
		);
		const outputs: string[] = [];
		const stub = {
			conversationId: 1,
			models,
			agent: async () => ({ model: { provider, modelId: model.id ?? "m1" }, thinkingLevel: thinking }),
			output: (text: string) => void outputs.push(text),
		} as unknown as ToolExecutionApi;
		const tool = name === "web_search" ? webSearchTool("s1") : urlContextTool("s1");
		const context = signal === undefined ? BACKGROUND_CONTEXT : withAbortSignal(signal, BACKGROUND_CONTEXT);
		const result = (await tool.execute(args, stub, context)) as ToolExecutionResult;
		const text = result.output?.map((part) => (part.type === "text" ? part.text : "")).join("") ?? "";
		return { ...result, text, details: result.details };
	};
