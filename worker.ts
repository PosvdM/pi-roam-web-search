// The plugin on a session's worker: the tools through the nearest web tools thing the agents hold, each while its
// switch is on, and the kind's own tools (make, config, switch). `switchedTools` can't give them: it reads a switch's
// name from a code mode tool's name, and these are offered to the model itself.

import { type Context, contribute, defineFacet, forbidden, until, withTicks } from "@earendil-works/pi-roam/v1";
import { ModelProvider } from "@earendil-works/pi-roam/v1/providers";
import { WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import {
	againAll,
	againWhen,
	type DirectTool,
	type HeldThing,
	managedPart,
	SessionSettings,
	switchesTools,
	thingHarness,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { URL_CONTEXT, WEB_SWITCHES, type WebToolsId, WebToolsKind } from "./contract.ts";
import { webSearchPlugin } from "./plugin.ts";
import { urlContextTool, webFetchTool, webSearchTool } from "./tools.ts";
import { UrlContextOffer } from "./url-context-offer.ts";

type Held = HeldThing<typeof WebToolsKind>;

export default defineFacet((host, self) => {
	switchesTools(self, WebToolsKind, {
		description: "Switches for provider search, provider URL context and direct public web page retrieval.",
		names: WEB_SWITCHES,
		seed: "Provider web search",
	});
	contribute(host, webSearchPlugin.id("part"), (object) => {
		const settings = object.registry(SessionSettings);
		const urlContext = object.writable(false);
		const offer = new UrlContextOffer(
			() => settings.value,
			(offered) => urlContext.set(offered),
		);
		object.on(settings, () => offer.sync());
		// Gives nothing: the model lists of the providers the agents hold, for the offer.
		thingHarness(object, ModelProvider, (things) => {
			offer.hold(things);
			return {};
		});
		const { session } = object.registry(WorkerRuntime).value;
		const tools = [webSearchTool(session), urlContextTool(session), webFetchTool()];
		// The thing given last: a tool made from an earlier one refuses its call.
		let nearestNow: WebToolsId | undefined;
		thingHarness(object, WebToolsKind, (things, objects) => {
			const nearest = things.at(-1);
			nearestNow = nearest?.thing;
			const use = nearest === undefined ? undefined : withTicks(nearest.ref, "use");
			const off: readonly string[] = use?.disabled.value ?? WEB_SWITCHES;
			const wanted = !off.includes(URL_CONTEXT);
			offer.want(wanted);
			// Given always: the harness runs it once, and what isn't wanted now may be later.
			const effect = async (_h: unknown, context: Context) => offer.attach(objects, context);
			if (nearest === undefined || use === undefined) return { effect };
			return {
				effect,
				...(wanted ? { ready: (context: Context) => offer.ready(context) } : {}),
				tools: tools
					.filter(({ name }) => !off.includes(name))
					.filter(({ name }) => name !== URL_CONTEXT || urlContext.value)
					.map((tool) => guarded(tool, nearest, (thing) => thing === nearestNow)),
				...managedPart(off),
				again: againAll(
					againWhen([use.disabled], (now) => [...now].sort().join(",")),
					againWhen([urlContext], (offered) => offered),
				),
			};
		});
	});
});

/** `tool`, refusing a call once `held` is no longer in effect, no longer gives the agents Use, or switches it off. */
function guarded(tool: DirectTool, held: Held, inEffect: (thing: WebToolsId) => boolean): DirectTool {
	return {
		...tool,
		execute: async (args, api, context) => {
			// Loading (a link down a moment, a reload) says nothing about access: the call waits until it settles.
			if (held.ref.state.value.kind === "loading") await settled(held.ref.state, context);
			const use = held.ref.state.value.kind === "live" ? withTicks(held.ref, "use") : undefined;
			if (!inEffect(held.thing) || use === undefined) throw forbidden(`${tool.name} is no longer given here`);
			if (use.disabled.value.some((name) => name === tool.name))
				throw forbidden(`${tool.name} is switched off here`);
			return tool.execute(args, api, context);
		},
	};
}

async function settled(state: Held["ref"]["state"], context: Context): Promise<void> {
	try {
		await until(state, (now) => now.kind !== "loading", context);
	} catch {
		context.abortSignal?.throwIfAborted();
	}
}
