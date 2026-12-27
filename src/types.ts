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
export type OnBeforeFetchHook = (fetchArgs: FetchArgs) => FetchArgs | null | Response;
/**
 * Return a `Promise<Response>` to take over the fetch, or `null` to let the browser send it.
 * Runs after all `onBeforeFetch` hooks pass; returning a promise skips `onResponse` hooks.
 */
export type OnFetchHook = (fetchArgs: FetchArgs, $fetch: typeof fetch) => Promise<Response> | null;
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
  onFetch(this: void, cb: OnFetchHook): void,
  onResponse(this: void, cb: (response: Response, fetchArgs: FetchArgs, $fetch: typeof fetch) => Promise<Response> | Response): void,
  onXhrOpen(this: void, cb: OnXhrOpenHook): void,
  onXhrResponse(this: void, cb: (method: string, url: string | URL, response: unknown, xhr: XMLHttpRequest) => unknown): void,
  onXhrSend(this: void, cb: OnXhrSendHook): void,
  onlyCallOnce(this: void, fn: () => void): void,
  /** The page's original `fetch`, bypassing every `onBeforeFetch` / `onFetch` / `onResponse` hook */
  readonly nativeFetch: typeof fetch,
  /** The player request interceptor: media modules register their phases here */
  readonly player: typeof player
};
