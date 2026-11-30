// 记下 three.js 编不好渲染管线时写在控制台里的原因，加载失败时写进加载诊断。
// 原来加载诊断（玩家点“查看加载诊断”、反馈邮件里那几行）只有一句“着色器编译失败”：
// 哪个材质、哪一行、驱动说了什么都只在玩家手机的控制台里，作者看不到。
// three.js 允许接管它的控制台输出（setConsoleFunction）：这里照常转给浏览器控制台，顺手留下和管线失败有关的几条。
import { getConsoleFunction, setConsoleFunction } from 'three/webgpu';

type Kind = 'log' | 'warn' | 'error';
type ConsoleFn = (type: Kind, message: string, ...params: unknown[]) => void;

/** three.js 的两种说法：“…pipeline creation failed (标签): 原因”，和着色器自己的报错“WebGPURenderer [标签 / fragment error] at line 12: …” */
const FAILED = /pipeline creation failed/i;
const DIAGNOSTIC = /WebGPURenderer \[[^\]]+ error\]/;
const KEEP = 6;

let recent: string[] = [];
let installed = false;

/** 接管 three.js 的控制台输出（只装一次，之前别人装的照样转过去） */
export function installGpuErrorLog(): void {
  if (installed) return;
  installed = true;
  const previous = getConsoleFunction() as ConsoleFn | null;
  setConsoleFunction(((type: Kind, message: string, ...params: unknown[]) => {
    if (type === 'error' && typeof message === 'string' && (FAILED.test(message) || DIAGNOSTIC.test(message)) && recent.length < KEEP) {
      recent.push(message.replace(/\s+/g, ' ').trim());
    }
    if (previous) return previous(type, message, ...params);
    // 和 three.js 自己打印的一样：带着调用位置（TSL 的报错）就打成一个错误对象
    const trace = params[0] as { isStackTrace?: boolean; getError?: (m: string) => unknown } | undefined;
    if (type !== 'log' && trace?.isStackTrace && trace.getError) console[type](trace.getError(message));
    else console[type](message, ...params);
  }) as Parameters<typeof setConsoleFunction>[0]);
}

/** 开始新一轮编译前清掉上一轮的 */
export function clearPipelineErrors(): void {
  recent = [];
}

/**
 * 最有用的一句：着色器自己报的错（第几行、错在哪）优先，没有就用管线失败的原因（驱动内部错误时只有这一句）。
 * 去掉 “THREE.WebGPURenderer” 这些前缀，限制长度（加载诊断一共只留 300 个字）
 */
export function pipelineErrorSummary(max = 230): string | null {
  const pick = recent.find((m) => DIAGNOSTIC.test(m)) ?? recent.find((m) => FAILED.test(m));
  if (!pick) return null;
  const text = pick.replace(/^THREE\.\s*/, '').replace(/^WebGPURenderer:?\s*/, '');
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
}

/** 加载失败是不是 WebGPU 编不好着色器（这时可以建议改用 WebGL2） */
export function isShaderCompileError(error: unknown): boolean {
  return error instanceof Error && error.name === 'ShaderCompileError';
}

/** 编不好着色器的那个错误：带上原因，名字用来认 */
export function shaderCompileError(): Error {
  const detail = pipelineErrorSummary();
  return Object.assign(new Error(detail ? `着色器编译失败：${detail}` : '着色器编译失败'), { name: 'ShaderCompileError' });
}
