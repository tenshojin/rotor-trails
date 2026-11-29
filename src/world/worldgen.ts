// 世界生成：地形 → 停机坪 → 道具（渲染几何 + 碰撞体）→ 植被。仿真与渲染共用同一份结果。

import { abortable, assertLive } from '../core/abortable';
import type { RealAssetLoad } from './realAssets';
import { Rng } from '../core/noise';
import { makeFlowMap, type FlowMap } from './flow';
import type { MapDef, PadDef, V3 } from '../maps/types';
import { obstacleTop } from '../sim/routeCheck';
import { HeightBuilder, type Heightfield } from '../sim/terrain';
import { bridgeDeckY, buildingFrame, loadRealData, loadRealTrees, outerForest, type RealData } from './realData';
import { PropBuilder, type ColliderSpec } from './propBuilder';
import { makeMovers, type Mover } from '../sim/movers';
import { cloneMapForGen, shapeTerrain, type ShapeStage } from './shape';
import type { ShapedTerrain } from './genJobs';
import { buildPad, type PropCtx } from './props/common';
import { PROP_FNS } from './props/index';
import { scatterTrees, type TreeSet } from './vegetation';
import { tr } from '../i18n';

export interface WorldData {
  /** 真实地形的原始数据 */
  real?: RealData;
  map: MapDef;
  terrain: Heightfield;
  /** Procedural material mask (aerial maps with surveyed trees use real.lowSurface instead). */
  surface: Uint8Array;
  /** 汇流图（水系） */
  flow: FlowMap;
  builder: PropBuilder;
  colliders: ColliderSpec[];
  trees: TreeSet;
  pads: Map<string, PadDef>;
  ctx: PropCtx;
  /** 会动的东西（船、路上的车、绕场的小飞机）：位置只看时间，物理和画面共用 */
  movers: Mover[];
  /** 后台线程顺手算好的地形宏观图像素（render/terrainMacro.ts）；没有就在构建画面时当场算 */
  macro?: Uint8Array;
}

export interface GenOptions {
  realAssets?: RealAssetLoad;
  signal?: AbortSignal;
  /**
   * 把地形成形（最占时间的一段：地形函数、河流下切、雨水侵蚀，连同水系图和地形宏观图）交给后台线程，
   * 见 world/genWorker.ts 的 shapeOffThread。失败了就在主线程上照常做，结果一样
   */
  offThread?: (map: MapDef, stage: (s: ShapeStage) => void, signal?: AbortSignal) => Promise<ShapedTerrain>;
}

export type ProgressFn = (p: number, label: string) => void;

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

