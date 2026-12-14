import { logger } from '../logger';
import type { MakeBilibiliGreatThanEverBeforeModule } from '../types';
import {
  indexedDB as mockIndexedDB
} from 'fake-indexeddb';
import { createRetrieKeywordFilter } from 'foxts/retrie';
import { createFakeNativeFunction } from '../utils/fake-native-function';
import { noop } from 'foxts/noop';

const defusedPattern = createRetrieKeywordFilter([
  'pbp3', 'pbp_', 'pbpstate',
  'BILI_MIRROR', 'MIRROR_TRACK', '__LOG', 'reporter-pb',
  'KV_CONFIG_SDK',
  'pcdn', 'nc_loader',
  'bpcfgzip'
]);

const defuseStorage: MakeBilibiliGreatThanEverBeforeModule = {
  name: 'disable-storage',
  description: '防止叔叔浪费你宝贵的 SSD 寿命',
  any() {
    deleteIndexedDB();

    ((origOpen) => {
      unsafeWindow.indexedDB.open = createFakeNativeFunction(function (this: IDBFactory, name, version) {
        if (defusedPattern(name)) {
          logger.trace('IndexedDB mocked!', { name, version });
          return mockIndexedDB.open(name, version);
        }

        logger.trace('IndexedDB opened!', { name, version });
        return origOpen.call(this, name, version);
      });
      // eslint-disable-next-line @typescript-eslint/unbound-method -- override native method
    })(unsafeWindow.indexedDB.open);

    ((orignalLocalStorage) => {
      for (let i = orignalLocalStorage.length - 1; i >= 0; i--) {
        const key = orignalLocalStorage.key(i);
        if (key && defusedPattern(key)) {
          orignalLocalStorage.removeItem(key);
          logger.info('localStorage removed!', { key });
        }
      }

      const store = new Map<string, string>();

      const mockedLocalStorage: Storage = {
        setItem(key, value) {
          if (defusedPattern(key)) {
            if (process.env.DEBUG) {
              logger.trace('localStorage.setItem mocked:', { key, value });
            } else {
              logger.info('localStorage.setItem mocked:', { key, value });
            }

            orignalLocalStorage.removeItem(key);
            store.set(key, value);
          } else {
            orignalLocalStorage.setItem(key, value);
          }
        },
        getItem(key) {
          if (defusedPattern(key)) {
            const value = store.has(key) ? store.get(key)! : null;

            if (process.env.DEBUG) {
              logger.trace('localStorage.getItem mocked:', { key, value });
            } else {
              logger.info('localStorage.getItem mocked:', { key, value });
            }

            return value;
          }

          // logger.trace('localStorage.getItem:', { key });
          return orignalLocalStorage.getItem(key);
        },
        removeItem(key) {
          if (defusedPattern(key)) {
            if (process.env.DEBUG) {
              logger.trace('localStorage.removeItem mocked:', { key });
            } else {
              logger.info('localStorage.removeItem mocked:', { key });
            }

            store.delete(key);
          } else {
            // logger.trace('localStorage.removeItem:', { key });
            orignalLocalStorage.removeItem(key);
          }
        },
        clear() {
          if (process.env.DEBUG) {
            logger.trace('localStorage.clear mocked');
          } else {
            logger.info('localStorage.clear mocked');
          }

          store.clear();
          orignalLocalStorage.clear();
        },
        get length() {
          return store.size + orignalLocalStorage.length;
        },
        key(index) {
          const persisted = orignalLocalStorage.length;
          if (index < persisted) {
            return orignalLocalStorage.key(index);
          }
          let offset = index - persisted;
          for (const key of store.keys()) {
            if (offset === 0) {
              return key;
            }
            offset--;
          }
          return null;
        }
      };

      Object.defineProperty(unsafeWindow, 'localStorage', {
        get() {
          return mockedLocalStorage;
        },
        enumerable: true,
        configurable: false,
        set: noop
      });
    })(unsafeWindow.localStorage);
  }
};

export default defuseStorage;

async function deleteIndexedDB() {
  if (!('databases' in unsafeWindow.indexedDB)) {
    return;
  }
  const dbs = await unsafeWindow.indexedDB.databases();
  for (let i = 0, len = dbs.length; i < len; i++) {
    const db = dbs[i];
    if (db.name && defusedPattern(db.name)) {
      logger.info('IndexedDB deleted!', { name: db.name });
      unsafeWindow.indexedDB.deleteDatabase(db.name);
    }
  }
}
