import type { SyntheticXhrSink } from './utils/xhr-override';
import type { player } from './core/player';

export interface MakeBilibiliGreatThanEverBeforeModule {
  name: string,
  description: string,
  /** Initial state of the module's GM menu toggle until the user changes it. Defaults to `true`. */
  defaultEnabled?: boolean,
  any?: (hook: MakeBilibiliGreatThanEverBeforeHook) => void,
  onVideo?: (hook: MakeBilibiliGreatThanEverBeforeHook) => void,
  onLive?: (hook: MakeBilibiliGreatThanEverBeforeHook) => void,
  onCV?: (hook: MakeBilibiliGreatThanEverBeforeHook) => void,
  onStory?: (hook: MakeBilibiliGreatThanEverBeforeHook) => void,
  onBangumi?: (hook: MakeBilibiliGreatThanEverBeforeHook) => void,
  onVideoOrBangumi?: (hook: MakeBilibiliGreatThanEverBeforeHook) => void
}

export type XHROpenArgs =
  | [
    method: string,
    url: string | URL,
    async: boolean,
    username?: string | null | undefined,
    password?: string | null | undefined
  ]
  | [
    method: string,
    url: string | URL
  ];

/**
 * If `null` is returned, the fetch will be nullified.
 * If a `Response` is returned, the fetch will be mocaked with the response.
 */
export type FetchArgs = [requestInfo: RequestInfo | URL, requestInit?: RequestInit];
/** Opaque per-invocation token shared across all fetch hooks for a single `fetch()` call. */
export type FetchContext = object;
export type OnBeforeFetchHook = (fetchArgs: FetchArgs, ctx: FetchContext) => FetchArgs | null | Response;
/**
 * Runs after all `onBeforeFetch` hooks pass and right before the underlying `fetch` executes.
 * If a cleanup function is returned, it is guaranteed to run in `finally` once the fetch pipeline
 * (`fetch`, `onFetchError`, `onResponse`) settles.
 */
export type OnFetchStartHook = (fetchArgs: FetchArgs, startedAt: number, ctx: FetchContext) => (() => void) | void;
/**
 * Runs when the underlying `fetch` rejects.
 * Returning a non-null `Response` recovers the fetch, short-circuiting any remaining `onFetchError`
 * hooks and skipping all `onResponse` hooks.
 */
export type OnFetchErrorHook = (
  error: unknown,
  fetchArgs: FetchArgs,
  $fetch: typeof fetch,
  startedAt: number,
  ctx: FetchContext
) => Promise<Response | null> | Response | null;
export type OnResponseHook = (
  response: Response,
  fetchArgs: FetchArgs,
  $fetch: typeof fetch,
  ctx: FetchContext
) => Promise<Response> | Response;
/**
 * If `null` is returned, the XMLHttpRequest will be nullified.
 */
export type OnXhrOpenHook = (xhrOpenArgs: XHROpenArgs, xhr: XMLHttpRequest) => XHROpenArgs | null;

export interface XhrSendContext {
  /** Upper-cased request method */
  readonly method: string,
  /** Absolute request URL after all `onXhrOpen` hooks */
  readonly url: string,
  readonly async: boolean,
  /** `open()` received a username or password */
  readonly hasUrlCredentials: boolean,
  /** Request headers set by the page, names lower-cased, in call order */
  readonly headers: ReadonlyArray<readonly [name: string, value: string]>,
  readonly body: Document | XMLHttpRequestBodyInit | null | undefined,
  readonly responseType: XMLHttpRequestResponseType,
  readonly withCredentials: boolean
}

export type XhrResponder = (response: SyntheticXhrSink) => void;
/**
 * Return a responder to answer the request with a synthetic response, or `null` to let the
 * browser send it. Only `responseType === 'arraybuffer'` requests can be answered.
 */
export type OnXhrSendHook = (ctx: XhrSendContext) => XhrResponder | null;

export interface MakeBilibiliGreatThanEverBeforeHook {
  addStyle(this: void, css: string): void,
  onBeforeFetch(this: void, cb: OnBeforeFetchHook): void,
  onFetchStart(this: void, cb: OnFetchStartHook): void,
  onFetchError(this: void, cb: OnFetchErrorHook): void,
  onResponse(this: void, cb: OnResponseHook): void,
  onXhrOpen(this: void, cb: OnXhrOpenHook): void,
  onXhrResponse(this: void, cb: (method: string, url: string | URL, response: unknown, xhr: XMLHttpRequest) => unknown): void,
  onXhrSend(this: void, cb: OnXhrSendHook): void,
  onlyCallOnce(this: void, fn: () => void): void,
  /** The page's original `fetch`, bypassing every `onBeforeFetch` / `onFetchStart` / `onFetchError` / `onResponse` hook */
  readonly nativeFetch: typeof fetch,
  /** The player request interceptor: media modules register their phases here */
  readonly player: typeof player
};