export async function generateWorld(map: MapDef, withMesh: boolean, progress?: ProgressFn, opts: GenOptions = {}): Promise<WorldData> {
  const signal = opts.signal;
  assertLive(signal);
  const recipe = map;
  // 自动航点高度与补给绑定属于这次生成的结果，不应写回共享的地图配方。
  map = cloneMapForGen(map);
  progress?.(0.05, map.real ? tr('下载真实地形') : tr('生成地形'));
  await tick();
  const stage = (s: ShapeStage): void => {
    assertLive(signal);
    if (s === 'dissect') progress?.(0.15, tr('河流下切'));
    else progress?.(0.25, tr('雨水侵蚀'));
  };
  let shaped: ShapedTerrain | null = null;
  if (!map.real && opts.offThread) {
    try {
      shaped = await abortable(opts.offThread(recipe, (s) => { if (!signal?.aborted) stage(s); }, signal), signal);
    } catch (error) {
      assertLive(signal);
      console.warn('后台线程没能生成地形，改在主线程上生成：', error);
    }
  }
  let hb: HeightBuilder;
  let real: RealData | undefined;
  assertLive(signal);
  if (shaped) {
    hb = new HeightBuilder(map.size, map.res, shaped.data, shaped.surface);
    hb.rimWobble = shaped.rimWobble;
    shaped.rivers?.forEach((pts, i) => {
      const r = map.rivers?.[i];
      if (r) r.pts = pts;
    });
  } else {
    real = map.real ? await loadRealData(map.real, opts.realAssets) : undefined;
    assertLive(signal);
    // The grids belong to this map alone. Reuse the core for pad flattening and
    // collisions rather than retaining two 4097² Float32Arrays (64 MiB each).
    hb = new HeightBuilder(map.size, map.res, real?.levels[0].data, real && map.real?.trees ? false : undefined);
    if (real) {
      // 地图外面的远景和阳光的山影都从测绘数据里取
      map.farTerrain = (x, z) => real!.heightAt(x, z);
    }
    await shapeTerrain(map, hb, async (s) => {
      stage(s);
      await tick();
    });
  }
  assertLive(signal);
  const terrain = hb.build();
  if (real && map.flightSize) terrain.outer = real.outer;
  progress?.(0.45, tr('布置建筑与停机坪'));
  await tick();
  assertLive(signal);
  const waterLevel = map.waterLevel;
  const ctx: PropCtx = {
    terrain,
    waterLevel,
    ground: (x, z) => Math.max(terrain.heightAt(x, z), waterLevel ?? -Infinity),
    // 地形高度已经定了，这里只往地表掩码（hb.surface，与 world.surface 是同一份）里画路面、院子
    paintPath: (ch, pts, w, f, s = 1) => void hb.paintPath(ch, pts, w, f, s),
    paintCircle: (ch, x, z, r, f, s = 1) => void hb.paintCircle(ch, x, z, r, f, s),
    paintRect: (ch, x, z, rot, hw, hd, f, s = 1) => void hb.paintRect(ch, x, z, rot, hw, hd, f, s),
  };
  const B = new PropBuilder(withMesh);
  const pads = new Map<string, PadDef>();
  for (const p of map.pads) {
    pads.set(p.id, p);
    buildPad(B, p, ctx);
  }
  const rng = new Rng(map.seed * 31 + 5);
  for (const d of map.props) {
    const fn = PROP_FNS[d.type];
    if (!fn) throw new Error(`未知道具类型：${d.type}`);
    const y = d.ground ? terrain.heightAt(d.pos[0], d.pos[2]) + d.pos[1] : d.pos[1];
    B.at(d.pos[0], y, d.pos[2], d.rotY ?? 0, d.s ?? 1);
    B.defaultTag = { kind: 'structure', id: d.type };
    fn(B, d, rng, ctx);
  }
  progress?.(0.65, tr('种植植被'));
  await tick();
  assertLive(signal);
  const flow = shaped?.flow ?? makeFlowMap(real ? real.low : terrain, map.waterLevel);
  const keepOut = map.pads.map((p): [number, number, number] => [p.pos[0], p.pos[2], p.size * 0.75 + 14]);
  // 照着航拍描的房子：撞得上，房子里面不长树
  for (const b of map.real?.buildings ?? []) {
    const f = buildingFrame(terrain, b);
    const hh = (f.top + b[6] * 0.6 - f.base) / 2;
    B.colliders.push({ kind: 'box', c: [b[0], f.base + hh, b[1]], h: [b[2] / 2, hh, b[3] / 2], rotY: (-b[4] * Math.PI) / 180, tag: { kind: 'structure', id: 'building' } });
    keepOut.push([b[0], b[1], Math.hypot(b[2], b[3]) / 2 + 1]);
  }
  for (const b of map.real?.bridges ?? []) {
    const len = Math.hypot(b[2] - b[0], b[3] - b[1]);
    B.colliders.push({ kind: 'box', c: [(b[0] + b[2]) / 2, bridgeDeckY(terrain, b) + 2, (b[1] + b[3]) / 2], h: [len / 2, 3, 1.4], rotY: -Math.atan2(b[3] - b[1], b[2] - b[0]), tag: { kind: 'structure', id: 'bridge' } });
  }
  const realTrees = map.real && (await loadRealTrees(map.real, terrain, keepOut, opts.realAssets));
  assertLive(signal);
  const trees = realTrees ? outerForest(map, terrain, realTrees, map.flightSize ?? map.size) : scatterTrees(map, terrain, hb.surface, B.footprints, flow);
  const movers = makeMovers(map, (x, z) => terrain.heightAt(x, z), ctx.ground);
  const world: WorldData = { map, terrain, surface: hb.surface, flow, builder: B, colliders: B.colliders, trees, pads, ctx, real, movers, macro: shaped?.macro };
  resolveAutoAltitudes(world);
  attachPickupsToNodes(world);
  progress?.(0.8, tr('完成'));
  return world;
}

/** 计算 autoAlt 航点的高度：取前后航段沿线（含两侧 20 m）的最高障碍 + 余量。 */
export function resolveAutoAltitudes(world: WorldData): void {
  const map = world.map;
  if (!map.nodes.some((n) => n.autoAlt !== undefined)) return;
  const maxAlong = (a: V3, b: V3) => {
    const len = Math.hypot(b[0] - a[0], b[2] - a[2]);
    const n = Math.max(1, Math.ceil(len / 15));
    let m = -Infinity;
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      m = Math.max(m, obstacleTop(world, a[0] + (b[0] - a[0]) * t, a[2] + (b[2] - a[2]) * t, 20));
    }
    return m;
  };
  const nodeMap = new Map(map.nodes.map((n) => [n.id, n] as const));
  const spawn = world.pads.get(map.spawn.padId)!.pos;
  let start: V3 = spawn;
  for (const leg of map.legs) {
    const obj = map.mission.main.find((o) => o.id === leg.to);
    const goal: V3 = obj ? obj.approach : start;
    for (const path of leg.paths) {
      const seq: V3[] = [start, ...path.nodes.map((id) => nodeMap.get(id)!.pos), goal];
      path.nodes.forEach((id, k) => {
        const nd = nodeMap.get(id)!;
        if (nd.autoAlt === undefined) return;
        const i = k + 1;
        const m = Math.max(maxAlong(seq[i - 1], seq[i]), maxAlong(seq[i], seq[i + 1]));
        nd.pos = [nd.pos[0], Math.max(nd.pos[1], Math.round(m + nd.autoAlt)), nd.pos[2]];
        seq[i] = nd.pos;
      });
    }
    start = obj && obj.kind === 'inspect' ? (obj.route ?? obj.points.map((p) => p.pos)).slice(-1)[0] : goal;
  }
}

/** 绑定在航点上的拾取物跟随航点的最终位置（航点可能被 autoAlt 抬高）。 */
function attachPickupsToNodes(world: WorldData): void {
  const map = world.map;
  for (const p of map.pickups) {
    if (!p.node) continue;
    const nd = map.nodes.find((n) => n.id === p.node);
    if (nd) p.pos = [nd.pos[0], nd.pos[1], nd.pos[2]];
  }
}
