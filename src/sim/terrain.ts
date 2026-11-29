// 地形高度场：碰撞（Rapier heightfield）、渲染网格、导航净空检查共用同一份数据。
// 布局：行优先，index = iz * res + ix；x = -size/2 + ix*cell，z = -size/2 + iz*cell。
// 三角剖分与 Rapier（parry）默认方式一致：每个格子沿 (x0,z1)-(x1,z0) 对角线切成两个三角形，
// 因此 heightAt() 返回的高度与物理碰撞面完全一致（有单元测试校验）。

import { clamp, smoothstep } from '../core/math';

export type Vec2 = [number, number];

export class Heightfield {
  readonly size: number;
  readonly res: number;
  readonly cell: number;
  readonly half: number;
  readonly data: Float32Array;
  minH = Infinity;
  maxH = -Infinity;
  /** 超大地图：核心区外面还能飞，高度接这一层（粗一些，见 world/realData.ts） */
  outer: Heightfield | null = null;

  constructor(size: number, res: number, data: Float32Array) {
    this.size = size;
    this.res = res;
    this.cell = size / (res - 1);
    this.half = size / 2;
    this.data = data;
    for (let i = 0; i < data.length; i++) {
      const h = data[i];
      if (h < this.minH) this.minH = h;
      if (h > this.maxH) this.maxH = h;
    }
  }

  grid(ix: number, iz: number): number {
    const r = this.res;
    ix = ix < 0 ? 0 : ix >= r ? r - 1 : ix;
    iz = iz < 0 ? 0 : iz >= r ? r - 1 : iz;
    return this.data[iz * r + ix];
  }

  /** 与物理碰撞面一致的高度。 */
  heightAt(x: number, z: number): number {
    if (this.outer && (x < -this.half || x > this.half || z < -this.half || z > this.half)) return this.outer.heightAt(x, z);
    const gx = clamp((x + this.half) / this.cell, 0, this.res - 1.000001);
    const gz = clamp((z + this.half) / this.cell, 0, this.res - 1.000001);
    const ix = Math.floor(gx);
    const iz = Math.floor(gz);
    const fx = gx - ix;
    const fz = gz - iz;
    const r = this.res;
    const i0 = iz * r + ix;
    const h00 = this.data[i0];
    const hx = this.data[i0 + 1];
    const hz = this.data[i0 + r];
    const hxz = this.data[i0 + r + 1];
    if (fx + fz <= 1) return h00 + fx * (hx - h00) + fz * (hz - h00);
    return hxz + (1 - fx) * (hz - hxz) + (1 - fz) * (hx - hxz);
  }

  /** 平滑法线（中心差分），用于着色与坡度判断。 */
  normalAt(x: number, z: number, out: { x: number; y: number; z: number } = { x: 0, y: 1, z: 0 }) {
    const e = this.cell;
    const hl = this.heightAt(x - e, z);
    const hr = this.heightAt(x + e, z);
    const hd = this.heightAt(x, z - e);
    const hu = this.heightAt(x, z + e);
    let nx = hl - hr;
    let ny = 2 * e;
    let nz = hd - hu;
    const l = Math.hypot(nx, ny, nz);
    nx /= l;
    ny /= l;
    nz /= l;
    out.x = nx;
    out.y = ny;
    out.z = nz;
    return out;
  }

  /** 坡度：0 = 水平，1 = 垂直。 */
  slopeAt(x: number, z: number): number {
    return 1 - this.normalAt(x, z).y;
  }

  /** 圆形范围内的最高地形（用于航线净空）。 */
  maxInRadius(x: number, z: number, r: number, samples = 12): number {
    let m = this.heightAt(x, z);
    for (let ring = 1; ring <= 2; ring++) {
      const rr = (r * ring) / 2;
      for (let i = 0; i < samples; i++) {
        const a = (i / samples) * Math.PI * 2;
        const h = this.heightAt(x + Math.cos(a) * rr, z + Math.sin(a) * rr);
        if (h > m) m = h;
      }
    }
    return m;
  }

