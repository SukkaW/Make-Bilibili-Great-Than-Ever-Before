/**
 * The player request interceptor: owns every interception point of the player's media requests.
 *
 * - capture (always): every playinfo goes to the registry
 * - policy (`no-p2p`): which candidate URLs media requests may use (see `candidates.ts`). Once one
 *   is registered, the browser's own media requests (XHR open, fetch, media src) go to the
 *   requested URL if it is acceptable, else to an acceptable one
 * - serve (`thread-ripper`): take over the download of a media XHR, or leave it to the browser
 *
 * With no phase registered, the interceptor only reads. Not a module: the bootstrap starts it before
 * any module runs, and modules reach it through `hook.player`.
 */

import { isAbortErrorLike } from 'foxts/abort-error';
import { never } from 'foxts/guard';
import { noop } from 'foxts/noop';
import { logger } from '../../logger';
import type { ReadonlyURL } from '../../utils/readonly-url';
import type { FetchArgs, FetchContext, MakeBilibiliGreatThanEverBeforeHook, XhrResponder, XhrSendContext } from '../../types';
import { isAkamaiHost, isKnownNonVideoUrl, isP2PRedirect } from './cdn-classify';
import { defaultCandidate, findCandidate, isCandidateUsable, mediaCandidates } from './candidates';
import type { MediaCandidate } from './candidates';
import * as hosts from './host-model';
import { MediaOutcome } from './host-model';
import { initPlayinfoCapture } from './playinfo';
import { parseRangeHeader } from './range';
import type { ByteRange } from './range';
import { filesOf, findFile, ingestPlayinfo, noteHost, toMediaAddress } from './registry';
import type { MediaAddress, MediaFile } from './registry';

export interface MediaPolicyPhase {
  readonly type: 'policy',
  readonly name: string,
  /** Which candidates media requests may use: drop some, convert some. Never picks one */
  filter(this: void, candidates: readonly MediaCandidate[]): MediaCandidate[]
}

/** A media XHR that could be answered with a synthetic response */
export interface MediaXhrRequest {
  readonly ctx: XhrSendContext,
  /** The request's single bounded `Range`, `null` if it has none */
  readonly range: ByteRange | null,
  /** `null` if no playinfo listed it */
  readonly file: MediaFile | null,
  /** Every acceptable URL of the file */
  readonly candidates: readonly MediaCandidate[],
  /** The URL the XHR was opened with, if acceptable */
  readonly requested: MediaCandidate | null
}

export interface MediaServePhase {
  readonly type: 'serve',
  readonly name: string,
  /** @returns a responder to take over the download, or `null` to leave it to the browser */
  serve(this: void, request: MediaXhrRequest): XhrResponder | null
}

/** no-p2p, once registered */
let policy: MediaPolicyPhase | null = null;
/** thread-ripper, once registered */
let server: MediaServePhase | null = null;
/** The bootstrap's hooks: the route hooks are installed with them once a policy registers */
let bootstrapHook: MakeBilibiliGreatThanEverBeforeHook | null = null;
let routeHooksInstalled = false;

const MAX_HOST_RETRIES = 4;

interface MediaFetchMeta {
  readonly address: MediaAddress,
  readonly file: MediaFile | null
}

/** What media modules get as `hook.player` */
export const player = {
  /** Everything learned about every CDN host */
  hosts,
  /** Every acceptable URL of a file, for requests of its own (the warm-up) */
  candidates: acceptableCandidates,
  /** A candidate not about to expire, on a host not known to lack the file or to refuse it */
  isCandidateUsable,
  /** Every representation of a video, as its newest playinfo listed them */
  filesOf,
  registerPhase
};

/** Started once by the bootstrap, before any module runs */
export function initPlayerInterceptor(hook: MakeBilibiliGreatThanEverBeforeHook) {
  bootstrapHook = hook;

  initPlayinfoCapture(hook, ingestPlayinfo);

  hook.onXhrSend((ctx) => {
    if (server === null && policy === null) {
      return null;
    }
    const request = toMediaXhrRequest(ctx);
    if (request === null) {
      return null;
    }
    if (server !== null) {
      try {
        const responder = server.serve(request);
        if (responder !== null) {
          return responder;
        }
      } catch (e) {
        logger.error(`[player-interceptor] serve phase "${server.name}" failed`, e, { url: ctx.url });
      }
    }
    if (policy !== null && request.requested !== null) {
      return serveDirect(request, request.requested, hook.nativeFetch);
    }
    return null;
  });
}

