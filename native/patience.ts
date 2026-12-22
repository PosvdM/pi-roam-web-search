// How long a request may stay silent. Node's `fetch` gives up after 5 minutes without a byte, before the headers or
// between two parts of the body, and pi-ai's `timeoutMs` can't lengthen that; a search can take longer.
//
// `fetch` takes a `dispatcher`, and a dispatched request its own limits. This one only sets them and hands the request
// to the process's dispatcher, so the proxy it may use still holds. Google's own SDK does the same.

/** How long a provider may send nothing: a search can run for minutes before its first byte. */
export const SILENCE_MS = 15 * 60_000;

/** Where undici, Node's `fetch`, keeps the process's dispatcher: the current interface's, and the earlier one's. */
const CURRENT = Symbol.for("undici.globalDispatcher.2");
const EARLIER = Symbol.for("undici.globalDispatcher.1");

type Dispatcher = { dispatch(options: object, handler: unknown): boolean };

function processDispatcher(...names: symbol[]): Dispatcher | undefined {
	return names
		.map((name) => (globalThis as unknown as Record<symbol, Dispatcher | undefined>)[name])
		.find((found) => typeof found?.dispatch === "function");
}

/**
 * The process's dispatcher for a request with `handler`. Both can be there while `fetch` speaks the earlier interface:
 * pi loads an undici newer than the one in Node 24. A dispatcher refuses the other interface's handlers.
 */
function dispatcherFor(handler: unknown): Dispatcher | undefined {
	const current = typeof (handler as { onRequestStart?: unknown }).onRequestStart === "function";
	return current ? processDispatcher(CURRENT, EARLIER) : processDispatcher(EARLIER, CURRENT);
}

/** `init` with the longer limits; as it is where Node keeps no dispatcher to lengthen, or the caller brings its own. */
export function patient(init: RequestInit | undefined): RequestInit | undefined {
	const own = (init as { dispatcher?: unknown } | undefined)?.dispatcher;
	if (own !== undefined || processDispatcher(CURRENT, EARLIER) === undefined) return init;
	const dispatcher: Dispatcher = {
		dispatch: (options, handler) =>
			dispatcherFor(handler)!.dispatch({ ...options, headersTimeout: SILENCE_MS, bodyTimeout: SILENCE_MS }, handler),
	};
	return { ...init, dispatcher } as RequestInit;
}
