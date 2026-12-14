import { extractDash } from '../core/player/registry';
import { isObject } from '../utils/is-object';
import { logger } from '../logger';
import type { MakeBilibiliGreatThanEverBeforeModule } from '../types';

// only call once, since fucking Bilibili now storming us with AV1 check
const logAv1Disabled = {
  MediaSource_isTypeSupported(this: void) {
    logger.info('AV1 disabled!', { meta: 'MediaSource.isTypeSupported' });
  },
  HTMLVideoElement_canPlayType(this: void) {
    logger.info('AV1 disabled!', { meta: 'HTMLVideoElement.prototype.canPlayType' });
  }
};

const disableAV1: MakeBilibiliGreatThanEverBeforeModule = {
  name: 'disable-av1',
  description: '防止叔叔用 AV1 格式燃烧你的 CPU 并省下棺材钱',
  any({ onlyCallOnce }) {
    ((origCanPlayType) => {
      // eslint-disable-next-line sukka/class-prototype -- override native method
      HTMLMediaElement.prototype.canPlayType = function (type) {
        if (type.includes('av01')) {
          onlyCallOnce(logAv1Disabled.HTMLVideoElement_canPlayType);
          return '';
        };
        return origCanPlayType.call(this, type);
      };
      // eslint-disable-next-line @typescript-eslint/unbound-method -- override native method
    })(HTMLMediaElement.prototype.canPlayType);
    ((origIsTypeSupported) => {
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- can be nullable
      if (origIsTypeSupported == null) return false;

      unsafeWindow.MediaSource.isTypeSupported = function (type) {
        if (type.includes('av01')) {
          onlyCallOnce(logAv1Disabled.MediaSource_isTypeSupported);
          return false;
        }
        return origIsTypeSupported.call(this, type);
      };
      // eslint-disable-next-line @typescript-eslint/unbound-method -- override native method
    })(unsafeWindow.MediaSource.isTypeSupported);
  }
};

export default disableAV1;

const alternativeCodec = /^(?:avc1|hvc1|hev1)\./i;
const av1Codec = /^av01\./i;

// Keep qualities that the server only offers in AV1.
export function filterAV1(json: Record<string, unknown>): boolean {
  const dash = extractDash(json);
  if (!dash || !Array.isArray(dash.video)) {
    return false;
  }
  const videos: unknown[] = dash.video;
  const alternatives = new Set<number>();
  for (let i = 0, len = videos.length; i < len; i++) {
    const item = videos[i];
    if (isObject(item) && typeof item.id === 'number' && typeof item.codecs === 'string'
      && alternativeCodec.test(item.codecs) && (item.baseUrl || item.base_url)) {
      alternatives.add(item.id);
    }
  }
  const filtered = videos.filter(item => {
    if (!isObject(item) || typeof item.id !== 'number' || !alternatives.has(item.id)) {
      return true;
    }
    return typeof item.codecs === 'string' ? !av1Codec.test(item.codecs) : item.codecid !== 13;
  });
  if (filtered.length === videos.length) {
    return false;
  }
  dash.video = filtered;
  return true;
}