  /** 线段上的最高地形（含两侧余量）。 */
  maxAlongSegment(ax: number, az: number, bx: number, bz: number, lateral: number, step = 8): number {
    const len = Math.hypot(bx - ax, bz - az);
    const n = Math.max(1, Math.ceil(len / step));
    let m = -Infinity;
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      const x = ax + (bx - ax) * t;
      const z = az + (bz - az) * t;
      const h = lateral > 0 ? this.maxInRadius(x, z, lateral, 8) : this.heightAt(x, z);
      if (h > m) m = h;
    }
    return m;
  }

  inside(x: number, z: number, margin = 0): boolean {
    return Math.abs(x) <= this.half - margin && Math.abs(z) <= this.half - margin;
  }

  /** 转换为 Rapier heightfield 需要的列优先矩阵（行 = z，列 = x）。 */
  toRapierHeights(): Float32Array {
    const r = this.res;
    const out = new Float32Array(r * r);
    // 行列互换：一小块一小块地搬，一千多万格的大图才不会一直在缓存外面跳
    const B = 64;
    for (let z0 = 0; z0 < r; z0 += B) {
      const z1 = Math.min(z0 + B, r);
      for (let x0 = 0; x0 < r; x0 += B) {
        const x1 = Math.min(x0 + B, r);
        for (let iz = z0; iz < z1; iz++) {
          for (let ix = x0; ix < x1; ix++) out[iz + ix * r] = this.data[iz * r + ix];
        }
      }
    }
    return out;
  }
}

/** 加密折线：Catmull-Rom 插值，间距约 step 米。 */
export function densifyPath(points: Vec2[], step = 6, closed = false): Vec2[] {
  if (points.length < 2) return points.slice();
  const pts = closed ? [...points, points[0]] : points;
  const out: Vec2[] = [];
  const get = (i: number): Vec2 => {
    if (closed) return pts[(i + pts.length - 1) % (pts.length - 1)];
    return pts[clamp(i, 0, pts.length - 1)];
  };
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = get(i - 1);
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = get(i + 2);
    const segLen = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
    const n = Math.max(1, Math.ceil(segLen / step));
    for (let k = 0; k < n; k++) {
      const t = k / n;
      const t2 = t * t;
      const t3 = t2 * t;
      const x =
        0.5 *
        (2 * p1[0] + (-p0[0] + p2[0]) * t + (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * t2 + (-p0[0] + 3 * p1[0] - 3 * p2[0] + p3[0]) * t3);
      const z =
        0.5 *
        (2 * p1[1] + (-p0[1] + p2[1]) * t + (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * t2 + (-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * t3);
      out.push([x, z]);
    }
  }
  out.push(pts[pts.length - 1]);
  return out;
}

export function pathLength(path: Vec2[]): number {
  let l = 0;
  for (let i = 1; i < path.length; i++) l += Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]);
  return l;
}

/** 折线上的点：按弧长 s 取位置和切线方向。 */
export function pointOnPath(path: Vec2[], s: number): { p: Vec2; dir: Vec2 } {
  let acc = 0;
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1];
    const b = path[i];
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (acc + l >= s || i === path.length - 1) {
      const t = l > 0 ? clamp((s - acc) / l, 0, 1) : 0;
      return { p: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], dir: l > 0 ? [(b[0] - a[0]) / l, (b[1] - a[1]) / l] : [1, 0] };
    }
    acc += l;
  }
  return { p: path[path.length - 1], dir: [1, 0] };
}

export interface SplineField {
  dist: Float32Array;
  s: Float32Array;
  length: number;
}

/**
 * 地形构建器：各地图用它组合基础噪声、河道/峡谷/峡湾雕刻、平台压平等操作。
 * 同时维护一张地表材质掩码（R 湿地/沙滩、G 道路/裸土、B 植被抑制、A 积雪/冰）。
 */
/** 平台的边不是圆规画的：绕一圈半径慢慢变（0..1）。cx、cz 让每个平台的形状不一样 */
export function rimWobble(cx: number, cz: number, angle: number): number {
  const p = cx * 0.013 + cz * 0.029;
  return 0.5 + 0.25 * Math.sin(2 * angle + p) + 0.15 * Math.sin(3 * angle + p * 1.7 + 1.3) + 0.1 * Math.sin(5 * angle - p * 2.3);
}

export class HeightBuilder {
  /** flatten 的平台边缘最多往外长多少（相对半径）。山上的平台才要：圆规画的边在岩壁上一眼就看得出来 */
  rimWobble = 0;
  readonly size: number;
  readonly res: number;
  readonly cell: number;
  readonly half: number;
  readonly data: Float32Array;
  readonly surface: Uint8Array;