function registerPhase(phase: MediaPolicyPhase | MediaServePhase) {
  if (phase.type === 'policy') {
    policy = phase;
    installRouteHooks(bootstrapHook!);
  } else {
    server = phase;
  }
  logger.info(`[player-interceptor] ${phase.type} phase "${phase.name}" registered`);
}

/** Every acceptable URL of a file, for a request (`requested`) or for its own */
function acceptableCandidates(file: MediaFile | null, requested: MediaAddress | null = null) {
  const candidates = mediaCandidates(requested, file);
  return policy === null ? candidates : policy.filter(candidates);
}

/**
 * @throws on an invalid URL
 * @returns routing result with the resolved media address & file, or `null` if not a media request
 */
function resolveRoute(url: string | ReadonlyURL, via: string): { routed: string | null, address: MediaAddress, file: MediaFile | null } | null {
  const href = typeof url === 'string' ? (url.startsWith('//') ? 'https:' + url : url) : url.href;
  const address = toMediaAddress(new URL(href));
  const file = findFile(address);
  if (file === null) {
    // Neither a CDN URL nor a listed one: not a media request, left alone
    if (address.class === 'unknown') {
      return null;
    }
    // Hosts seen outside any playinfo are candidates for other requests too
    noteHost(address);
  }

  const candidates = acceptableCandidates(file, address);
  const now = performance.now();
  const requested = findCandidate(candidates, address);
  // The player's own URL, unless it is known not to work right now; failing that, still better
  // than one that is not acceptable
  const keep = requested !== null
    && isCandidateUsable(requested, file, now, Date.now() / 1000)
    && !hosts.isCoolingDown(requested.hostname, now);
  const chosen = keep ? requested : (defaultCandidate(candidates, file, now) ?? requested);
  if (chosen === null) {
    logger.warn('[player-interceptor] no acceptable URL for a media request, left as is', { via, url: href });
    return { routed: null, address, file };
  }
  return { routed: chosen.href === href ? null : chosen.href, address: chosen, file };
}

/**
 * @throws on an invalid URL
 * @returns the URL the browser should fetch instead, `null` to leave the request as it is
 */
function route(url: string | ReadonlyURL, via: string): string | null {
  return resolveRoute(url, via)?.routed ?? null;
}

