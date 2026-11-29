// 入口：先定语言、加载字典，再加载游戏。
// 顺序不能反：地图、课程、勋章这些文字是模块加载时就建好的表，字典要在它们之前到位（见 i18n/index.ts）。

import { initI18n } from './i18n';

declare global {
  interface Window {
    __rotorBoot?: {
      stage(next: 'language' | 'game' | 'physics' | 'graphics'): void;
      fail(reason?: string, canRetry?: boolean): void;
      handoff(): void;
    };
  }
}

// Deferring inside an async function also keeps top-level await out of the entry.
async function start(): Promise<void> {
  const status = window.__rotorBoot;
  try {
    status?.stage('language');
    await initI18n();
    status?.stage('game');
    const { boot } = await import('./boot');
    await boot();
  } catch (error) {
    console.error('Game startup failed', error);
    status?.fail();
  }
}
void start();