  /** data、surface：接着用已经算好的高度和地表掩码（后台线程算好传回来的，见 world/worldgen.ts） */
  constructor(size: number, res: number, data?: Float32Array, surface?: Uint8Array | false) {
    this.size = size;
    this.res = res;
    this.cell = size / (res - 1);
    this.half = size / 2;
    if (data && data.length !== res * res) throw new Error('高度数据的大小不对');
    if (surface && surface.length !== res * res * 4) throw new Error('地表掩码的大小不对');
    this.data = data ?? new Float32Array(res * res);
    // Aerial terrain with surveyed vegetation uses its own low-resolution material
    // mask. Do not allocate or paint a procedural RGBA layer nobody reads.
    this.surface = surface === false ? new Uint8Array(0) : surface ?? new Uint8Array(res * res * 4);
  }

  x(ix: number): number {
    return -this.half + ix * this.cell;
  }
  z(iz: number): number {
    return -this.half + iz * this.cell;
  }

  fill(fn: (x: number, z: number) => number): this {
    const r = this.res;
    for (let iz = 0; iz < r; iz++) {
      const z = this.z(iz);
      for (let ix = 0; ix < r; ix++) this.data[iz * r + ix] = fn(this.x(ix), z);
    }
    return this;
  }

  map(fn: (h: number, x: number, z: number, i: number) => number): this {
    const r = this.res;
    for (let iz = 0; iz < r; iz++) {
      const z = this.z(iz);
      for (let ix = 0; ix < r; ix++) {
        const i = iz * r + ix;
        this.data[i] = fn(this.data[i], this.x(ix), z, i);
      }
    }
    return this;
  }

  get(x: number, z: number): number {
    const ix = clamp(Math.round((x + this.half) / this.cell), 0, this.res - 1);
    const iz = clamp(Math.round((z + this.half) / this.cell), 0, this.res - 1);
    return this.data[iz * this.res + ix];
  }

  /** 折线距离场：maxDist 之外为 Infinity。s 为最近点的弧长。 */
  splineField(points: Vec2[], maxDist: number, densify = true): SplineField {
    const path = densify ? densifyPath(points, 6) : points;
    const r = this.res;
    const dist = new Float32Array(r * r).fill(Infinity);
    const sArr = new Float32Array(r * r);
    const n = path.length - 1;
    const ax = new Float64Array(n);
    const az = new Float64Array(n);
    const ex = new Float64Array(n);
    const ez = new Float64Array(n);
    const l2 = new Float64Array(n);
    const len = new Float64Array(n);
    const start = new Float64Array(n);
    let acc = 0;
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (let k = 0; k < n; k++) {
      const a = path[k];
      const b = path[k + 1];
      ax[k] = a[0];
      az[k] = a[1];
      ex[k] = b[0] - a[0];
      ez[k] = b[1] - a[1];
      l2[k] = ex[k] * ex[k] + ez[k] * ez[k];
      len[k] = Math.hypot(ex[k], ez[k]);
      start[k] = acc;
      acc += len[k];
      minX = Math.min(minX, a[0], b[0]);
      maxX = Math.max(maxX, a[0], b[0]);
      minZ = Math.min(minZ, a[1], b[1]);
      maxZ = Math.max(maxZ, a[1], b[1]);
    }
    // 线段 16 根一组，每组一个外接圆：离圆比当前最近距离还远的组整组跳过。结果和逐段比较完全一样，快几十倍
    const G = 16;
    const groups = Math.ceil(n / G);
    const gx = new Float64Array(groups);
    const gz = new Float64Array(groups);
    const gr = new Float64Array(groups);
    for (let g = 0; g < groups; g++) {
      const k0 = g * G;
      const k1 = Math.min(n, k0 + G);
      let sx = 0;
      let sz = 0;
      for (let k = k0; k < k1; k++) {
        sx += ax[k] + ex[k] / 2;
        sz += az[k] + ez[k] / 2;
      }
      sx /= k1 - k0;
      sz /= k1 - k0;
      let rad = 0;
      for (let k = k0; k < k1; k++) rad = Math.max(rad, Math.hypot(ax[k] - sx, az[k] - sz), Math.hypot(ax[k] + ex[k] - sx, az[k] + ez[k] - sz));
      gx[g] = sx;
      gz[g] = sz;
      gr[g] = rad + 1e-6;
    }
    const ix0 = clamp(Math.floor((minX - maxDist + this.half) / this.cell), 0, r - 1);
    const ix1 = clamp(Math.ceil((maxX + maxDist + this.half) / this.cell), 0, r - 1);
    const iz0 = clamp(Math.floor((minZ - maxDist + this.half) / this.cell), 0, r - 1);
    const iz1 = clamp(Math.ceil((maxZ + maxDist + this.half) / this.cell), 0, r - 1);
    for (let iz = iz0; iz <= iz1; iz++) {
      const z = this.z(iz);
      for (let ix = ix0; ix <= ix1; ix++) {
        const x = this.x(ix);
        let best = Infinity;
        let bestS = 0;
        for (let g = 0; g < groups; g++) {
          const dx = x - gx[g];
          const dz = z - gz[g];
          const lb = Math.sqrt(dx * dx + dz * dz) - gr[g];
          if (lb > maxDist || lb > best) continue;
          const k1 = Math.min(n, (g + 1) * G);
          for (let k = g * G; k < k1; k++) {
            const px = x - ax[k];
            const pz = z - az[k];
            let t = l2[k] > 0 ? (px * ex[k] + pz * ez[k]) / l2[k] : 0;
            t = t < 0 ? 0 : t > 1 ? 1 : t;
            const cx = ax[k] + ex[k] * t - x;
            const cz = az[k] + ez[k] * t - z;
            const d = Math.sqrt(cx * cx + cz * cz);
            if (d < best && d <= maxDist) {
              best = Math.fround(d); // 和存进 Float32Array 再比较的结果一致
              bestS = start[k] + t * len[k];
            }
          }
        }
        if (best !== Infinity) {
          const i = iz * r + ix;
          dist[i] = best;
          sArr[i] = bestS;
        }
      }
    }
    return { dist, s: sArr, length: acc };
  }