function installRouteHooks(hook: MakeBilibiliGreatThanEverBeforeHook) {
  if (routeHooksInstalled) {
    return;
  }
  routeHooksInstalled = true;

  const mediaFetches = new WeakMap<FetchContext, MediaFetchMeta>();

  hook.onXhrOpen((xhrOpenArgs) => {
    const xhrUrl = xhrOpenArgs[1];
    if (isKnownNonVideoUrl(xhrUrl)) {
      return xhrOpenArgs;
    }

    try {
      xhrOpenArgs[1] = route(xhrUrl, 'XMLHttpRequest.prototype.open') ?? xhrUrl;
    } catch (e) {
      logger.error('Failed to replace P2P for XMLHttpRequest.prototype.open', e, { xhrUrl });
    }

    return xhrOpenArgs;
  });

  hook.onBeforeFetch((fetchArgs, ctx) => {
    const [input, init] = fetchArgs;
    let resolved: { routed: string | null, address: MediaAddress, file: MediaFile | null } | null = null;
    let req: Request | null = null;

    if (typeof input === 'string' || (isObjectInput(input) && 'href' in input)) { // string | URL
      if (!isKnownNonVideoUrl(input)) {
        resolved = resolveRoute(input, 'fetch');
        if (resolved?.routed != null) {
          fetchArgs[0] = resolved.routed;
        }
      }
    } else if (isObjectInput(input) && 'url' in input) { // Request
      req = input;
      if (!isKnownNonVideoUrl(input.url)) {
        resolved = resolveRoute(input.url, 'fetch');
        if (resolved?.routed != null) {
          fetchArgs[0] = new unsafeWindow.Request(resolved.routed, input);
        }
      }
    } else {
      never(input, 'fetchArgs[0]');
    }

    if (resolved !== null && isRetryableMediaFetch(req, init)) {
      mediaFetches.set(ctx, { address: resolved.address, file: resolved.file });
    }

    return fetchArgs;
  });

  hook.onFetchStart((_fetchArgs, startedAt, ctx) => {
    if (!mediaFetches.has(ctx)) {
      return;
    }
    hosts.beginFlight(startedAt);
    return hosts.endFlight;
  });

  hook.onFetchError(async (error, fetchArgs, $fetch, startedAt, ctx) => {
    const parsed = mediaFetches.get(ctx);
    if (parsed === undefined) {
      return null;
    }

    const signal = getFetchSignal(fetchArgs);
    const now = performance.now();
    const outcome = classifyFetchException(error, signal, now - startedAt);
    if (outcome === null) {
      return null;
    }

    const { address, file } = parsed;
    hosts.recordOutcome(address, file, outcome, now, false);
    logger.warn('[player-interceptor] fetch failed, retrying on another host', {
      from: address.hostname,
      outcome
    });

    return retryFetchCandidates(fetchArgs, $fetch, address, file, new Set([address.hostname]), signal);
  });

  hook.onResponse(async (response, fetchArgs, $fetch, ctx) => {
    const parsed = mediaFetches.get(ctx);
    if (parsed === undefined) {
      return response;
    }

    const { address, file } = parsed;
    const redirectFailure = isP2PRedirect(response);
    const httpOutcome = redirectFailure ? MediaOutcome.Redirect : classifyHttpFailure(response.status);
    if (httpOutcome === null) {
      if (response.ok) {
        hosts.recordOutcome(address, file, MediaOutcome.Ok, performance.now(), false);
      }
      return response;
    }

    const signal = getFetchSignal(fetchArgs);

    if (redirectFailure) {
      response.body?.cancel().catch(noop);
    }

    hosts.recordOutcome(address, file, httpOutcome, performance.now(), false);
    logger.warn(
      redirectFailure
        ? '[player-interceptor] P2P redirect detected in fetch, retrying on another host'
        : '[player-interceptor] fetch HTTP error, retrying on another host',
      redirectFailure
        ? { from: address.hostname, to: response.type === 'opaqueredirect' ? 'opaqueredirect' : response.url }
        : { from: address.hostname, status: response.status, outcome: httpOutcome }
    );

    const recovered = await retryFetchCandidates(fetchArgs, $fetch, address, file, new Set([address.hostname]), signal);
    if (recovered !== null) {
      if (!redirectFailure) {
        response.body?.cancel().catch(noop);
      }
      return recovered;
    }

    if (signal?.aborted) {
      if (!redirectFailure) {
        response.body?.cancel().catch(noop);
      }
      signal.throwIfAborted();
    }

    if (redirectFailure) {
      throw new unsafeWindow.TypeError('Failed to fetch');
    }
    return response;
  });

  // Patch new Native Player
  (function (HTMLMediaElementPrototypeSrcDescriptor) {
    Object.defineProperty(unsafeWindow.HTMLMediaElement.prototype, 'src', {
      ...HTMLMediaElementPrototypeSrcDescriptor,
      set(value: string) {
        if (typeof value !== 'string') {
          // eslint-disable-next-line sukka/unicorn/no-useless-coercion -- fuck typescript-eslint about never
          value = String(value);
        }

        if (!value.startsWith('blob:') && !value.startsWith('data:')) {
          // we don't care about blob urls
          // they will use another way to fetch the real url and turn it into blob url anyway
          // we can intercept that fetch/XHR instead
          try {
            value = route(value, 'HTMLMediaElement.prototype.src') ?? value;
          } catch (e) {
            logger.error('Failed to handle HTMLMediaElement.prototype.src setter', e, { value });
          }
        }

        HTMLMediaElementPrototypeSrcDescriptor?.set?.call(this, value);
      }
    });
  })(Object.getOwnPropertyDescriptor(unsafeWindow.HTMLMediaElement.prototype, 'src'));
}

