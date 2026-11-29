// 启动：兼容性检查（WebGL2 / WebAssembly）→ 初始化物理引擎 → 启动游戏。
// 入口是 main.ts：它先定好语言、加载字典，再加载这个文件（这里往下的模块一加载就要用到译文）。

import './ui/style.css';
import { App } from './game/app';
import { initPhysics } from './sim/physics';
import { tr } from './i18n';

let currentApp: App | null = null;
let bootDisposed = false;
import.meta.hot?.dispose(() => {
  bootDisposed = true;
  currentApp?.dispose();
});

function webgl2Supported(): boolean {
  try {
    const c = document.createElement('canvas');
    const gl = c.getContext('webgl2');
    const supported = !!gl;
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
    return supported;
  } catch {
    return false;
  }
}

export async function boot(): Promise<void> {
  const root = document.getElementById('app')!;
  const status = window.__rotorBoot;
  // WebGPU and WebGL2 are alternative backends. Avoid allocating a throwaway
  // WebGL context (or rejecting a WebGPU-capable device) on the WebGPU path.
  if ((!navigator.gpu || new URLSearchParams(location.search).get('backend') === 'webgl') && !webgl2Supported()) {
    status?.fail(tr('当前浏览器或显卡不支持 WebGL2，或者硬件加速已被关闭。'));
    return;
  }
  if (typeof WebAssembly !== 'object') {
    status?.fail(tr('当前浏览器不支持 WebAssembly，无法运行物理引擎。'), false);
    return;
  }
  try {
    status?.stage('physics');
    await initPhysics();
  } catch (e) {
    if (bootDisposed) return;
    status?.fail(tr('物理引擎初始化失败：') + String(e));
    return;
  }
  if (bootDisposed) return;
  status?.stage('graphics');
  try {
    // Renderer/audio/input construction can also fail; keep the recovery screen
    // available instead of leaving an empty page with an unhandled rejection.
    const app = currentApp = new App(root);
    (window as unknown as { __app: App }).__app = app;
    // 巡检工具用：自动驾驶按需加载，不进主包
    (window as unknown as { __loadAutopilot: () => Promise<unknown> }).__loadAutopilot = () => import('./sim/autopilot');
    await app.start();
  } catch (e) {
    currentApp?.dispose();
    currentApp = null;
    if (bootDisposed) return;
    console.error(e);
    status?.fail(tr('启动失败：') + String(e));
  }
}