  /** 沿折线应用剖面函数（河道、峡谷、峡湾、山谷、山脊）。 */
  applySpline(points: Vec2[], maxDist: number, fn: (h: number, d: number, s: number, x: number, z: number, len: number) => number): SplineField {
    const f = this.splineField(points, maxDist);
    const r = this.res;
    for (let iz = 0; iz < r; iz++) {
      const z = this.z(iz);
      for (let ix = 0; ix < r; ix++) {
        const i = iz * r + ix;
        const d = f.dist[i];
        if (d === Infinity) continue;
        this.data[i] = fn(this.data[i], d, f.s[i], this.x(ix), z, f.length);
      }
    }
    return f;
  }

  /** 把圆形区域压平到指定高度（停机坪、营地）。blend 为过渡带宽度。 */
  flatten(cx: number, cz: number, radius: number, height: number, blend = 20, mode: 'set' | 'min' | 'max' = 'set'): this {
    const r = this.res;
    const wob = this.rimWobble;
    // （只往外长：里面放东西的地方还是平的）
    const R = radius * (1 + wob) + blend;
    const ix0 = clamp(Math.floor((cx - R + this.half) / this.cell), 0, r - 1);
    const ix1 = clamp(Math.ceil((cx + R + this.half) / this.cell), 0, r - 1);
    const iz0 = clamp(Math.floor((cz - R + this.half) / this.cell), 0, r - 1);
    const iz1 = clamp(Math.ceil((cz + R + this.half) / this.cell), 0, r - 1);
    for (let iz = iz0; iz <= iz1; iz++) {
      for (let ix = ix0; ix <= ix1; ix++) {
        const dx = this.x(ix) - cx;
        const dz = this.z(iz) - cz;
        const d = Math.hypot(dx, dz);
        if (d > R) continue;
        const rim = wob > 0 ? radius * (1 + wob * rimWobble(cx, cz, Math.atan2(dz, dx))) : radius;
        const w = 1 - smoothstep(rim, rim + blend, d);
        const i = iz * r + ix;
        const cur = this.data[i];
        let target = height;
        if (mode === 'min') target = Math.min(cur, height);
        if (mode === 'max') target = Math.max(cur, height);
        this.data[i] = cur + (target - cur) * w;
      }
    }
    return this;
  }

