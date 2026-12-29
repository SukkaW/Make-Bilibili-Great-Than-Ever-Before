import { onDOMContentLoaded } from '../utils/on-load-event';
import type { MakeBilibiliGreatThanEverBeforeModule } from '../types';
import { defineReadonlyProperty } from '../utils/define-readonly-property';

declare global {
  interface Window {
    original?: {
      reprint: string
    }
  }
}

const fixCopyInCV: MakeBilibiliGreatThanEverBeforeModule = {
  name: 'fix-copy-in-cv',
  description: '修复文章复制功能',
  onCV({ addStyle }) {
    if (unsafeWindow.original) {
      defineReadonlyProperty(unsafeWindow.original, 'reprint', '1');
    }

    onDOMContentLoaded(() => {
      document.querySelector('.article-holder')?.classList.remove('unable-reprint');
    });
    const article = '.article-holder, .opus-module-content, .opus-module-title__content';
    addStyle(`:is(${article}), :is(${article}) * { user-select: text !important; -webkit-user-select: text !important; }`);

    // The article may be mounted after document-start or replaced by client navigation.
    unsafeWindow.addEventListener('copy', (event) => {
      const selection = document.getSelection();
      if (!selection || selection.isCollapsed) {
        return;
      }
      const node = selection.anchorNode;
      const element = node instanceof Element ? node : node?.parentElement;
      if (element?.closest(article) && !element.closest('input, textarea, [contenteditable]')) {
        event.stopImmediatePropagation();
      }
    }, { capture: true });
  }
};

export default fixCopyInCV;
