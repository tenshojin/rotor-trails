// 释放一个绘制对象时，只退还它真正占过的共用参数组。
//
// three.js 给每个渲染上下文里共用的参数块（render 组：摄像机矩阵、各层阴影的矩阵……）记一个引用数：
// 一个绘制对象第一次画（Bindings.getForRender → _createBindings）时加一，释放（deleteForRender）时减一，
// 减到 0 就把那块显卡缓冲销毁。可 deleteForRender 不看这个对象有没有加过：建了、还没画就被释放的对象也照样减一。
// 我们的分批建材质（WorldView.budgetBuild）每帧只建一部分，推迟的物体这一帧先不画，但它的绘制对象已经建好了；
// three.js 自己的 compileAsync 在建节点图时也会让出主线程，这期间对象被释放也是一样。
// 这种对象一被释放（换画质时换地形材质、换后期管线），引用数就少算一次。实测起飞后马上切低画质，
// 太阳阴影贴图那一层的 render 参数组被 50 个物体用着、只记了 42；少算够多就减到 0，缓冲被销毁，还在用它的物体一提交就报
// “[Buffer "bindingBuffer…_render_(vertex,fragment,compute)"] used in submit while destroyed”，
// 下一次往里写参数时 writeBuffer 拿到的是 undefined，游戏中断（app 变成 disposed）。
//
// 这里包一层：没画过（initialized 不是 true）的绘制对象只清掉自己的记录，不去动共用参数组的引用数，
// 也不调用 getBindings()（那会为一个要扔掉的对象现场建节点图）。画过的照旧交给 three.js。

interface DataMapLike {
  has(object: unknown): boolean;
  get(object: unknown): { initialized?: boolean } | undefined;
  delete(object: unknown): unknown;
}

type DeleteForRender = (this: DataMapLike, renderObject: unknown) => void;

interface BindingsLike extends DataMapLike {
  deleteForRender?: DeleteForRender;
  [PATCHED]?: true;
}

const PATCHED = Symbol('initializedBindingRelease');

/**
 * 装到渲染器上（要在 renderer.init() 之后：那时才有 _bindings）。装过的不再装。
 * 不是 three.js 的渲染器（单元测试里的替身）就不装，返回 false。
 */
export function releaseOnlyInitializedBindings(renderer: unknown): boolean {
  const bindings = (renderer as { _bindings?: BindingsLike } | null)?._bindings;
  const original = bindings?.deleteForRender;
  if (!bindings || typeof original !== 'function' || typeof bindings.has !== 'function' || typeof bindings.get !== 'function' || typeof bindings.delete !== 'function') return false;
  if (bindings[PATCHED]) return true;
  bindings.deleteForRender = function (this: DataMapLike, renderObject: unknown): void {
    if (this.has(renderObject) && this.get(renderObject)?.initialized === true) {
      original.call(this, renderObject);
      return;
    }
    this.delete(renderObject);
  };
  bindings[PATCHED] = true;
  return true;
}
