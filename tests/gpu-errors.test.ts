import { afterEach, describe, expect, it, vi } from 'vitest';
import { error, warn } from 'three/webgpu';
import { clearPipelineErrors, installGpuErrorLog, isShaderCompileError, pipelineErrorSummary, shaderCompileError } from '../src/render/gpuErrors';

describe('管线编不好时记下 three.js 报的原因', () => {
  afterEach(() => {
    clearPipelineErrors();
    vi.restoreAllMocks();
  });

  it('照常转给浏览器控制台，只留下和管线失败有关的报错', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    installGpuErrorLog();
    installGpuErrorLog(); // 装两次也只套一层
    warn('WebGPURenderer: Render pipeline creation failed (warn only)');
    error('TSL: something unrelated');
    expect(pipelineErrorSummary()).toBeNull();
    error('WebGPURenderer: Async render pipeline creation failed (MeshStandardNodeMaterial): Internal error: compile failed');
    expect(consoleError).toHaveBeenCalledTimes(2);
    expect(consoleError).toHaveBeenLastCalledWith('THREE.WebGPURenderer: Async render pipeline creation failed (MeshStandardNodeMaterial): Internal error: compile failed');
    expect(consoleWarn).toHaveBeenCalledOnce();
    expect(pipelineErrorSummary()).toBe('Async render pipeline creation failed (MeshStandardNodeMaterial): Internal error: compile failed');
  });

  it('着色器自己报的错（第几行、错在哪）优先，换行合成一行', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    installGpuErrorLog();
    error('WebGPURenderer: Async render pipeline creation failed (Terrain): [Invalid ShaderModule "fragment"] is invalid.');
    error('WebGPURenderer [Terrain / fragment error] at line 12:5: unresolved identifier\n  let a = b;\n      ^');
    expect(pipelineErrorSummary()).toBe('[Terrain / fragment error] at line 12:5: unresolved identifier let a = b; ^');
  });

  it('太长的截断（加载诊断一共只留 300 个字），新一轮编译前清空', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    installGpuErrorLog();
    error('WebGPURenderer: Render pipeline creation failed (Long): ' + 'x'.repeat(500));
    const text = pipelineErrorSummary(80)!;
    expect(text).toHaveLength(80);
    expect(text.endsWith('…')).toBe(true);
    clearPipelineErrors();
    expect(pipelineErrorSummary()).toBeNull();
  });

  it('编不好着色器的错误带上原因，按名字认得出来', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    installGpuErrorLog();
    expect(shaderCompileError().message).toBe('着色器编译失败');
    error('WebGPURenderer: Async render pipeline creation failed (Sky): Internal error');
    const e = shaderCompileError();
    expect(e.message).toBe('着色器编译失败：Async render pipeline creation failed (Sky): Internal error');
    expect(isShaderCompileError(e)).toBe(true);
    expect(isShaderCompileError(new Error('着色器编译失败'))).toBe(false);
    expect(isShaderCompileError('ShaderCompileError')).toBe(false);
  });
});