/**
 * Only plain GETs of media files can be answered: no body, no credentials, and at most a single
 * bounded `Range` (plus `Accept`) as request headers.
 */
function toMediaXhrRequest(ctx: XhrSendContext): MediaXhrRequest | null {
  if (
    ctx.method !== 'GET'
    || !ctx.async
    || ctx.responseType !== 'arraybuffer'
    || ctx.body != null
    // Right now all CDN requests do not include cookies
    // But future CDN requests might include cookies, keep in mind
    || ctx.hasUrlCredentials
    || ctx.withCredentials
  ) {
    return null;
  }

  // Absolute and normalised already
  const { url } = ctx;
  if ((!url.startsWith('https:') && !url.startsWith('http:')) || isKnownNonVideoUrl(url)) {
    return null;
  }

  let range: ByteRange | null = null;
  for (let i = 0, len = ctx.headers.length; i < len; i++) {
    const [name, value] = ctx.headers[i];
    if (name === 'range') {
      if (range !== null) {
        return null;
      }
      range = parseRangeHeader(value);
      if (range === null) {
        return null;
      }
    } else if (name !== 'accept') {
      return null;
    }
  }

  let address: MediaAddress;
  try {
    address = toMediaAddress(new URL(url));
  } catch {
    return null;
  }
  const file = findFile(address);
  if (file === null && address.class === 'unknown') {
    return null;
  }
  const candidates = acceptableCandidates(file, address);
  return { ctx, range, file, candidates, requested: findCandidate(candidates, address) };
}

/**
 * Default synthetic XHR responder when a policy phase is active and no serve phase took over:
 * fetches the requested media URL over `nativeFetch`, transparently retrying on another candidate
 * on P2P / PCDN redirects, network/CORS failures, or retryable HTTP errors before exposing headers
 * to the player.
 */
