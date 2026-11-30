import { describe, expect, it } from 'vitest';
import { releaseOnlyInitializedBindings } from '../src/render/bindingRelease';

// 用 three.js 自己的 Bindings（管共用参数组引用数的那个类），后端、统计这些换成只记账的替身。
// @types/three 没有这个内部类的类型：用变量当模块名，免得类型检查去找声明
const BINDINGS_MODULE = 'three/src/renderers/common/Bindings.js';

interface BindingsInternal {
  getForRender(ro: FakeRenderObject): unknown;
  deleteForRender(ro: FakeRenderObject): void;
  get(o: unknown): { usedTimes?: number };
}

interface FakeRenderObject {
  name: string;
  getBindings(): unknown[];
  bindingCalls: number;
}

async function setup() {
  const { default: Bindings } = (await import(/* @vite-ignore */ BINDINGS_MODULE)) as { default: new (...args: unknown[]) => BindingsInternal };
  const destroyed: unknown[] = [];
  const backend = {
    createUniformBuffer() {},
    destroyUniformBuffer(binding: unknown) {
      destroyed.push(binding);
    },
    createBindings() {},
    deleteBindGroupData() {},
  };
  const info = { createUniformBuffer() {}, destroyUniformBuffer() {} };
  const bindings = new Bindings(backend, {}, {}, {}, {}, info);
  // 一个渲染上下文里共用的 render 组：一块参数缓冲（摄像机矩阵这些）
  const buffer = { isUniformBuffer: true, release() {} };
  const renderGroup = { name: 'render', bindings: [buffer] };
  const ro = (name: string): FakeRenderObject => {
    const o: FakeRenderObject = {
      name,
      bindingCalls: 0,
      getBindings() {
        o.bindingCalls++;
        return [renderGroup];
      },
    };
    return o;
  };
  return { bindings, destroyed, buffer, renderGroup, ro };
}

describe('释放绘制对象时只退还它占过的共用参数组', () => {
  it('three.js 原来的做法：建了没画就释放的对象也减引用数，别的物体还在用的缓冲被提前销毁', async () => {
    // 这条要是不成立了（three.js 自己修好了），bindingRelease.ts 那层就可以去掉
    const { bindings, destroyed, buffer, ro } = await setup();
    const a = ro('a');
    const b = ro('b');
    const deferred = ro('分批建材质时推迟的物体');
    bindings.getForRender(a);
    bindings.getForRender(b);
    bindings.deleteForRender(deferred);
    bindings.deleteForRender(a);
    // b 还要画，缓冲却已经没了：这就是起飞后马上切低画质时的 “used in submit while destroyed”
    expect(destroyed).toEqual([buffer]);
  });

  it('装上以后：没画过的对象释放时不动引用数，最后一个用它的物体释放时才销毁', async () => {
    const { bindings, destroyed, buffer, renderGroup, ro } = await setup();
    expect(releaseOnlyInitializedBindings({ _bindings: bindings })).toBe(true);
    const a = ro('a');
    const b = ro('b');
    const deferred = ro('推迟的物体');
    bindings.getForRender(a);
    bindings.getForRender(b);
    expect(bindings.get(renderGroup).usedTimes).toBe(2);
    bindings.deleteForRender(deferred);
    // 也没为一个要扔掉的对象去建它的绑定（那要现场建节点图）
    expect(deferred.bindingCalls).toBe(0);
    expect(bindings.get(renderGroup).usedTimes).toBe(2);
    bindings.deleteForRender(a);
    expect(destroyed).toEqual([]);
    bindings.deleteForRender(b);
    expect(destroyed).toEqual([buffer]);
  });

  it('推迟的物体后来画了，就和别的物体一样计数', async () => {
    const { bindings, destroyed, buffer, renderGroup, ro } = await setup();
    releaseOnlyInitializedBindings({ _bindings: bindings });
    const a = ro('a');
    const late = ro('下一帧才画的物体');
    bindings.getForRender(a);
    bindings.getForRender(late);
    expect(bindings.get(renderGroup).usedTimes).toBe(2);
    bindings.deleteForRender(late);
    expect(destroyed).toEqual([]);
    bindings.deleteForRender(a);
    expect(destroyed).toEqual([buffer]);
  });

  it('同一个对象释放两次只减一次', async () => {
    const { bindings, destroyed, renderGroup, ro } = await setup();
    releaseOnlyInitializedBindings({ _bindings: bindings });
    const a = ro('a');
    const b = ro('b');
    bindings.getForRender(a);
    bindings.getForRender(b);
    bindings.deleteForRender(a);
    bindings.deleteForRender(a);
    expect(bindings.get(renderGroup).usedTimes).toBe(1);
    expect(destroyed).toEqual([]);
  });

  it('装两次只套一层；不是 three.js 的渲染器就不装', async () => {
    const { bindings } = await setup();
    expect(releaseOnlyInitializedBindings({ _bindings: bindings })).toBe(true);
    const wrapped = bindings.deleteForRender;
    expect(releaseOnlyInitializedBindings({ _bindings: bindings })).toBe(true);
    expect(bindings.deleteForRender).toBe(wrapped);
    expect(releaseOnlyInitializedBindings({})).toBe(false);
    expect(releaseOnlyInitializedBindings(null)).toBe(false);
    expect(releaseOnlyInitializedBindings({ _bindings: { deleteForRender() {} } })).toBe(false);
  });
});