  /** 矩形压平（港口、跑道）。rot 为绕 Y 轴旋转（弧度）。 */
  flattenRect(cx: number, cz: number, hw: number, hd: number, rot: number, height: number, blend = 15, mode: 'set' | 'min' | 'max' = 'set'): this {
    const r = this.res;
    const R = Math.hypot(hw, hd) + blend;
    const c = Math.cos(rot);
    const s = Math.sin(rot);
    const ix0 = clamp(Math.floor((cx - R + this.half) / this.cell), 0, r - 1);
    const ix1 = clamp(Math.ceil((cx + R + this.half) / this.cell), 0, r - 1);
    const iz0 = clamp(Math.floor((cz - R + this.half) / this.cell), 0, r - 1);
    const iz1 = clamp(Math.ceil((cz + R + this.half) / this.cell), 0, r - 1);
    for (let iz = iz0; iz <= iz1; iz++) {
      for (let ix = ix0; ix <= ix1; ix++) {
        const dx = this.x(ix) - cx;
        const dz = this.z(iz) - cz;
        const lx = Math.abs(dx * c - dz * s);
        const lz = Math.abs(dx * s + dz * c);
        const ox = Math.max(0, lx - hw);
        const oz = Math.max(0, lz - hd);
        const d = Math.hypot(ox, oz);
        if (d > blend) continue;
        const w = 1 - smoothstep(0, blend, d);
        const i = iz * r + ix;
        const cur = this.data[i];
        let target = height;
        if (mode === 'min') target = Math.min(cur, height);
        if (mode === 'max') target = Math.max(cur, height);
        this.data[i] = cur + (target - cur) * w;
      }
    }
    return this;
  }

  /** 盒式模糊平滑；mask 返回 0..1 的平滑强度。 */
  smooth(passes = 1, mask?: (x: number, z: number) => number): this {
    const r = this.res;
    const tmp = new Float32Array(r * r);
    for (let p = 0; p < passes; p++) {
      for (let iz = 0; iz < r; iz++) {
        for (let ix = 0; ix < r; ix++) {
          let sum = 0;
          let n = 0;
          for (let dz = -1; dz <= 1; dz++) {
            const zz = iz + dz;
            if (zz < 0 || zz >= r) continue;
            for (let dx = -1; dx <= 1; dx++) {
              const xx = ix + dx;
              if (xx < 0 || xx >= r) continue;
              sum += this.data[zz * r + xx];
              n++;
            }
          }
          const i = iz * r + ix;
          const avg = sum / n;
          const w = mask ? mask(this.x(ix), this.z(iz)) : 1;
          tmp[i] = this.data[i] + (avg - this.data[i]) * w;
        }
      }
      this.data.set(tmp);
    }
    return this;
  }

  /** 写地表掩码通道（取最大值），fn 返回 0..1。 */
  paint(channel: 0 | 1 | 2 | 3, fn: (x: number, z: number, h: number) => number): this {
    if (!this.surface.length) return this;
    const r = this.res;
    for (let iz = 0; iz < r; iz++) {
      const z = this.z(iz);
      for (let ix = 0; ix < r; ix++) {
        const i = iz * r + ix;
        const v = fn(this.x(ix), z, this.data[i]);
        if (v <= 0) continue;
        const k = i * 4 + channel;
        const val = Math.round(clamp(v, 0, 1) * 255);
        if (val > this.surface[k]) this.surface[k] = val;
      }
    }
    return this;
  }

