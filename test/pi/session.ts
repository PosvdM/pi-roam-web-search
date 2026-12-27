// A real pi session with the extension loaded as pi loads it, on models of a provider on this machine.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	createAgentSession,
	createMcpExtension,
	DefaultResourceLoader,
	type McpServerConfig,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { Raw } from "../../native/types.ts";
import type { FakeProvider } from "../fake-provider.ts";

export const KEY = "sk-test-0123456789";

/** The models of the provider "fake", by the name a test gives them. */
const MODELS = {
	claude: { api: "anthropic-messages", path: "" },
	gpt: { api: "openai-responses", path: "/v1", reasoning: true, thinkingLevelMap: { high: "very-high" } },
	gemini: { api: "google-generative-ai", path: "" },
	chat: { api: "openai-completions", path: "/v1" },
} as const;
export type Name = keyof typeof MODELS;

export type Result = { text: string; details: Raw; isError: boolean; usage: Raw };

export type PiSession = {
	readonly session: AgentSession;
	/** What the extensions of the session failed at. */
	readonly errors: string[];
	model(name: Name): Model<Api>;
	/** Prompts the model and gives the results of the tools it called. */
	prompt(text: string): Promise<Result[]>;
	close(): Promise<void>;
};

/** A new session on model `first`, or the one `kept` holds, opened again. */
export async function piSession(
	fake: FakeProvider,
	first?: Name,
	kept: SessionManager = SessionManager.inMemory(),
	chrome?: McpServerConfig,
): Promise<PiSession> {
	const dir = await mkdtemp(join(tmpdir(), "pi-web-search-"));
	const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } });
	const modelRuntime = await ModelRuntime.create({
		authPath: join(dir, "auth.json"),
		modelsPath: null,
		modelsStorePath: join(dir, "models-store.json"),
	});
	// Before the session, as pi does: it opens a kept session on the model the session names.
	modelRuntime.registerProvider("fake", {
		name: "Fake",
		baseUrl: fake.url,
		apiKey: KEY,
		api: "anthropic-messages",
		models: Object.entries(MODELS).map(([id, { path, ...model }]) => ({
			reasoning: false,
			...model,
			id,
			name: id,
			baseUrl: `${fake.url}${path}`,
			input: ["text"],
			cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 100_000,
			maxTokens: 9000,
		})),
	});
	const resourceLoader = new DefaultResourceLoader({
		cwd: dir,
		agentDir: dir,
		settingsManager,
		extensionFactories: chrome
			? [
					createMcpExtension({
						logPath: join(dir, "mcp.log"),
						loadConfig: () => ({ servers: [{ name: "chrome-blank", config: chrome, source: dir }], errors: [] }),
					}),
				]
			: [],
		additionalExtensionPaths: [fileURLToPath(new URL("../../pi/index.ts", import.meta.url))],
	});
	await resourceLoader.reload();
	const model = (name: Name): Model<Api> => {
		const found = modelRuntime.getModel("fake", name);
		if (found === undefined) throw new Error(`no model ${name}`);
		return found;
	};
	const { session, extensionsResult } = await createAgentSession({
		cwd: dir,
		agentDir: dir,
		modelRuntime,
		...(first === undefined ? {} : { model: model(first) }),
		resourceLoader,
		settingsManager,
		sessionManager: kept,
	});
	const errors = extensionsResult.errors.map(({ error }) => error);
	await session.bindExtensions({ onError: ({ error }) => void errors.push(error) });
	return {
		session,
		errors,
		model,
		prompt: async (text) => {
			const before = session.messages.length;
			await session.prompt(text);
			return session.messages.slice(before).flatMap((message) =>
				message.role === "toolResult"
					? [
							{
								text: message.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
								details: message.details,
								isError: message.isError,
								usage: message.usage,
							},
						]
					: [],
			);
		},
		close: async () => {
			if (chrome) await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
			await rm(dir, { recursive: true, force: true });
		},
	};
}