function serveDirect(request: MediaXhrRequest, initial: MediaCandidate, nativeFetch: typeof fetch): XhrResponder {
  return (sink) => {
    void (async () => {
      hosts.beginFlight(performance.now());
      let lastErrorResponse: Response | null = null;
      try {
        const headers = new Headers();
        for (let i = 0, len = request.ctx.headers.length; i < len; i++) {
          const [name, value] = request.ctx.headers[i];
          headers.append(name, value);
        }

        const tried = new Set<string>();
        let current: MediaCandidate | null = initial;
        let winningCandidate: MediaCandidate | null = null;
        let response: Response | null = null;

        for (let attempt = 0; current !== null && attempt <= MAX_HOST_RETRIES; attempt++) {
          if (!sink.inFlight) {
            lastErrorResponse?.body?.cancel().catch(noop);
            lastErrorResponse = null;
            return;
          }
          tried.add(current.hostname);
          const attemptStart = performance.now();
          let res: Response;
          try {
            // eslint-disable-next-line no-await-in-loop -- sequential fallback
            res = await nativeFetch(current.href, {
              method: 'GET',
              headers,
              mode: 'cors',
              credentials: 'same-origin',
              cache: 'default',
              redirect: isAkamaiHost(current.hostname) ? 'follow' : 'manual',
              referrerPolicy: 'strict-origin-when-cross-origin',
              signal: sink.signal
            });
          } catch (e) {
            const outcome = classifyFetchException(e, sink.signal, performance.now() - attemptStart);
            if (outcome === null) {
              lastErrorResponse?.body?.cancel().catch(noop);
              lastErrorResponse = null;
              sink.error();
              return;
            }
            hosts.recordOutcome(current, request.file, outcome, performance.now(), false);
            logger.warn('[player-interceptor] XHR fetch failed, retrying on another host', {
              from: current.hostname,
              outcome
            });
            current = attempt < MAX_HOST_RETRIES ? nextCandidate(request.candidates, tried, request.file) : null;
            continue;
          }

          const redirectFailure = isP2PRedirect(res);
          const noRangeFailure = !redirectFailure && request.range !== null && res.status === 200;
          const httpOutcome = redirectFailure
            ? MediaOutcome.Redirect
            : (noRangeFailure ? MediaOutcome.NoRange : classifyHttpFailure(res.status));
          if (httpOutcome !== null) {
            if (redirectFailure || noRangeFailure) {
              res.body?.cancel().catch(noop);
            } else {
              lastErrorResponse?.body?.cancel().catch(noop);
              lastErrorResponse = res;
            }
            hosts.recordOutcome(current, request.file, httpOutcome, performance.now(), false);
            logger.warn(
              redirectFailure
                ? '[player-interceptor] P2P redirect detected in XHR, retrying on another host'
                : '[player-interceptor] XHR HTTP error, retrying on another host',
              redirectFailure
                ? { from: current.hostname, to: res.type === 'opaqueredirect' ? 'opaqueredirect' : res.url }
                : { from: current.hostname, status: res.status, outcome: httpOutcome }
            );
            current = attempt < MAX_HOST_RETRIES ? nextCandidate(request.candidates, tried, request.file) : null;
            continue;
          }

          lastErrorResponse?.body?.cancel().catch(noop);
          lastErrorResponse = null;
          if (res.ok) {
            hosts.noteBytes(performance.now());
          }
          winningCandidate = current;
          response = res;
          break;
        }

        if (response === null) {
          if (lastErrorResponse === null) {
            sink.error();
            return;
          }
          if (sink.signal.aborted || !sink.inFlight) {
            lastErrorResponse.body?.cancel().catch(noop);
            lastErrorResponse = null;
            return;
          }
          response = lastErrorResponse;
          lastErrorResponse = null;
        }

        const responseHeaders: Array<[string, string]> = [];
        response.headers.forEach((value, name) => {
          responseHeaders.push([name, value]);
        });
        sink.headersReceived(response.status, responseHeaders, response.statusText);
        if (!sink.inFlight) {
          response.body?.cancel().catch(noop);
          return;
        }

        if (!response.body) {
          if (winningCandidate !== null && response.ok) {
            hosts.recordOutcome(winningCandidate, request.file, MediaOutcome.Ok, performance.now(), false);
          }
          sink.done(new unsafeWindow.ArrayBuffer(0));
          return;
        }

        const rawLength = response.headers.get('content-length');
        const parsedLength = rawLength === null || rawLength.trim() === '' ? Number.NaN : Number(rawLength);
        const knownTotal = Number.isSafeInteger(parsedLength) && parsedLength >= 0 ? parsedLength : null;
        const chunks: Uint8Array[] = [];
        let loaded = 0;
        const reader = response.body.getReader();
        try {
          for (;;) {
            // eslint-disable-next-line no-await-in-loop -- stream reading
            const { done, value } = await reader.read();
            if (done) {
              break;
            }
            hosts.noteBytes(performance.now());
            chunks.push(value);
            loaded += value.byteLength;
            sink.progress(loaded, knownTotal === null ? loaded : Math.max(knownTotal, loaded));
          }
        } catch (e) {
          if (winningCandidate !== null && !sink.signal.aborted && !isAbortErrorLike(e)) {
            hosts.recordOutcome(
              winningCandidate,
              request.file,
              loaded > 0 ? MediaOutcome.Reset : MediaOutcome.Truncated,
              performance.now(),
              false
            );
          }
          sink.error();
          return;
        } finally {
          reader.releaseLock();
        }

        if (sink.ended) {
          return;
        }

        if (winningCandidate !== null && response.ok) {
          hosts.recordOutcome(winningCandidate, request.file, MediaOutcome.Ok, performance.now(), false);
        }

        const buffer = new unsafeWindow.ArrayBuffer(loaded);
        const bytes = new unsafeWindow.Uint8Array(buffer);
        let offset = 0;
        for (let i = 0, len = chunks.length; i < len; i++) {
          bytes.set(chunks[i], offset);
          offset += chunks[i].byteLength;
        }
        sink.done(buffer);
      } finally {
        lastErrorResponse?.body?.cancel().catch(noop);
        hosts.endFlight();
      }
    })();
  };
}

