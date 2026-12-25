import { logger } from './logger';
import defuseSpyware from './modules/defuse-spyware';
import enhanceLive from './modules/enhance-live';
import fixCopyInCV from './modules/fix-copy-in-cv';
import noAd from './modules/no-ad';
import noP2P from './modules/no-p2p';
import noWebRTC from './modules/no-webtrc';
import optimizeHomepage from './modules/optimize-homepage';
import optimizeStory from './modules/optimize-story';
import playerVideoFit from './modules/player-video-fit';
import removeBlackBackdropFilter from './modules/remove-black-backdrop-filter';
import removeUselessUrlParams from './modules/remove-useless-url-params';
import threadRipper from './modules/thread-ripper';
import useSystemFonts from './modules/use-system-fonts';
import type { FetchContext, MakeBilibiliGreatThanEverBeforeHook, MakeBilibiliGreatThanEverBeforeModule, OnBeforeFetchHook, OnFetchErrorHook, OnFetchStartHook, OnResponseHook } from './types';
import disableAV1 from './modules/disable-av1';
import defuseStorage from './modules/defuse-storage';
import forceEnable4K from './modules/force-enable-4k';
import { initModuleMenu } from './utils/module-menu';
import { initPlayerInterceptor, player } from './core/player';
import { PatchedXMLHttpRequest, xhrHooks } from './utils/xhr-override';
import { disguiseAsNative } from './utils/fake-native-function';

declare global {
  const process: {
    env: {
      NODE_ENV: 'development' | 'production',
      DEBUG?: 'true' | 'false'
    }
  };
}