  /** 沿折线绘制地表掩码（道路、河岸）。 */
  paintPath(channel: 0 | 1 | 2 | 3, points: Vec2[], width: number, feather: number, strength = 1): this {
    if (!this.surface.length) return this;
    // 只在路径的外接范围内算（村子里的小路有几百条，不能每条都扫一遍整张地图）
    const path = densifyPath(points, 6);
    const r = this.res;
    const R = width + feather;
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const [x, z] of path) {
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minZ = Math.min(minZ, z);
      maxZ = Math.max(maxZ, z);
    }
    const ix0 = clamp(Math.floor((minX - R + this.half) / this.cell), 0, r - 1);
    const ix1 = clamp(Math.ceil((maxX + R + this.half) / this.cell), 0, r - 1);
    const iz0 = clamp(Math.floor((minZ - R + this.half) / this.cell), 0, r - 1);
    const iz1 = clamp(Math.ceil((maxZ + R + this.half) / this.cell), 0, r - 1);
    const w = ix1 - ix0 + 1;
    const dist = new Float32Array(w * (iz1 - iz0 + 1)).fill(Infinity);
    for (let k = 1; k < path.length; k++) {
      const a = path[k - 1];
      const b = path[k];
      const jx0 = clamp(Math.floor((Math.min(a[0], b[0]) - R + this.half) / this.cell), ix0, ix1);
      const jx1 = clamp(Math.ceil((Math.max(a[0], b[0]) + R + this.half) / this.cell), ix0, ix1);
      const jz0 = clamp(Math.floor((Math.min(a[1], b[1]) - R + this.half) / this.cell), iz0, iz1);
      const jz1 = clamp(Math.ceil((Math.max(a[1], b[1]) + R + this.half) / this.cell), iz0, iz1);
      const ex = b[0] - a[0];
      const ez = b[1] - a[1];
      const l2 = ex * ex + ez * ez;
      for (let iz = jz0; iz <= jz1; iz++) {
        const z = this.z(iz);
        for (let ix = jx0; ix <= jx1; ix++) {
          const x = this.x(ix);
          let t = l2 > 0 ? ((x - a[0]) * ex + (z - a[1]) * ez) / l2 : 0;
          t = t < 0 ? 0 : t > 1 ? 1 : t;
          const cx = a[0] + ex * t - x;
          const cz = a[1] + ez * t - z;
          const d = Math.sqrt(cx * cx + cz * cz);
          const i = (iz - iz0) * w + ix - ix0;
          if (d < dist[i] && d <= R) dist[i] = d;
        }
      }
    }
    for (let iz = iz0; iz <= iz1; iz++) {
      for (let ix = ix0; ix <= ix1; ix++) {
        const d = dist[(iz - iz0) * w + ix - ix0];
        if (d === Infinity) continue;
        const v = (1 - smoothstep(width, width + feather, d)) * strength;
        const k = (iz * r + ix) * 4 + channel;
        const val = Math.round(clamp(v, 0, 1) * 255);
        if (val > this.surface[k]) this.surface[k] = val;
      }
    }
    return this;
  }

  paintCircle(channel: 0 | 1 | 2 | 3, cx: number, cz: number, radius: number, feather: number, strength = 1): this {
    if (!this.surface.length) return this;
    const r = this.res;
    const R = radius + feather;
    const ix0 = clamp(Math.floor((cx - R + this.half) / this.cell), 0, r - 1);
    const ix1 = clamp(Math.ceil((cx + R + this.half) / this.cell), 0, r - 1);
    const iz0 = clamp(Math.floor((cz - R + this.half) / this.cell), 0, r - 1);
    const iz1 = clamp(Math.ceil((cz + R + this.half) / this.cell), 0, r - 1);
    for (let iz = iz0; iz <= iz1; iz++) {
      const z = this.z(iz);
      for (let ix = ix0; ix <= ix1; ix++) {
        const v = (1 - smoothstep(radius, R, Math.hypot(this.x(ix) - cx, z - cz))) * strength;
        if (v <= 0) continue;
        const k = (iz * r + ix) * 4 + channel;
        const val = Math.round(clamp(v, 0, 1) * 255);
        if (val > this.surface[k]) this.surface[k] = val;
      }
    }
    return this;
  }

  /** 旋转矩形（田地、院子）：中心 (cx, cz)、朝向 rot（与道具的 rotY 相同）、半宽 hw / 半深 hd；只遍历外接范围。 */
  paintRect(channel: 0 | 1 | 2 | 3, cx: number, cz: number, rot: number, hw: number, hd: number, feather: number, strength = 1): this {
    if (!this.surface.length) return this;
    const r = this.res;
    const ext = Math.hypot(hw, hd) + feather;
    const i0 = Math.max(0, Math.floor(((cx - ext + this.size / 2) / this.size) * (r - 1)));
    const i1 = Math.min(r - 1, Math.ceil(((cx + ext + this.size / 2) / this.size) * (r - 1)));
    const j0 = Math.max(0, Math.floor(((cz - ext + this.size / 2) / this.size) * (r - 1)));
    const j1 = Math.min(r - 1, Math.ceil(((cz + ext + this.size / 2) / this.size) * (r - 1)));
    const c = Math.cos(rot);
    const s = Math.sin(rot);
    for (let iz = j0; iz <= j1; iz++) {
      const dz = this.z(iz) - cz;
      for (let ix = i0; ix <= i1; ix++) {
        const dx = this.x(ix) - cx;
        // 世界 → 局部（与 PropBuilder 的旋转约定一致：局部 x 轴 = (cos, -sin)）
        const lx = dx * c - dz * s;
        const lz = dx * s + dz * c;
        const d = Math.max(Math.abs(lx) - hw, Math.abs(lz) - hd);
        const v = (1 - smoothstep(0, feather, d)) * strength;
        if (v <= 0) continue;
        const k = (iz * r + ix) * 4 + channel;
        const val = Math.round(clamp(v, 0, 1) * 255);
        if (val > this.surface[k]) this.surface[k] = val;
      }
    }
    return this;
  }

  build(): Heightfield {
    return new Heightfield(this.size, this.res, this.data);
  }
}