function isRetryableMediaFetch(req: Request | null, init: RequestInit | undefined): boolean {
  const method = init?.method ?? req?.method ?? 'GET';
  if (method.toUpperCase() !== 'GET') {
    return false;
  }
  return init?.body == null && (req === null || (req.body === null && !req.bodyUsed));
}

function isObjectInput(input: unknown): input is Request | URL {
  return input !== null && typeof input === 'object';
}

function getFetchSignal(fetchArgs: FetchArgs): AbortSignal | null | undefined {
  const [input, init] = fetchArgs;
  return init?.signal ?? (isObjectInput(input) && 'signal' in input ? input.signal : undefined);
}

function classifyFetchException(error: unknown, signal: AbortSignal | null | undefined, elapsedMs: number): MediaOutcome | null {
  if (signal?.aborted || isAbortErrorLike(error)) {
    return null;
  }
  return elapsedMs < 150 ? MediaOutcome.ConnectFail : MediaOutcome.Network;
}

function classifyHttpFailure(status: number): MediaOutcome | null {
  if (status >= 200 && status < 300) return null;
  if (status === 401 || status === 403) return MediaOutcome.Refused;
  if (status === 404 || status === 410) return MediaOutcome.Missing;
  if (status === 408) return MediaOutcome.Network;
  if (status === 412 || status === 429 || status === 503) return MediaOutcome.Throttled;
  if (status >= 500) return MediaOutcome.ServerError;
  return null;
}

function nextCandidate(candidates: readonly MediaCandidate[], tried: ReadonlySet<string>, file: MediaFile | null) {
  const now = performance.now();
  return defaultCandidate(
    candidates.filter(candidate => !tried.has(candidate.hostname) && !hosts.isCoolingDown(candidate.hostname, now)),
    file,
    now
  );
}

async function retryFetchCandidates(
  fetchArgs: FetchArgs,
  $fetch: typeof fetch,
  initialAddress: MediaAddress,
  file: MediaFile | null,
  tried: Set<string>,
  signal: AbortSignal | null | undefined
): Promise<Response | null> {
  const candidates = acceptableCandidates(file, initialAddress);

  for (let attempt = 0; attempt < MAX_HOST_RETRIES; attempt++) {
    if (signal?.aborted) {
      return null;
    }

    const next = nextCandidate(candidates, tried, file);
    if (next === null) {
      return null;
    }

    tried.add(next.hostname);
    const input = fetchArgs[0];
    const nextInput: RequestInfo | URL = (typeof input === 'string' || (isObjectInput(input) && 'href' in input))
      ? next.href
      : new unsafeWindow.Request(next.href, input);
    const attemptStart = performance.now();

    let res: Response;
    try {
      // eslint-disable-next-line no-await-in-loop -- sequential fallback
      res = await $fetch(nextInput, fetchArgs[1]);
    } catch (e) {
      const outcome = classifyFetchException(e, signal, performance.now() - attemptStart);
      if (outcome === null) {
        return null;
      }
      hosts.recordOutcome(next, file, outcome, performance.now(), false);
      logger.warn('[player-interceptor] fetch retry failed, trying another host', {
        from: next.hostname,
        outcome
      });
      continue;
    }

    const redirectFailure = isP2PRedirect(res);
    const httpOutcome = redirectFailure ? MediaOutcome.Redirect : classifyHttpFailure(res.status);
    if (httpOutcome !== null) {
      res.body?.cancel().catch(noop);
      hosts.recordOutcome(next, file, httpOutcome, performance.now(), false);
      logger.warn(
        redirectFailure
          ? '[player-interceptor] P2P redirect detected in fetch retry, trying another host'
          : '[player-interceptor] fetch retry HTTP error, trying another host',
        redirectFailure
          ? { from: next.hostname, to: res.type === 'opaqueredirect' ? 'opaqueredirect' : res.url }
          : { from: next.hostname, status: res.status, outcome: httpOutcome }
      );
      continue;
    }

    if (res.ok) {
      hosts.recordOutcome(next, file, MediaOutcome.Ok, performance.now(), false);
    }
    return res;
  }

  return null;
}
