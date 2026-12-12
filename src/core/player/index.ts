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

import { never } from 'foxts/guard';
import { noop } from 'foxts/noop';
import { logger } from '../../logger';
import { getUrlFromRequest } from '../../utils/get-url-from-request';
import type { ReadonlyURL } from '../../utils/readonly-url';
import type { MakeBilibiliGreatThanEverBeforeHook, XhrResponder, XhrSendContext } from '../../types';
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

const MAX_REDIRECT_RETRIES = 4;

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
export function initPlayerInterceptor(hook: MakeBilibiliGreatThanEverBeforeHook, filter?: (json: Record<string, unknown>) => boolean) {
  bootstrapHook = hook;

  initPlayinfoCapture(hook, ingestPlayinfo, filter);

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
 * @returns the URL the browser should fetch instead, `null` to leave the request as it is
 */
function route(url: string | ReadonlyURL, via: string): string | null {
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
    return null;
  }
  return chosen.href === href ? null : chosen.href;
}

function installRouteHooks(hook: MakeBilibiliGreatThanEverBeforeHook) {
  if (routeHooksInstalled) {
    return;
  }
  routeHooksInstalled = true;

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

  hook.onBeforeFetch((fetchArgs) => {
    const input = fetchArgs[0];
    if (typeof input === 'string' || 'href' in input) { // string | URL
      if (!isKnownNonVideoUrl(input)) {
        fetchArgs[0] = route(input, 'fetch') ?? input;
      }
    } else if ('url' in input) { // Request
      if (!isKnownNonVideoUrl(input.url)) {
        const routed = route(input.url, 'fetch');
        if (routed !== null) {
          fetchArgs[0] = new Request(routed, input);
        }
      }
    } else {
      never(input, 'fetchArgs[0]');
    }

    return fetchArgs;
  });

  hook.onResponse(async (response, fetchArgs, $fetch) => {
    if (!response.redirected) {
      return response;
    }

    const inputUrl = getUrlFromRequest(fetchArgs[0]);
    if (!inputUrl || isKnownNonVideoUrl(inputUrl)) {
      return response;
    }

    let address: MediaAddress;
    try {
      const href = inputUrl.startsWith('//') ? 'https:' + inputUrl : inputUrl;
      address = toMediaAddress(new URL(href));
    } catch {
      return response;
    }

    const file = findFile(address);
    if (file === null && address.class === 'unknown') {
      return response;
    }

    let currentResponse = response;
    let currentAddress: Pick<MediaAddress, 'hostname' | 'href'> = address;
    const tried = new Set<string>([address.hostname]);
    let candidates: readonly MediaCandidate[] | null = null;

    for (let attempt = 0; attempt < MAX_REDIRECT_RETRIES; attempt++) {
      if (!isP2PRedirect(currentResponse)) {
        return currentResponse;
      }

      currentResponse.body?.cancel().catch(noop);
      if (file !== null) {
        hosts.recordOutcome(currentAddress, file, MediaOutcome.Redirect, performance.now(), false);
      }
      logger.warn('[player-interceptor] P2P redirect detected in fetch, retrying on another host', {
        from: currentAddress.hostname,
        to: currentResponse.url
      });

      candidates ??= acceptableCandidates(file, address);
      const next = defaultCandidate(
        candidates.filter(candidate => !tried.has(candidate.hostname)),
        file,
        performance.now()
      );
      if (next === null) {
        break;
      }

      tried.add(next.hostname);
      currentAddress = next;
      const input = fetchArgs[0];
      const nextInput: RequestInfo | URL = (typeof input === 'string' || 'href' in input)
        ? next.href
        : new Request(next.href, input);
      // eslint-disable-next-line no-await-in-loop -- sequential redirect fallback
      currentResponse = await $fetch(nextInput, fetchArgs[1]);
    }

    if (isP2PRedirect(currentResponse)) {
      currentResponse.body?.cancel().catch(noop);
      if (file !== null) {
        hosts.recordOutcome(currentAddress, file, MediaOutcome.Redirect, performance.now(), false);
      }
      throw new unsafeWindow.TypeError('Failed to fetch');
    }

    return currentResponse;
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
 * if a host redirects to a P2P / PCDN domain before exposing headers to the player.
 */
function serveDirect(request: MediaXhrRequest, initial: MediaCandidate, nativeFetch: typeof fetch): XhrResponder {
  return (sink) => {
    void (async () => {
      const headers = new Headers();
      for (let i = 0, len = request.ctx.headers.length; i < len; i++) {
        const [name, value] = request.ctx.headers[i];
        headers.append(name, value);
      }

      const tried = new Set<string>();
      let current: MediaCandidate | null = initial;
      let response: Response | null = null;

      for (let attempt = 0; current !== null && attempt <= MAX_REDIRECT_RETRIES; attempt++) {
        if (!sink.inFlight) {
          return;
        }
        tried.add(current.hostname);
        let res: Response;
        try {
          // eslint-disable-next-line no-await-in-loop -- sequential redirect fallback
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
        } catch {
          sink.error();
          return;
        }

        if (!isP2PRedirect(res)) {
          response = res;
          break;
        }

        res.body?.cancel().catch(noop);
        if (request.file !== null) {
          hosts.recordOutcome(current, request.file, MediaOutcome.Redirect, performance.now(), false);
        }
        logger.warn('[player-interceptor] P2P redirect detected in XHR, retrying on another host', {
          from: current.hostname,
          to: res.type === 'opaqueredirect' ? 'opaqueredirect' : res.url
        });
        current = defaultCandidate(
          request.candidates.filter(candidate => !tried.has(candidate.hostname)),
          request.file,
          performance.now()
        );
      }

      if (response === null) {
        sink.error();
        return;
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
          chunks.push(value);
          loaded += value.byteLength;
          sink.progress(loaded, knownTotal === null ? loaded : Math.max(knownTotal, loaded));
        }
      } catch {
        sink.error();
        return;
      } finally {
        reader.releaseLock();
      }

      if (sink.ended) {
        return;
      }

      const buffer = new unsafeWindow.ArrayBuffer(loaded);
      const bytes = new unsafeWindow.Uint8Array(buffer);
      let offset = 0;
      for (let i = 0, len = chunks.length; i < len; i++) {
        bytes.set(chunks[i], offset);
        offset += chunks[i].byteLength;
      }
      sink.done(buffer);
    })();
  };
}