((unsafeWindow) => {
  const modules: MakeBilibiliGreatThanEverBeforeModule[] = [
    defuseStorage,
    defuseSpyware,
    disableAV1,
    enhanceLive,
    fixCopyInCV,
    forceEnable4K,
    noAd,
    noP2P,
    noWebRTC,
    optimizeHomepage,
    optimizeStory,
    playerVideoFit,
    removeBlackBackdropFilter,
    removeUselessUrlParams,
    threadRipper,
    useSystemFonts
  ];

  const styles: string[] = [];
  const onBeforeFetchHooks = new Set<OnBeforeFetchHook>();
  const onFetchStartHooks = new Set<OnFetchStartHook>();
  const onFetchErrorHooks = new Set<OnFetchErrorHook>();
  const onResponseHooks = new Set<OnResponseHook>();

  /** Captured before fetch gets overridden below */
  const nativeFetch: typeof fetch = unsafeWindow.fetch.bind(unsafeWindow);

  const fnWs = new WeakSet();
  function onlyCallOnce(fn: () => void) {
    if (fnWs.has(fn)) {
      return;
    }
    fnWs.add(fn);
    fn();
  }

  const hook: MakeBilibiliGreatThanEverBeforeHook = {
    addStyle(style: string) {
      styles.push(style);
    },
    onBeforeFetch(cb) {
      onBeforeFetchHooks.add(cb);
    },
    onFetchStart(cb) {
      onFetchStartHooks.add(cb);
    },
    onFetchError(cb) {
      onFetchErrorHooks.add(cb);
    },
    onResponse(cb) {
      onResponseHooks.add(cb);
    },
    onXhrOpen(cb) {
      xhrHooks.open.add(cb);
    },
    onXhrResponse(cb) {
      xhrHooks.response.add(cb);
    },
    onXhrSend(cb) {
      xhrHooks.send.add(cb);
    },
    onlyCallOnce,
    nativeFetch,
    player
  };

  /** Always on, whatever is enabled: no-p2p and thread-ripper are its phases */
  initPlayerInterceptor(hook);

  const hostname = unsafeWindow.location.hostname;
  const pathname = unsafeWindow.location.pathname;

  for (let i = 0, len = modules.length; i < len; i++) {
    const mod = modules[i];

    const enabled = initModuleMenu(mod);
    if (!enabled) {
      logger.log(`[${mod.name}] disabled -- skipping`);
      continue;
    }

    if (mod.any) {
      logger.log(`[${mod.name}] "any" ${unsafeWindow.location.href}`);
      mod.any(hook);
    }
    switch (hostname) {
      case 'www.bilibili.com': {
        if (pathname.startsWith('/read/cv')) {
          if (mod.onCV) {
            logger.log(`[${mod.name}] "onCV" ${unsafeWindow.location.href}`);
            mod.onCV(hook);
          }
        } else if (pathname.startsWith('/video/')) {
          if (mod.onVideo) {
            logger.log(`[${mod.name}] "onVideo" ${unsafeWindow.location.href}`);
            mod.onVideo(hook);
          }
          if (mod.onVideoOrBangumi) {
            logger.log(`[${mod.name}] "onVideoOrBangumi" ${unsafeWindow.location.href}`);
            mod.onVideoOrBangumi(hook);
          }
        } else if (pathname.startsWith('/bangumi/play/')) {
          if (mod.onVideo) {
            logger.log(`[${mod.name}] "onVideo" ${unsafeWindow.location.href}`);
            mod.onVideo(hook);
          }
          if (mod.onBangumi) {
            logger.log(`[${mod.name}] "onBangumi" ${unsafeWindow.location.href}`);
            mod.onBangumi(hook);
          }
          if (mod.onVideoOrBangumi) {
            logger.log(`[${mod.name}] "onVideoOrBangumi" ${unsafeWindow.location.href}`);
            mod.onVideoOrBangumi(hook);
          }
        }
        break;
      }
      case 'live.bilibili.com': {
        if (mod.onLive) {
          logger.log(`[${mod.name}] "onLive" ${unsafeWindow.location.href}`);
          mod.onLive(hook);
        }
        break;
      }
      case 't.bilibili.com': {
        if (mod.onStory) {
          logger.log(`[${mod.name}] "onStory" ${unsafeWindow.location.href}`);
          mod.onStory(hook);
        }
        break;
      }
      // no default
    }
  }

  // Add Style
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(styles.join('\n'));
  document.adoptedStyleSheets.push(sheet);
  // Override fetch
  (($fetch) => {
    const boundFetch: typeof fetch = $fetch.bind(unsafeWindow);
    unsafeWindow.fetch = async function (...$fetchArgs) {
      const fetchContext: FetchContext = {};
      /** Each hook gets the arguments the previous one returned */
      let fetchArgs: typeof $fetchArgs = $fetchArgs;
      let mockResponse: Response | null = null;
      let abortFetch = false;
      for (const onBeforeFetch of onBeforeFetchHooks) {
        try {
          const result = onBeforeFetch(fetchArgs, fetchContext);
          if (result === null) {
            abortFetch = true;
            break;
          }
          if ('body' in result) {
            abortFetch = true;
            mockResponse = result;
            break;
          }
          fetchArgs = result;
        } catch (e) {
          logger.error('Failed to replace fetcherArgs', e, { fetchArgs });
        }
      }

      if (abortFetch) {
        logger.debug('Fetch aborted', { fetchArgs: $fetchArgs, mockResponse });

        return mockResponse ?? new Response();
      }

      const startedAt = performance.now();
      const cleanups: Array<() => void> = [];
      try {
        for (const onFetchStart of onFetchStartHooks) {
          try {
            const cleanup = onFetchStart(fetchArgs, startedAt, fetchContext);
            if (cleanup) {
              cleanups.push(cleanup);
            }
          } catch (e) {
            logger.error('Failed to run onFetchStart hook', e, { fetchArgs });
          }
        }

        let response: Response;
        try {
          response = await Reflect.apply($fetch, this, fetchArgs);
        } catch (error) {
          for (const onFetchError of onFetchErrorHooks) {
            let recovered: Response | null = null;
            try {
              // eslint-disable-next-line no-await-in-loop -- hook
              recovered = await onFetchError(error, fetchArgs, boundFetch, startedAt, fetchContext);
            } catch (e) {
              logger.error('Failed to run onFetchError hook', e, { fetchArgs });
            }
            if (recovered !== null) {
              return recovered;
            }
          }
          throw error;
        }
        for (const onResponse of onResponseHooks) {
          // eslint-disable-next-line no-await-in-loop -- hook
          response = await onResponse(response, fetchArgs, boundFetch, fetchContext);
        }
        return response;
      } finally {
        for (let i = cleanups.length - 1; i >= 0; i--) {
          try {
            cleanups[i]();
          } catch (e) {
            logger.error('Failed to run fetch cleanup', e, { fetchArgs });
          }
        }
      }
    };
    // Polyfills and feature detection test fetch for `[native code]` (e.g. Sentry's `isNativeFetch`)
    // eslint-disable-next-line @typescript-eslint/unbound-method -- only stringified
    disguiseAsNative(unsafeWindow.fetch, $fetch);
  // eslint-disable-next-line @typescript-eslint/unbound-method -- cache original method
  })(unsafeWindow.fetch);

  unsafeWindow.XMLHttpRequest = PatchedXMLHttpRequest;
})(unsafeWindow);
