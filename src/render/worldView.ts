// 渲染总控：three.js WebGPU 渲染器（不支持 WebGPU 的浏览器自动退回 WebGL2 后端）、场景、光照、分层阴影、
// 天空/环境贴图、地形、水、道具、植被、导航标记、天气特效、直升机与座舱，以及按画质分档的后期管线（post.ts，
// 含“光线追踪”开关）。每次只加载一张地图的资源，切换地图时完整释放（避免内存泄漏）。

import * as THREE from 'three/webgpu';
import { STEP, type GameSession } from '../sim/session';
import type { WorldData } from '../world/worldgen';
import type { WeatherParams } from '../sim/weather';
import { QUALITY, type Settings } from '../game/settings';
import { damp } from '../core/math';
import { CameraRig } from './cameraRig';
import { CABIN_FILL, CABIN_NIGHT, Cockpit, EYE } from './cockpit';
import type { Spot } from './cockpitControls';
import { PilotBody } from './pilot';
import { HeliModel } from './heliModel';
import { loadModelLib, modelFileFor, type ModelLib } from './modelLib';
import { loadDetailTextures } from './detailTextures';
import { NavView } from './navView';
import { WreckFx } from './wreckFx';
import { PropsView } from './propsView';
import { CLOUD, SkyDome } from './sky';
import { FOG, sceneFog, WIND } from './atmosphere';
import { DOF, DOF_EYE, buildPost, disposeSharedPass, protectTransparent, CONTACT, SCOTOPIC, type Post } from './post';
import { markNearShadow, SunShadows } from './sunShadows';
import type { MapDef, RealTerrainDef } from '../maps/types';
import { loadTerrainLayers, type TerrainLayers } from './terrainLayers';
import { makeTerrainUniforms, TerrainView, type TerrainUniforms } from './terrainView';
import { RealBuildings } from './realBuildings';
import { RealScatter, scatterModels } from './realScatter';
import { HiRing } from './hiRing';
import { RealTerrain } from './realTerrain';
import { abortable, assertLive } from '../core/abortable';
import { RealAssetLoad } from '../world/realAssets';
import { selectRealVisuals } from '../maps/realVisuals';
import { loadAux, loadRealImages, loadStrata, realFarGrid } from './realImages';
import { makeForestTexture, makeGroundHeightTexture, makeMinimapCanvas, makeMinimapOuter, makeSurfaceTexture, makeWaterDepthTexture } from './textures';
import { fogMaps, VFOG } from './volumetricFog';
import { addWashWind, DownwashView } from './downwash';
import { NightLights } from './nightLights';
import { PadDetails } from './padDetails';
import { PadLife } from './padLife';
import { makeReflectField } from './reflectMap';
import { GRASS_MID, GroundCover } from './groundCover';
import { RiverView } from './riverView';
import { EYE_DEFAULT, EyeAdapt } from './eyeAdapt';
import { earlyGlReadback } from './glReadback';

/** WebGL2 分批编译：每帧最多新编这么久（毫秒），超出的下一帧再编 */
const COMPILE_BUDGET_MS = 250;
/** 预热时每帧最多花这么久（毫秒）新建材质（节点图 → 着色器代码，three.js 在主线程上同步做），超出的下一帧再建 */
const BUILD_BUDGET_MS = 90;

/**
 * 预热时一帧一帧地看“这一帧有没有推迟的东西”：一帧下来一个都没推迟，就是全做完了（下一帧开头报告）。
 * 新建材质和 WebGL2 编译着色器两层预算共用一个，任何一层推迟了都不算完。
 */
export class FrameGate {
  private frame = -1;
  /** 这一帧推迟了几个 */
  deferred = 0;
  /** 这一帧新建了几个材质 */
  built = 0;
  /** 这一帧新建材质一共花了多久（毫秒）：只算新建的那些，照常画的不算 */
  spent = 0;
  private finish!: () => void;
  readonly done = new Promise<void>((resolve) => (this.finish = resolve));

  tick(frame: number): void {
    if (frame === this.frame) return;
    if (this.frame >= 0 && this.deferred === 0) this.finish();
    this.frame = frame;
    this.deferred = 0;
    this.built = 0;
    this.spent = 0;
  }

  /** 停止预热（取消、超时）：等着的人不再等 */
  end(): void {
    this.finish();
  }
}
import { clearSunMap, setSunMap, type FarGrid } from './sunMap';
import { bakeGi, clearGiMap, disposeGi, GI, giGroundLight, setGiMap } from './giField';
import { sunFor, type TimeOfDay } from './timeOfDay';
import { COVER, WET, WINDOW_LIGHT } from './wetness';
import { updateCloudShadowMap } from './cloudShadowMap';
import { loadBlockRelief, loadRockRelief, makeTerrainMacroTexture } from './terrainMacro';
import { TREE_RANGE } from './terrainShader';
import { TreeView, loadTreeLib } from './treeView';
import { Birds } from './birds';
import { Vessels } from './vessels';
import { RoadCars } from './roadCars';
import { Traffic } from './traffic';
import { PlaneMover, type CarMover, type VesselMover } from '../sim/movers';
import { vistasOf } from '../sim/cruise';
import { WaterView } from './water';
import { CloudLayer, Lightning, LightningBolt, RainFx, SNOW } from './weatherFx';
import type { InstrumentData } from './instruments';
import { updateScreenScale } from './screenSize';
import { drawingRatio } from './renderBudget';
import { stableUniformOrder } from './stableShaders';
import { releaseOnlyInitializedBindings } from './bindingRelease';
import { clearPipelineErrors, installGpuErrorLog, shaderCompileError } from './gpuErrors';
import { tr } from '../i18n';

export interface FrameInfo {
  dt: number;
  t: number;
  alpha: number;
  /** 正在放回放：摔过的飞机在回放里旋翼还转着 */
  replay?: boolean;
}

const _cabinGlow = new THREE.Color(0.018, 0.0132, 0.0102);
const _white = new THREE.Color(1, 1, 1);
const _cabinLamp = new THREE.Color();
const _eye = new THREE.Vector3();
/** 仪表板平面（座舱坐标），见 tools/blender/cockpit_layout.py：顶边中点、法线朝向驾驶员 */
const PANEL_POINT = new THREE.Vector3(0, 0.1, -1.7);
const PANEL_NORMAL = new THREE.Vector3(0, 0.2419, 0.9703);
const _ndc = new THREE.Vector3();
const _rayO = new THREE.Vector3();
const _rayD = new THREE.Vector3();
const _rootInv = new THREE.Matrix4();
const _wd = new THREE.Vector2();
const _cloudGrey = new THREE.Color(0.86, 0.88, 0.9);
const _ground = new THREE.Color();
const _groundLit = new THREE.Color();
const _cabinBounce = new THREE.Color();
const _cabinWarm = new THREE.Color(1.0, 0.9, 0.76);
const _pos = new THREE.Vector3();
const _fx = new THREE.Vector3();
const _boltFwd = new THREE.Vector3();
const _quat = new THREE.Quaternion();
const _vel = new THREE.Vector3();
const _hiFwd = new THREE.Vector3();
const _w = new THREE.Vector3();
const _zero = new THREE.Vector3();
const _project = new THREE.Vector3();

/** 眼睛最多补多少。太阳低的时候山谷都在影子里，上限低了一片昏暗：清晨黄昏要放开（山尖的太阳还在，不会补过头） */
function eyeMax(tod: TimeOfDay): number {
  return tod === 'night' ? 3.6 : tod === 'day' ? EYE_DEFAULT.max : 3.4;
}

export class WorldView {
  readonly renderer: THREE.WebGPURenderer;
  readonly scene = new THREE.Scene();
  readonly rig: CameraRig;
  /** 太阳光（分层阴影） */
  readonly sun: SunShadows;
  readonly hemi: THREE.HemisphereLight;
  private csmFov = 0;
  private csmAspect = 0;
  private pmrem: THREE.PMREMGenerator | null = null;
  private envRT: THREE.CubeRenderTarget | null = null;
  private envKey = '';
  private envT = -10;
  private post: Post | null = null;
  /** 当前后期管线的配置（变化时重建） */
  private postKey = '';
  private warm = false;
  private envSize = 0;
  /** 已经画了多少帧 */
  frames = 0;
  /** renderer.init() 完成后才能渲染 */
  private ready = false;
  /** WebGL2 分批编译（budgetCompile）到现在编了几条渲染管线：加载界面显示进度 */
  compiledPrograms = 0;
  /** WebGL2：帧开头交出读回结果（见 glReadback.ts）；WebGPU 是 null */
  private glReadback: (() => void) | null = null;
  private gbT = -10;
  private trackGpu = false;
  private gpuBusy = false;
  /** GPU 每帧耗时的滑动平均（毫秒），只在 ?gputime=1 时有值 */
  gpuMs = 0;
  /** 上一帧的绘制次数与三角形数（含阴影与后期） */
  readonly frameStats = { calls: 0, tris: 0 };
  private settings: Settings;
  /** Snapshot values, since the caller may mutate its Settings object in place. */
  /** 地图外面地形的粗网格（换时段重算山影时要用） */
  private farGrid: FarGrid | null = null;
  private appliedSettings: Pick<Settings, 'quality' | 'renderScale' | 'rayTracing' | 'motionBlur' | 'volumetric' | 'navGuides' | 'lightning'> | null = null;
  private renderWidth = 0;
  private renderHeight = 0;
  private pixelRatio = 0;
  private maxRenderDimension = 8192;
  private maxTextureDimension = 8192;
  // 地图相关
  world: WorldData | null = null;
  sky: SkyDome | null = null;
  terrain: TerrainView | RealTerrain | null = null;
  /** 真实地形的 30 厘米影像 */
  hiRing: HiRing | null = null;
  private wreckFx: WreckFx | null = null;

  /** 撞了一下：strength 0..1 */
  impactFx(s: GameSession, strength: number): void {
    const p = s.body.pos;
    const wl = s.world.map.waterLevel ?? -1e9;
    const hex = s.world.map.biome.dirt;
    const dust: [number, number, number] = [((hex >> 16) & 255) / 255, ((hex >> 8) & 255) / 255, (hex & 255) / 255];
    const ground = s.world.ctx.ground(p.x, p.z);
    this.wreckFx?.burst(p, s.body.vel, strength, p.y < wl + 3 && wl > ground ? 'water' : p.y < ground + 7 ? 'ground' : 'air', dust);
  }
  terrainUniforms: TerrainUniforms | null = null;
  private terrainTexSize = 0;
  private terrainRequestedSize: number | null = null;
  private terrainVersion = 0;
  private terrainRefresh: Promise<void> | null = null;
  water: WaterView | null = null;
  props: PropsView | null = null;
  private modelLib: ModelLib | null = null;
  /** 生成世界期间就开始下载的地图资源（见 prefetch） */
  private early: { id: string; texSize: number; layers: Promise<TerrainLayers | null>; lib: Promise<ModelLib | null> } | null = null;
  trees: TreeView | null = null;
  nav: NavView | null = null;
  rain: RainFx;
  clouds: CloudLayer | null = null;
  readonly lightning = new Lightning();
  private readonly bolt = new LightningBolt();
  readonly heli: HeliModel;
  readonly cockpit: Cockpit;
  minimap: HTMLCanvasElement | null = null;
  private mapTextures: THREE.Texture[] = [];
  /** 雾最浓的基准高度（地图最低处） */
  private fogBaseY = 0;
  /** 时段（白天 / 清晨 / 黄昏），只影响画面 */
  private tod: TimeOfDay = 'day';
  /** 人眼适应（自动曝光） */
  readonly eye = new EyeAdapt();
  private wash: DownwashView | null = null;
  private lamps: NightLights | null = null;
  private padDetails: PadDetails | null = null;
  private padLife: PadLife | null = null;
  /** 着陆灯（夜晚才放进场景：多一盏灯所有材质都要重新编译） */
  private landing: THREE.SpotLight | null = null;
  /** 超仿真里自己的身体 */
  pilot: PilotBody | null = null;
  private dofOn = false;
  private dofTaps = 22;
  private rivers: RiverView | null = null;
  private grass: GroundCover | null = null;
  private birds: Birds | null = null;
  private readonly snow: RainFx;
  private vessels: Vessels | null = null;
  /** 这一局的积雪已经起了头 */
  private coverSet = false;
  /** 绕场飞的飞机（声音要读它的距离） */
  traffic: Traffic | null = null;
  roadCars: RoadCars | null = null;
  private scatter: RealScatter | null = null;
  private buildings: RealBuildings | null = null;
  /** 光线追踪的全局光照：探针图要不要重算；算的时候太阳多亮（天气变了按比例调）；正在并行编译（那时什么都画不出来） */
  private giDirty = true;
  private giSun = 1;
  private compiling_ = false;
  /** 正在预热编译（parallelCompile 装着钩子）：这时不能再开一轮 */
  get compiling(): boolean {
    return this.compiling_;
  }
  private set compiling(on: boolean) {
    this.compiling_ = on;
  }
  /** 正在进行的那一轮预热编译：同一时间只能有一轮（渲染器上的钩子不能套两层） */
  private activeCompile: { cancel(): void } | null = null;
  flash = 0;
  /** 拍照模式：曝光补偿（档）、把直升机藏起来、背景虚化（0..1） */
  exposureBias = 0;
  /** 座舱屏幕夜里调暗用的总曝光（上一帧的） */
  private glassExposure = 1;
  hideHeli = false;
  photoBlur = 0;
  /** 雷声回调（音频层） */
  onThunder: ((delay: number, strength: number) => void) | null = null;
  /** 显卡驱动重置了：画面没了，只能重新加载 */
  onGpuLost: (() => void) | null = null;
  inCloud = 0;

  constructor(canvas: HTMLCanvasElement, settings: Settings) {
    this.settings = settings;
    // 反向深度缓冲：近裁剪面几厘米（座舱）到远处几千米都有足够的深度精度
    // ?backend=webgl：强制使用 WebGL2 后端（测试不支持 WebGPU 的浏览器时的表现）
    const params = new URLSearchParams(location.search);
    const forceWebGL = params.get('backend') === 'webgl';
    // ?gputime=1：用 GPU 时间戳测每帧渲染耗时（window.__gpuMs，毫秒；调画质档位用）
    this.trackGpu = params.get('gputime') === '1';
    // 管线编不好时 three.js 只在控制台写原因：记下来，加载失败时写进加载诊断（见 gpuErrors.ts）
    installGpuErrorLog();
    this.renderer = new THREE.WebGPURenderer({ canvas, antialias: false, powerPreference: 'high-performance', reversedDepthBuffer: true, forceWebGL, trackTimestamp: this.trackGpu });
    const r = this.renderer;
    r.onDeviceLost = (info: { message?: string }) => {
      console.error('显卡设备丢失：', info.message);
      this.onGpuLost?.();
    };
    r.outputColorSpace = THREE.SRGBColorSpace;
    // Khronos PBR Neutral：高光柔和滚降，中间调颜色基本不偏（天空、海水、植被都接近照片），对比度和饱和度在 post.ts 的调色里补
    r.toneMapping = THREE.NeutralToneMapping;
    r.toneMappingExposure = 1.0;
    r.shadowMap.enabled = true;
    r.shadowMap.type = THREE.PCFShadowMap;
    // 绘制统计按整帧累计（后期管线一帧里有多次 render，自动清零只会留下最后一次）
    r.info.autoReset = false;
    this.rig = new CameraRig(canvas.clientWidth / Math.max(1, canvas.clientHeight));
    this.scene.add(this.rig.camera);
    this.scene.fogNode = sceneFog();
    this.sun = new SunShadows(this.scene, this.rig.camera, QUALITY[settings.quality].shadowSize);
    this.hemi = new THREE.HemisphereLight(0xbfd4ff, 0x4a4030, 0.6);
    this.scene.add(this.hemi);
    this.rain = new RainFx(9000);
    this.scene.add(this.rain.mesh);
    this.snow = new RainFx(7000, SNOW);
    this.scene.add(this.snow.mesh);
    this.scene.add(this.bolt.mesh);
    this.heli = new HeliModel({ deferAssets: true });
    this.cockpit = new Cockpit({ deferAssets: true });
    this.heli.root.add(this.cockpit.root);
    this.scene.add(this.heli.root);
  }

  /** 初始化 GPU（WebGPU 不可用时退回 WebGL2），必须在第一次渲染前 await。 */
  async init(): Promise<void> {
    await this.renderer.init();
    // 每次生成的着色器代码一字不差，浏览器才认得出上次编好的（见 stableShaders.ts）。要在 init 之后：没有 WebGPU 时后端在 init 里换成 WebGL2
    stableUniformOrder(this.renderer);
    // 建了还没画就释放的绘制对象不再把共用参数组的引用数多减一次（否则切画质时缓冲会被提前销毁，见 bindingRelease.ts）
    releaseOnlyInitializedBindings(this.renderer);
    const backend = this.renderer.backend as unknown as { device?: { limits: { maxTextureDimension2D: number } }; gl?: WebGL2RenderingContext };
    if (backend.device) this.maxTextureDimension = this.maxRenderDimension = backend.device.limits.maxTextureDimension2D;
    else if (backend.gl) {
      const gl = backend.gl;
      const viewport = gl.getParameter(gl.MAX_VIEWPORT_DIMS) as Int32Array;
      this.maxTextureDimension = gl.getParameter(gl.MAX_TEXTURE_SIZE);
      this.maxRenderDimension = Math.min(this.maxTextureDimension, gl.getParameter(gl.MAX_RENDERBUFFER_SIZE), viewport[0], viewport[1]);
    }
    // WebGL2 上人眼适应改在显卡上算：那里读回一次要让主线程等显卡把这一帧画完（见 eyeAdapt.ts）
    this.eye.useGpu((this.renderer.backend as unknown as { isWebGLBackend?: boolean }).isWebGLBackend === true);
    this.glReadback = earlyGlReadback(this.renderer);
    this.pmrem = new THREE.PMREMGenerator(this.renderer);
    this.ready = true;
    this.applySettings(this.settings);
  }

  /** 每帧开头、画东西之前调用（App 用一个排在主循环前面的 requestAnimationFrame）：WebGL2 上在这时交出读回结果 */
  pollReadback(): void {
    this.glReadback?.();
  }

  /** 实际使用的后端与显卡名称 */
  gpuInfo(): { backend: 'WebGPU' | 'WebGL2'; name: string } {
    type AdapterInfo = { vendor?: string; architecture?: string; description?: string; device?: string };
    const b = this.renderer.backend as unknown as { isWebGPUBackend?: boolean; device?: { adapterInfo?: AdapterInfo }; gl?: WebGL2RenderingContext };
    if (b.isWebGPUBackend) {
      // three.js 不保存适配器对象；GPUDevice.adapterInfo（Chrome 128+）里有厂商与架构
      const i = b.device?.adapterInfo ?? {};
      return { backend: 'WebGPU', name: [i.vendor, i.architecture, i.description || i.device].filter(Boolean).join(' ') };
    }
    let name = '';
    try {
      const gl = b.gl!;
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      name = String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
    } catch {
      /* 拿不到显卡名：留空 */
    }
    return { backend: 'WebGL2', name };
  }

  applySettings(s: Settings, force = false): void {
    const previous = this.appliedSettings;
    const qualityChanged = force || !previous || previous.quality !== s.quality;
    this.settings = s;
    this.rig.camera.fov = s.fov;
    if (this.nav && (force || !previous || previous.navGuides !== s.navGuides)) this.nav.guides = s.navGuides;
    const q = QUALITY[s.quality];
    if (qualityChanged) {
      this.renderer.shadowMap.enabled = q.shadows;
      this.sun.setShadows(q.shadows, q.shadowSize);
      if (this.terrain) {
        this.terrain.lodScale = q.terrainLod;
        this.terrain.shadowRange = q.shadowRange;
      }
      this.hiRing?.setEnabled(q.hiRing > 0);
      if (this.trees) this.trees.quality = { near: q.treeNear, far: q.treeFar, shadows: q.shadows, aa: q.msaa > 0 };
      TREE_RANGE.value = q.treeFar;
      this.grass?.setMidRange(GRASS_MID[s.quality] ?? 0);
      this.scatter?.setQuality(s.quality);
      if (this.props) this.props.lodScale = q.terrainLod;
      // 高画质起用光线步进的体积积云（低、中用二维云层）
      this.sky?.setVolumetric(s.quality === 'ultra' ? 56 : s.quality === 'high' ? 40 : 0);
      this.envKey = '';
    }
    // Usually a no-op; also permits a failed texture request to be retried without
    // rebuilding any already-working render resources.
    this.syncTerrainQuality(q.terrainTex);
    // 水面倒影：低画质没有后期管线，省掉（开了光线追踪就有后期，倒影也要留着）
    if (qualityChanged || previous?.rayTracing !== s.rayTracing) {
      const mirror = s.quality === 'low' && !s.rayTracing ? 0 : 1;
      if (this.water) this.water.ssr.value = mirror;
      if (this.rivers) this.rivers.ssr.value = mirror;
    }
    if (force || previous?.lightning !== s.lightning) this.lightning.enabled = s.lightning;
    if (qualityChanged || previous?.rayTracing !== s.rayTracing || previous?.motionBlur !== s.motionBlur || previous?.volumetric !== s.volumetric || previous?.renderScale !== s.renderScale) this.buildPost();
    if (qualityChanged || previous?.renderScale !== s.renderScale) this.resize();
    else this.syncCameraProjection();
    this.appliedSettings = { quality: s.quality, renderScale: s.renderScale, rayTracing: s.rayTracing, motionBlur: s.motionBlur, volumetric: s.volumetric, navGuides: s.navGuides, lightning: s.lightning };
  }

  /** Change texture quality without rebuilding the map or interrupting a flight. */
  private syncTerrainQuality(size: number): void {
    const world = this.world;
    const terrain = this.terrain;
    const uniforms = this.terrainUniforms;
    if (!world || !terrain || !uniforms) return;
    if (this.terrainRefresh && this.terrainRequestedSize === size) return;
    if (size === this.terrainTexSize && !this.terrainRefresh) return;
    const version = ++this.terrainVersion;
    this.terrainRefresh = null;
    this.terrainRequestedSize = null;
    // Returning to the current material cancels a pending upgrade without
    // recreating that material. Its late result is released by the version guard.
    if (size === this.terrainTexSize) return;
    const replace = (layers: TerrainLayers | null): void => {
      const previous = uniforms.layers;
      (terrain as TerrainView).setLayers(layers);
      if (previous) {
        this.mapTextures = this.mapTextures.filter((t) => t !== previous.color && t !== previous.normal);
        previous.color.dispose();
        previous.normal.dispose();
      }
      if (layers) this.mapTextures.push(layers.color, layers.normal);
    };
    if (size === 0) {
      replace(null);
      this.terrainTexSize = 0;
      return;
    }
    this.terrainRequestedSize = size;
    this.terrainRefresh = loadTerrainLayers(world.map.id, world.map.biome, size)
      .then((layers) => {
        if (!layers) return;
        // A newer quality selection or a map unload can overtake the download.
        if (version !== this.terrainVersion || this.world !== world || this.terrain !== terrain) {
          layers.color.dispose();
          layers.normal.dispose();
          return;
        }
        try {
          replace(layers);
          this.terrainTexSize = size;
        } catch (error) {
          layers.color.dispose();
          layers.normal.dispose();
          throw error;
        }
      })
      .catch((error) => console.warn('地形材质切换失败，保留现有画面：', error))
      .finally(() => {
        if (version === this.terrainVersion) {
          this.terrainRefresh = null;
          this.terrainRequestedSize = null;
        }
      });
  }

  /** 时段：换太阳位置（地图已加载时立刻生效），环境贴图随后重新烘焙 */
  setTimeOfDay(tod: TimeOfDay): void {
    const changed = this.tod !== tod;
    this.tod = tod;
    if (this.sky && this.world) {
      const [az, el] = sunFor(this.world.map, tod);
      this.eye.snap();
      this.sky.setSun(az, el);
      this.sky.setNight(tod === 'night');
      this.eye.setMax(eyeMax(tod));
      this.updateLandingLight();
      if (changed) {
        const real = this.world.real;
        setSunMap(real?.sunInner ?? this.world.terrain, this.sky.sunDir, this.farGrid, real?.sunOuter, this.maxTextureDimension);
        this.sky.clouds.reset();
        this.giDirty = true;
      }
    }
    // 太阳很低时远处的山也会把影子投进谷里：阴影框往太阳方向多留一些距离
    this.sun.csm.lightMargin = this.sky ? 400 + 1800 * (1 - this.sky.dayK) : 400;
    this.envKey = '';
  }

  /** The same map can be restarted at a different time without reloading it. */
  private updateLandingLight(): void {
    if (this.tod === 'night' && !this.landing) {
      const light = new THREE.SpotLight(0xfff0dc, 0, 900, 0.24, 1, 1.7);
      light.castShadow = false;
      this.scene.add(light, light.target);
      this.landing = light;
    } else if (this.tod !== 'night' && this.landing) {
      this.scene.remove(this.landing, this.landing.target);
      this.landing.dispose();
      this.landing = null;
    }
  }

  /** 后期管线（见 post.ts）：画质或光线追踪开关变化时重建。 */
  private buildPost(): void {
    if (!this.ready) return;
    const s = this.settings;
    const upscale = s.quality === 'low' ? 1 : s.renderScale;
    const key = `${s.quality}_${s.rayTracing}_${s.motionBlur}_${s.volumetric}_${upscale}_${this.dofOn}_${this.dofTaps}`;
    if (key === this.postKey && this.post) return;
    const next = buildPost(this.renderer, this.scene, this.rig.camera, this.sun, { quality: s.quality, rayTracing: s.rayTracing, motionBlur: s.motionBlur, volumetric: s.volumetric, dof: this.dofOn, upscale: s.quality === 'low' ? 1 : s.renderScale, eye: this.eye.gpuNode });
    const previous = this.post;
    this.post = next;
    this.postKey = key;
    previous?.dispose();
  }

  resize(): void {
    const c = this.renderer.domElement;
    const w = Math.max(1, c.clientWidth || window.innerWidth);
    const h = Math.max(1, c.clientHeight || window.innerHeight);
    // 低画质直接缩放画布；其他档在像素预算内的输出尺寸上做时间超分（见 post.ts）。
    const dpr = drawingRatio(w, h, window.devicePixelRatio, this.settings.quality, this.settings.renderScale, this.maxRenderDimension);
    if (w !== this.renderWidth || h !== this.renderHeight || dpr !== this.pixelRatio) {
      // One resize notification, even when both viewport and display DPR change.
      this.renderer.setDrawingBufferSize(w, h, dpr);
      this.renderWidth = w;
      this.renderHeight = h;
      this.pixelRatio = dpr;
    }
    this.rig.camera.aspect = w / h;
    this.syncCameraProjection();
  }

  private syncCameraProjection(): void {
    const cam = this.rig.camera;
    if (cam.fov === this.csmFov && cam.aspect === this.csmAspect) return;
    cam.updateProjectionMatrix();
    this.sun.updateFrustums();
    this.csmFov = cam.fov;
    this.csmAspect = cam.aspect;
  }

  /** 生成世界要占主线程好几秒：这段时间网络和解码线程闲着，先把这张图要的模型和贴图下载起来。 */
  prefetch(map: MapDef): void {
    const texSize = QUALITY[this.settings.quality].terrainTex;
    if (this.early?.id === map.id && this.early.texSize === texSize) return;
    this.discardPrefetch();
    const file = modelFileFor(map.id, this.settings.quality === 'low');
    void loadRockRelief();
    if (map.rockForm?.massive) void loadBlockRelief();
    void loadDetailTextures();
    void loadTreeLib();
    this.early = { id: map.id, texSize, layers: texSize > 0 ? loadTerrainLayers(map.id, map.biome, texSize) : Promise.resolve(null), lib: file ? loadModelLib(file) : Promise.resolve(null) };
  }

  private discardPrefetch(): void {
    const early = this.early;
    this.early = null;
    if (!early) return;
    void early.layers.then((layers) => {
      layers?.color.dispose();
      layers?.normal.dispose();
    });
    void early.lib.then((lib) => lib?.dispose());
  }

  realVisuals(def: RealTerrainDef): RealTerrainDef {
    return selectRealVisuals(def, this.settings.quality === 'low' || this.maxTextureDimension < 8192);
  }

  /** 构建地图视觉资源。 */
  async load(world: WorldData, progress?: (p: number, label: string) => void, realAssets?: RealAssetLoad, signal = realAssets?.signal): Promise<void> {
    assertLive(signal);
    const texSize = QUALITY[this.settings.quality].terrainTex;
    const early = this.early?.id === world.map.id && this.early.texSize === texSize ? this.early : null;
    if (early) this.early = null;
    this.unload();
    let layersTaken = false;
    let libTaken = false;
    let scatterTex: THREE.Texture | null = null;
    let scatterAux: THREE.Texture | null = null;
    let realImages: THREE.Texture[] = [];
    try {
      this.world = world;
      const map = world.map;
      // 每一步都要占主线程几十到几百毫秒：步与步之间让出一下，加载界面才刷新得了（不然整段连成一块，页面像卡死了）
      const tick = async () => { await new Promise<void>((r) => setTimeout(r, 0)); assertLive(signal); };
      progress?.(0.82, tr('构建地形网格'));
      await tick();
      // A static menu never loads a 3D world. Start aircraft art only for the
      // first actual scene, alongside the terrain rather than after it.
      const aircraft = Promise.all([this.cockpit.startLoading(), this.heli.startLoading()]);
      // 真实地形的网格有 1600 万格：雾、倒影、光照这些低频的东西用 10 米一格的副本
      const real = world.real;
      const lowT = real ? real.low : world.terrain;
      const lowSurface = real ? real.lowSurface : world.surface;
      const surfaceTex = makeSurfaceTexture(lowSurface, lowT.res);
      const forestTex = makeForestTexture(world.trees, map.size, world.flow);
      // 体积雾：贴地薄雾按离地高度变淡、林区更浓
      const groundTex = makeGroundHeightTexture(lowT, map.waterLevel);
      this.mapTextures.push(surfaceTex, forestTex, groundTex);
      await tick();
      // 地形宏观图：程序生成的地图在后台线程里已经算好了（world.macro），真实地形当场算
      const macroTex = makeTerrainMacroTexture(lowT, real ? undefined : world.macro);
      this.mapTextures.push(macroTex);
      await tick();
      await abortable(loadRockRelief(), signal);
      if (map.rockForm?.massive) await abortable(loadBlockRelief(), signal);
      // 水面倒影飞出画面后接着走的地形图
      const field = makeReflectField(map, lowT, world.trees, lowSurface, macroTex.image.data as Uint8Array, forestTex.image.data as Uint8Array);
      this.mapTextures.push(field.height, field.color, field.far);
      setGiMap(field, map.waterLevel);
      this.farGrid = real ? realFarGrid(real) : field.farGrid;
      this.giDirty = !real;
      fogMaps.height = groundTex;
      fogMaps.forest = forestTex;
      VFOG.mapSize.value = map.size;
      progress?.(0.84, tr('加载地形材质'));
      await tick();
      const layers = early ? await abortable(early.layers, signal) : texSize > 0 ? await abortable(loadTerrainLayers(map.id, map.biome, texSize), signal, (l) => { l?.color.dispose(); l?.normal.dispose(); }) : null;
      if (layers) this.mapTextures.push(layers.color, layers.normal);
      layersTaken = true;
      this.terrainTexSize = layers ? texSize : 0;
      if (real) {
        progress?.(0.86, tr('加载航拍影像'));
        const visuals = this.realVisuals(real.def);
        const assets = realAssets ?? new RealAssetLoad(visuals, signal);
        assets.setEstimate(visuals.bytes);
        const images = await loadRealImages(visuals, (this.renderer as unknown as { backend?: { isWebGPUBackend?: boolean } }).backend?.isWebGPUBackend ? 16 : 8, assets);
        this.mapTextures.push(...images);
        const strata = await loadStrata(visuals, assets);
        if (strata) this.mapTextures.push(strata);
        const aux = await loadAux(visuals, visuals.aux, assets);
        if (aux) this.mapTextures.push(aux);
        const auxMid = await loadAux(visuals, visuals.auxMid, assets);
        if (auxMid) this.mapTextures.push(auxMid);
        const scatter = await loadAux(visuals, visuals.scatter, assets);
        if (scatter) this.mapTextures.push(scatter);
        this.hiRing = await abortable(HiRing.create(this.renderer, real.def, QUALITY[this.settings.quality].hiRing, signal), signal, (ring) => ring?.dispose());
        this.terrain = new RealTerrain(real, images, strata, [aux, auxMid], layers, this.hiRing, this.maxTextureDimension, this.settings.quality === 'low' ? 2048 : this.maxTextureDimension);
        scatterTex = scatter;
        scatterAux = auxMid;
        realImages = images;
        // 大峡谷的视野有上百公里
        this.rig.camera.far = 240000;
        this.rig.camera.updateProjectionMatrix();
      } else {
        this.terrainUniforms = makeTerrainUniforms(map, world.terrain, surfaceTex, forestTex, macroTex, layers);
        if (this.terrainUniforms.strataLUT) this.mapTextures.push(this.terrainUniforms.strataLUT);
        await tick();
        this.terrain = new TerrainView(map, world.terrain, this.terrainUniforms);
        this.rig.camera.far = 30000;
        this.rig.camera.updateProjectionMatrix();
      }
      this.scene.add(this.terrain.group);
      await tick();
      const [sunAz, sunEl] = sunFor(map, this.tod);
      this.sky = new SkyDome(sunAz, sunEl, map.biome.fogTint, map.biome.grass, this.tod === 'night', map.biome.air);
      this.sky.setAurora(map.aurora ?? 0);
      this.eye.setMax(eyeMax(this.tod));
      this.updateLandingLight();
      this.sun.csm.lightMargin = 400 + 1800 * (1 - this.sky.dayK);
      await tick();
      setSunMap(real ? real.sunInner : world.terrain, this.sky.sunDir, this.farGrid, real?.sunOuter, this.maxTextureDimension);
      this.sky.setLand(field.color, map.size);
      this.eye.snap();
      this.scene.add(this.sky.mesh);
      // 雾的基准高度：地图最低处（有水面时取水面）
      const hf = world.terrain;
      let minH = Infinity;
      for (let i = 0; i <= 32; i++) for (let j = 0; j <= 32; j++) minH = Math.min(minH, hf.heightAt(-hf.half + (i * hf.size) / 32, -hf.half + (j * hf.size) / 32));
      this.fogBaseY = map.waterLevel !== null ? Math.max(minH, map.waterLevel) : minH;
      // 积云层：一般在雾的基准高度之上 1300 m（夏季海边的晴天积云底约 1000~1500 m），且高于最高的山顶
      let maxH = -Infinity;
      for (let i = 0; i <= 32; i++) for (let j = 0; j <= 32; j++) maxH = Math.max(maxH, hf.heightAt(-hf.half + (i * hf.size) / 32, -hf.half + (j * hf.size) / 32));
      const cloudBase = map.cloudBase ?? Math.max(this.fogBaseY + 1300, maxH + 250);
      CLOUD.size.value = map.cloudSize ?? 3400;
      this.sky.setVolumetric(0, cloudBase, cloudBase + 1300);
      if (map.waterLevel !== null) {
        const depth = makeWaterDepthTexture(world.terrain, map.waterLevel);
        this.mapTextures.push(depth);
        this.water = new WaterView(map, depth, (this.renderer as unknown as { reversedDepthBuffer?: boolean }).reversedDepthBuffer === true, field, this.sky);
        this.scene.add(this.water.mesh);
      }
      progress?.(0.88, tr('构建建筑与植被'));
      await tick();
      const modelFile = modelFileFor(map.id, this.settings.quality === 'low');
      const model = early ? early.lib : modelFile ? loadModelLib(modelFile) : Promise.resolve(null);
      // The optional libraries are shared, but the per-map model is owned by this load.
      // If either sibling fails/cancels, dispose its eventual model exactly once.
      let lib: ModelLib | null, detail: Awaited<ReturnType<typeof loadDetailTextures>>, treeLib: Awaited<ReturnType<typeof loadTreeLib>>;
      try {
        [lib, detail, treeLib] = await abortable(Promise.all([model, loadDetailTextures(), loadTreeLib()]), signal);
      } catch (error) {
        if (!early) void model.then((m) => m?.dispose(), () => {});
        throw error;
      }
      this.modelLib = lib;
      libTaken = true;
      this.props = new PropsView(world, this.modelLib, detail);
      this.props.lodScale = QUALITY[this.settings.quality].terrainLod;
      this.scene.add(this.props.group);
      await tick();
      this.trees = new TreeView(world.trees, treeLib, map.biome.rock, map.rockForm ?? null, map.leafTint, !!real);
      this.scene.add(this.trees.group);
      if (map.birds) {
        // 前两个是玩家最先待的地方：闯关的起飞点、休闲飞行的第一个景点
        const start = map.pads.find((p) => p.id === map.spawn.padId) ?? map.pads[0];
        const views = vistasOf(map).map((v): [number, number] => [v.at[0], v.at[2]]);
        const anchors: Array<[number, number]> = [[start.pos[0], start.pos[2]], ...views, ...map.pads.map((p): [number, number] => [p.pos[0], p.pos[2]])];
        this.birds = new Birds(map.birds, anchors, (x, z) => Math.max(world.ctx.ground(x, z), map.waterLevel ?? -1e9), map.seed);
        this.scene.add(this.birds.group);
      }
      // 船、路上的车、绕场的小飞机：位置来自 world.movers（和物理里撞得上的是同一份）
      const movers = world.movers ?? [];
      const ships = movers.filter((m): m is VesselMover => m.kind === 'vessel');
      const cars = movers.filter((m): m is CarMover => m.kind === 'car');
      const plane = movers.find((m): m is PlaneMover => m.kind === 'plane');
      if (ships.length && this.modelLib) {
        this.vessels = new Vessels(ships, this.modelLib);
        this.scene.add(this.vessels.group);
      }
      if (cars.length && this.modelLib) {
        this.roadCars = new RoadCars(cars, this.modelLib);
        this.scene.add(this.roadCars.group);
      }
      if (plane && this.modelLib) {
        this.traffic = new Traffic(plane, this.modelLib);
        this.scene.add(this.traffic.group);
      }
      if (real && scatterTex && this.terrain instanceof RealTerrain) {
        const pads = map.pads.map((p): [number, number, number] => [p.pos[0], p.pos[2], p.size * 0.9 + 3]);
        this.scatter = new RealScatter(real, { height: this.terrain.coreHeight, density: scatterTex, image: realImages[0] }, { ...this.terrain.midMaps, image: realImages[1], aux: scatterAux }, scatterModels(treeLib), pads, this.settings.quality, this.hiRing);
        this.scene.add(this.scatter.group);
        if (real.def.buildings) {
          this.buildings = new RealBuildings(real.def.buildings, real.def.bridges ?? [], world.terrain, realImages[0], this.hiRing);
          this.scene.add(this.buildings.group);
        }
      }
      this.nav = new NavView(map, (this.renderer as unknown as { reversedDepthBuffer?: boolean }).reversedDepthBuffer === true);
      this.nav.guides = this.settings.navGuides;
      this.scene.add(this.nav.group);
      this.wash = new DownwashView(map);
      this.scene.add(this.wash.group);
      this.wreckFx = new WreckFx((this.renderer as unknown as { reversedDepthBuffer?: boolean }).reversedDepthBuffer === true);
      this.scene.add(this.wreckFx.mesh);
      this.lamps = new NightLights(world);
      this.scene.add(this.lamps.group);
      this.padDetails = new PadDetails(map);
      this.scene.add(this.padDetails.group);
      this.padLife = new PadLife(map);
      this.scene.add(this.padLife.group);
      if (!real) {
        this.grass = new GroundCover(world, forestTex, field.color, GRASS_MID[this.settings.quality] ?? 0);
        this.scene.add(this.grass.group);
      }
      if (map.rivers) {
        this.rivers = new RiverView([...map.rivers, ...(map.farRivers ?? [])], (this.renderer as unknown as { reversedDepthBuffer?: boolean }).reversedDepthBuffer === true, field, this.sky);
        this.scene.add(this.rivers.group);
      }
      this.clouds = new CloudLayer(map.size);
      this.scene.add(this.clouds.group);
      await tick();
      // 超大地图：地图要盖住能飞的整个范围
      this.minimap = real && map.flightSize ? makeMinimapCanvas({ ...map, size: map.flightSize }, real.sunOuter, world.trees) : makeMinimapCanvas(map, lowT, world.trees);
      this.cockpit.minimap = this.minimap;
      // 地图外面的远景：飞到地图边上，座舱地图旁边接着画远处的地形（外面盖红色斜线，表示飞不过去）
      const inner = real ? real.sunOuter : lowT;
      this.cockpit.minimapOuter = this.farGrid ? { canvas: makeMinimapOuter(map, this.farGrid, inner.minH, inner.maxH), size: this.farGrid.size } : null;
      if (!this.cockpit.loaded || !this.heli.extLoaded) {
        progress?.(0.92, tr('加载直升机模型'));
        await abortable(aircraft, signal);
      }
      if (!this.cockpit.loaded) {
        progress?.(0.92, tr('加载驾驶舱模型'));
        throw this.cockpit.loadError ?? new Error('cockpit.glb: missing geometry');
      }
      if (!this.heli.extLoaded) {
        progress?.(0.92, tr('加载直升机外观'));
        throw this.heli.loadError ?? new Error('heli_ext.glb: missing geometry');
      }
      await abortable(this.padDetails.ready, signal);
      this.applySettings(this.settings, true);
      if (this.terrainRefresh) await abortable(this.terrainRefresh, signal);
      assertLive(signal);
      protectTransparent(this.scene);
      markNearShadow(this.scene);
      progress?.(0.96, tr('编译着色器'));
      await tick();
    } catch (error) {
      this.unload();
      throw error;
    } finally {
      // The model may still be decoding if an earlier construction step failed.
      if (early && !layersTaken) void early.layers.then((layers) => {
        layers?.color.dispose();
        layers?.normal.dispose();
      }, () => {});
      if (early && !libTaken) void early.lib.then((lib) => lib?.dispose(), () => {});
    }
  }

  unload(): void {
    this.terrainVersion++;
    this.terrainTexSize = 0;
    this.terrainRequestedSize = null;
    this.terrainRefresh = null;
    this.discardPrefetch();
    const rm = (o: THREE.Object3D | undefined) => o && this.scene.remove(o);
    rm(this.terrain?.group);
    rm(this.sky?.mesh);
    rm(this.water?.mesh);
    rm(this.props?.group);
    rm(this.trees?.group);
    rm(this.birds?.group);
    rm(this.vessels?.group);
    rm(this.traffic?.group);
    rm(this.roadCars?.group);
    rm(this.nav?.group);
    rm(this.wash?.group);
    rm(this.wreckFx?.mesh);
    rm(this.lamps?.group);
    rm(this.padDetails?.group);
    rm(this.padLife?.group);
    rm(this.landing?.target);
    rm(this.landing ?? undefined);
    rm(this.rivers?.group);
    rm(this.grass?.group);
    rm(this.scatter?.group);
    rm(this.buildings?.group);
    rm(this.clouds?.group);
    this.terrain?.dispose();
    this.hiRing?.dispose();
    this.hiRing = null;
    this.sky?.dispose();
    this.water?.dispose();
    this.props?.dispose();
    this.modelLib?.dispose();
    this.modelLib = null;
    this.trees?.dispose();
    this.nav?.dispose();
    this.wash?.dispose();
    this.wash = null;
    this.wreckFx?.dispose();
    this.wreckFx = null;
    this.lamps?.dispose();
    this.lamps = null;
    this.padDetails?.dispose();
    this.padDetails = null;
    this.padLife?.dispose();
    this.padLife = null;
    this.landing?.dispose();
    this.landing = null;
    this.rivers?.dispose();
    this.rivers = null;
    this.birds?.dispose();
    this.birds = null;
    this.vessels?.dispose();
    this.vessels = null;
    this.traffic?.dispose();
    this.traffic = null;
    this.roadCars?.dispose();
    this.roadCars = null;
    this.coverSet = false;
    this.grass?.dispose();
    this.grass = null;
    this.scatter?.dispose();
    this.scatter = null;
    this.buildings?.dispose();
    this.buildings = null;
    clearSunMap();
    clearGiMap();
    this.clouds?.dispose();
    for (const t of this.mapTextures) t.dispose();
    this.mapTextures = [];
    fogMaps.height = fogMaps.forest = null;
    this.terrain = this.water = this.props = this.trees = this.nav = this.clouds = this.sky = null;
    this.world = null;
    this.terrainUniforms = null;
    this.minimap = null;
    this.cockpit.minimap = null;
    this.cockpit.minimapOuter = null;
    this.scene.environment = null;
    this.envRT?.dispose();
    this.envRT = null;
    this.envKey = '';
  }

  /** 天气变化时重新烘焙环境贴图（限频）。 */
  /** 下一帧重烘环境贴图（并行编译期间不画，那时烘出来的是空的） */
  refreshEnv(): void {
    this.giDirty = true;
    this.envKey = '';
    this.envT = -10;
  }

  private updateEnv(w: WeatherParams, t: number): void {
    if (!this.sky) return;
    // 飞出几百米换一次：下半球映的是脚下的地表（实时的 HDRI）
    const cp = this.rig.camera.position;
    const key = `${w.overcast.toFixed(1)}_${w.rain.toFixed(1)}_${Math.round(Math.log(w.visibility) * 2)}_${this.settings.quality}_${this.tod}_${Math.round(cp.x / 500)}_${Math.round(cp.z / 500)}`;
    // 第一张环境贴图不等：从“没有环境贴图”变成“有”时所有材质都要重新编译，越早越好
    if (key === this.envKey || (this.envRT && t - this.envT < 2)) return;
    const envScene = new THREE.Scene();
    const m = new THREE.Mesh(this.sky.mesh.geometry, this.sky.material);
    envScene.add(m);
    if (!this.pmrem) return;
    // 环境贴图里不画太阳圆盘（阳光的高光由方向光负责，否则光滑表面上会出现两个太阳）
    const endBake = this.sky.beginEnvBake(this.world ? cp.y - this.world.terrain.heightAt(cp.x, cp.z) : 300);
    // 大小不变时写回同一张贴图：换一张新贴图的话，场景里所有材质都要重新编译（天气变化时会卡好几秒）
    const size = QUALITY[this.settings.quality].envSize;
    const old = this.envRT;
    const keep = old && this.envSize === size ? old : null;
    try {
      this.envRT = this.pmrem.fromScene(envScene, 0, 1, 10000, { size, renderTarget: keep });
    } finally {
      endBake();
    }
    this.envKey = key;
    this.envT = t;
    this.envSize = size;
    this.scene.environment = this.envRT.texture;
    this.scene.environmentIntensity = 0.9;
    if (old !== this.envRT) old?.dispose();
  }

  /**
   * 预热：打开时每帧把场景里所有物体都画一遍（隐藏的也画、不做视锥剔除），把渲染管线全部编译好。
   * 否则第一次转头、第一次飞近某种树、第一次下雨时都要现场编译，画面会卡住一两秒。
   */
  setWarm(on: boolean): void {
    this.warm = on;
  }

  /**
   * 并行编译：之后新建的渲染管线都走异步接口，没编译好的物体先不画。
   * 渲染时 three.js 用的是同步接口，显卡进程只能一个接一个地编译（实测一百多条管线排队 20 多秒，主线程全程空等）；
   * 异步接口能同时编译。返回的函数等全部编译完，并恢复原来的做法。
   * cancel() 同步恢复绘制接口（例如预热超时）；已提交的 GPU 编译仍由返回函数收尾。
   */
  parallelCompile(): (() => Promise<void>) & { cancel(): void } {
    interface Ro {
      pipeline: unknown;
    }
    interface PipelineData {
      pipeline?: unknown;
      error?: boolean;
    }
    // 上一轮还没收尾（比如主菜单预热到一半就开始加载地图）：先撤掉它的钩子
    this.activeCompile?.cancel();
    const r = this.renderer as unknown as {
      _pipelines: { getForRender(ro: Ro, promises?: Array<Promise<void>> | null): unknown };
      backend: { isWebGPUBackend?: boolean; get(o: unknown): PipelineData; draw(ro: Ro, info: unknown): void };
    };
    const P = r._pipelines;
    const B = r.backend;
    // （WebGL2 的 KHR_parallel_shader_compile 试过两次，都不开：2026-11-11 加载时不再空画以后，编译全落在预热里，
    //  并行预热 60 秒、一个一个同步编 36 秒；之前那次 44.1 s 对 44.4 s。还怕个别驱动不报“编好了”）
    if (!B.isWebGPUBackend) return this.budgetCompile();
    installGpuErrorLog();
    clearPipelineErrors();
    const list: Array<Promise<void>> = [];
    const pipelineData = new Set<PipelineData>();
    const get = P.getForRender;
    const draw = B.draw;
    this.compiling = true;
    const gate = new FrameGate();
    const unbuild = this.budgetBuild(gate, BUILD_BUDGET_MS);
    P.getForRender = function (ro, promises = null) {
      const offset = list.length;
      const result = get.call(P, ro, promises ?? list);
      // Three reports WebGPU validation failures on the data object while its
      // compilation promise still resolves. Capture it now: completion must not
      // query a backend that may already have been disposed after cancellation.
      if (result) pipelineData.add(B.get(result));
      // Warm-up renders several frames before awaiting completion. Mark failures
      // as observed immediately; allSettled below still reports the original error.
      for (let i = offset; i < list.length; i++) void list[i].catch(() => {});
      return result;
    };
    B.draw = function (ro, info) {
      if (B.get(ro.pipeline).pipeline) draw.call(B, ro, info);
    };
    let restored = false;
    const cancel = () => {
      if (restored) return;
      restored = true;
      unbuild();
      gate.end();
      P.getForRender = get;
      B.draw = draw;
      this.compiling = false;
      if (this.activeCompile === handle) this.activeCompile = null;
    };
    let completion: Promise<void> | null = null;
    const complete = () => completion ??= (async () => {
      try {
        // 先等材质分批建完（之前推迟的物体还没申请管线），
        // 等的时候还在画帧，可能又添了新的管线。再等所有编译收尾，
        // 再报告失败；无论成功与否都恢复正常渲染函数。
        await gate.done;
        const failures: PromiseRejectedResult[] = [];
        for (let done = 0; done < list.length; ) {
          const n = list.length;
          const results = await Promise.allSettled(list.slice(done));
          for (const result of results) if (result.status === 'rejected') failures.push(result);
          done = n;
        }
        if (failures.length) throw failures[0].reason;
        // 带上 three.js 报的原因（哪个材质、哪一行、驱动说了什么），玩家的加载诊断和反馈里才看得到
        for (const data of pipelineData) if (data.error) throw shaderCompileError();
      } finally {
        cancel();
      }
    })();
    const handle = Object.assign(complete, { cancel });
    this.activeCompile = handle;
    return handle;
  }

  /**
   * WebGL2 的分批编译：着色器只能一个一个同步编译，一个几百毫秒（Windows 上还要过微软的 HLSL 编译器），
   * 一帧把一百多个全编了，整个页面卡死半分钟，加载界面一动不动。这里每帧只新编约 COMPILE_BUDGET_MS 的量，
   * 编不完的东西这一帧先不画（three.js 看到没有管线就跳过）；两帧之间加载界面能刷新，写出编到第几个。
   * 一帧下来一个都没推迟，就是都编完了
   */
  private budgetCompile(): (() => Promise<void>) & { cancel(): void } {
    interface Pipelines {
      get(ro: unknown): { pipeline?: unknown };
      getForRender(ro: unknown, promises?: unknown): unknown;
    }
    const P = (this.renderer as unknown as { _pipelines: Pipelines })._pipelines;
    const get = P.getForRender;
    let frame = -1;
    let spent = 0;
    const gate = new FrameGate();
    this.compiling = true;
    this.compiledPrograms = 0;
    // 节点图也是同步建的：和编译放在同一份预算里（一个物体第一次画时两样一起做）
    const unbuild = this.budgetBuild(gate, COMPILE_BUDGET_MS);
    // 共用同一套着色器的物体拿到的是同一条管线：只有新的管线才真的编译一次，进度只数这些
    const made = new WeakSet<object>();
    P.getForRender = (ro, promises = null) => {
      // 新的一帧：上一帧一个都没推迟，就是全编完了（见 FrameGate）
      gate.tick(this.frames);
      if (this.frames !== frame) {
        frame = this.frames;
        spent = 0;
      }
      if (P.get(ro).pipeline !== undefined) return get.call(P, ro, promises);
      if (spent > COMPILE_BUDGET_MS) {
        gate.deferred++;
        return undefined;
      }
      const t = performance.now();
      const result = get.call(P, ro, promises);
      spent += performance.now() - t;
      if (result && typeof result === 'object' && !made.has(result)) {
        made.add(result);
        this.compiledPrograms++;
      }
      return result;
    };
    let restored = false;
    const cancel = (): void => {
      if (restored) return;
      restored = true;
      unbuild();
      P.getForRender = get;
      this.compiling = false;
      if (this.activeCompile === handle) this.activeCompile = null;
    };
    const handle = Object.assign(() => gate.done.finally(cancel), { cancel });
    this.activeCompile = handle;
    return handle;
  }

  /**
   * 新建材质的分批：一个物体第一次画，three.js 要在主线程上把它的材质建成节点图、生成着色器代码，一个几毫秒到上百毫秒。
   * 预热的第一帧把场景里所有东西一口气建完，主线程卡死好几秒（真显卡 WebGPU 上进日本地图 2.5～3.8 秒、主菜单 2.5 秒），
   * 加载界面不动、主菜单点不动。这里每帧只建约 budgetMs 的量（至少一个），剩下的这一帧先不画、下一帧接着建。
   * 预热帧被加载界面（主菜单是实拍画面）盖着：这次预热里已经画过的物体不再提交绘制，只走 updateBefore
   * （后期、倒影这些嵌套的渲染通道靠它往下走，里面的新物体才轮得到），预热帧因此很快。
   * 只推迟“真要新建节点图”的物体（缓存里没有的）：缓存里有的照常处理，所以推迟的东西一定越来越少，不会一直完不成。
   * 返回撤掉钩子的函数；renderer 不是 three.js 的（单元测试里的替身）就不装，并且直接报告“完成”。
   */
  private budgetBuild(gate: FrameGate, budgetMs: number): () => void {
    interface RenderObjectLike {
      _nodeBuilderState?: unknown;
      initialCacheKey?: unknown;
    }
    type Direct = (this: unknown, ...args: unknown[]) => void;
    const R = this.renderer as unknown as {
      _renderObjectDirect?: Direct;
      _objects?: { get(...args: unknown[]): RenderObjectLike };
      _nodes?: { nodeBuilderCache?: Map<unknown, unknown>; updateBefore(ro: RenderObjectLike): void };
      _currentRenderContext?: unknown;
      _currentRenderBundle?: unknown;
    };
    const direct = R._renderObjectDirect;
    const objects = R._objects;
    const nodes = R._nodes;
    if (typeof direct !== 'function' || !objects || !nodes) {
      gate.end();
      return () => {};
    }
    const own = Object.prototype.hasOwnProperty.call(R, '_renderObjectDirect');
    const visited = new WeakSet<object>();
    const view = this;
    R._renderObjectDirect = function (this: unknown, ...args: unknown[]): void {
      const [object, material, scene, camera, lightsNode, , clippingContext, passId] = args;
      if (R._currentRenderBundle != null) return direct.apply(this, args);
      gate.tick(view.frames);
      const ro = objects.get(object, material, scene, camera, lightsNode, R._currentRenderContext, clippingContext, passId);
      if (!ro._nodeBuilderState && !nodes.nodeBuilderCache?.has(ro.initialCacheKey)) {
        if (gate.built > 0 && gate.spent > budgetMs) {
          gate.deferred++;
          return;
        }
        gate.built++;
        visited.add(ro as object);
        const t = performance.now();
        direct.apply(this, args);
        gate.spent += performance.now() - t;
        return;
      } else if (visited.has(ro as object)) {
        nodes.updateBefore(ro);
        return;
      }
      visited.add(ro as object);
      direct.apply(this, args);
    };
    return () => {
      if (own) R._renderObjectDirect = direct;
      else delete R._renderObjectDirect;
    };
  }

  /** 等显卡把已提交的工作（包括着色器编译）都做完；WebGL2 后端没有这个接口，直接返回 */
  async gpuIdle(): Promise<void> {
    await (this.renderer.backend as unknown as { device?: GPUDevice }).device?.queue.onSubmittedWorkDone();
  }

  private forceAllVisible(): () => void {
    const undo: Array<[THREE.Object3D, boolean, boolean]> = [];
    this.scene.traverse((o) => {
      undo.push([o, o.visible, o.frustumCulled]);
      o.visible = true;
      o.frustumCulled = false;
    });
    return () => {
      for (const [o, v, c] of undo) {
        o.visible = v;
        o.frustumCulled = c;
      }
    };
  }

  /** 每帧渲染。session 为空时（主菜单）使用 idlePose。 */
  render(s: GameSession | null, f: FrameInfo, idle?: { pos: THREE.Vector3; target: THREE.Vector3; fov?: number }): void {
    const world = this.world;
    const cam = this.rig.camera;
    const set = this.settings;
    let weather: WeatherParams | null = null;
    if (s) {
      _pos.lerpVectors(s.prev.pos, s.body.pos, f.alpha);
      _quat.slerpQuaternions(s.prev.quat, s.body.quat, f.alpha);
      _vel.copy(s.body.vel);
      weather = s.weather.current;
      this.heli.root.position.copy(_pos);
      this.heli.root.quaternion.copy(_quat);
      this.heli.root.visible = !this.hideHeli;
      const tel = s.flight.telemetry;
      const load = Math.min(1.5, tel.thrust / (s.totalMass() * 9.81));
      const sys = s.sys;
      this.heli.beaconOn = sys ? sys.beacon : true;
      this.heli.navOn = sys ? sys.navLights : true;
      this.heli.update(f.t, f.dt, s.state === 'crashed' && !f.replay ? tel.rotorRpm * Math.exp(-s.wreckAge * 1.1) : tel.rotorRpm);
      // 超仿真坐在真实的机长位上；从外面看也是（座舱里的镜头才往机身中线挪）
      const eyeX = sys || this.rig.mode !== 'cockpit' ? EYE.x : EYE.x * (1 - set.viewCenter);
      this.cockpit.setPilotOffset(eyeX - EYE.x);
      this.rig.update(f.dt, f.t, _pos, _quat, _vel, load, { fov: set.fov, eyeX, shake: set.shake, headMotion: set.headMotion, vibration: tel.vibration, rotor: sys ? Math.min(1, tel.rotorRpm * 1.4) : 1, ground: (x, z) => Math.max(s.world.ctx.ground(x, z), s.world.map.waterLevel ?? -1e9) });
      const cockpitView = this.rig.mode === 'cockpit';
      this.heli.rimDim = this.tod === 'night' ? 0 : 1;
      this.heli.setCockpitView(cockpitView);
      // 有 Blender 外观时座舱模型（含机身外壳）在追尾视角也显示：从外面能透过玻璃看到舱内
      this.cockpit.root.visible = (cockpitView || this.heli.extLoaded) && !this.hideHeli;
      this.cockpit.updateControls(tel.stickPitch, tel.stickRoll, tel.collective, tel.pedal);
      this.cockpit.glassUniforms.uCrack.value = s.damage.durability < 34 ? 2 : s.damage.durability < 66 ? 1 : 0;
      this.cockpit.updateSwitches(sys, f.dt, f.t);
      if (this.pilot) {
        // 外面的镜头都看得到飞行员（没人开的直升机在天上飞太怪了）；座舱视角只有超仿真有身体
        const seated = !!sys || !cockpitView;
        this.pilot.root.visible = seated && !this.hideHeli;
        if (seated) {
          this.pilot.setView(cockpitView);
          this.pilot.update({ dt: f.dt, cyclic: this.cockpit.stick('cyclic'), collective: this.cockpit.stick('collective'), pedal: tel.pedal, eye: _eye.set(eyeX, EYE.y, EYE.z), collectiveKey: s.input.vertical !== 0, turn: s.body.angVel.y, sink: -s.body.vel.y, agl: s.agl });
          this.rig.lean = sys ? this.pilot.lean : 0;
        } else this.rig.lean = 0;
      }
      this.cockpit.wiperMode = sys ? sys.wiperSpeed : -1;
      this.cockpit.glassUniforms.uFog.value = sys ? sys.fog : 0;
      this.cockpit.glassUniforms.uOutside.value = cockpitView ? 0 : 1;
      this.cockpit.updateGlass(f.t, weather.rain + weather.snow * 0.3, tel.airspeed, s.buffs.shieldActive ? 0.25 + 0.15 * Math.sin(f.t * 6) : 0, this.glassExposure);
      if (this.landing) {
        // 机头下面的着陆灯：朝前下方，离地面越近越亮堂
        this.landing.position.set(0, -0.9, -2.2).applyQuaternion(_quat).add(_pos);
        this.landing.target.position.set(0, -0.3, -1).applyQuaternion(_quat).multiplyScalar(30).add(this.landing.position);
        this.landing.target.updateMatrixWorld();
        this.landing.intensity = !sys || sys.landingLight ? 1100 : 0;
      }
    } else if (idle) {
      if (idle.fov && cam.fov !== idle.fov) {
        cam.fov = idle.fov;
        cam.updateProjectionMatrix();
        this.sun.updateFrustums();
      }
      cam.position.copy(idle.pos);
      cam.lookAt(idle.target);
      this.heli.root.visible = true;
      this.heli.setCockpitView(false);
      this.cockpit.glassUniforms.uOutside.value = 1;
      this.cockpit.root.visible = this.heli.extLoaded && this.cockpit.loaded;
      this.heli.update(f.t, f.dt, 1);
    }
    cam.updateMatrixWorld();
    updateScreenScale(cam, this.renderer.domElement.height);
    this.cockpit.updateDetailLayer(cam, this.renderer.domElement.height, !!s && this.rig.mode === 'cockpit');
    const cp = cam.position;
    if (world && this.sky) {
      const w = weather ?? world.map.weathers[0].params;
      // 风（相机附近）
      if (s) s.wind.sample(cp.x, cp.y, cp.z, s.t, _w);
      else _w.set(2, 0, 0);
      this.flash = this.lightning.update(f.t, f.dt, w.lightning, (d) => {
        this.bolt.strike(cam.position, cam.getWorldDirection(_boltFwd), d, w.cloudBase, w.visibility, (x, z) => Math.max(world.ctx.ground(x, z), world.map.waterLevel ?? -1e9));
        this.onThunder?.(d / 340, Math.max(0.2, 1 - d / 4500));
      });
      this.bolt.update(this.flash);
      this.sky.update(w, _w.x, _w.z, f.dt, this.flash);
      // 风场：阵风比平均风跑得快一点；风向慢慢转，不会一下子掉头
      const windSpeed = Math.hypot(_w.x, _w.z);
      (WIND.shift.value as THREE.Vector2).x += (_w.x + 0.6) * 1.5 * f.dt;
      (WIND.shift.value as THREE.Vector2).y += (_w.z + 0.35) * 1.5 * f.dt;
      if (windSpeed > 0.3) (WIND.dir.value as THREE.Vector2).lerp(_wd.set(_w.x / windSpeed, _w.z / windSpeed), 1 - Math.exp(-f.dt * 0.8)).normalize();
      WIND.k.value = Math.min(1.5, 0.16 + windSpeed * 0.085);
      this.sky.follow(cp);
      const C = this.sky.colors;
      // （月光太强的话，夜里朝上的浅色岩石亮得像雪，上面的石头是一粒粒黑豆）
      this.sun.setLight(C.sun, C.sunIntensity * (this.tod === 'night' ? 0.74 : 1));
      this.sun.setSunDirection(this.sky.sunDir);
      this.hemi.color.copy(C.hemiSky);
      this.hemi.groundColor.copy(C.hemiGround);
      // 月光照不到的山谷不能是一片死黑：夜空的散射光要够看清地形的轮廓
      this.hemi.intensity = C.hemiIntensity * 0.65 * (this.tod === 'night' ? 36 : 1);
      // 雾：能见度 → 指数平方雾密度（随高度变稀，见 atmosphere.ts）；进入低云层时另加均匀浓雾
      this.inCloud = 0;
      if (w.lowCloud > 0.05) {
        const inside = Math.min(1, Math.max(0, Math.min(cp.y - w.cloudBase + 30, w.cloudTop - cp.y + 30) / 60));
        this.inCloud = inside * w.lowCloud;
      }
      FOG.density.value = 1.65 / Math.max(60, w.visibility);
      FOG.color.value.copy(C.fog).lerp(_cloudGrey, this.inCloud);
      FOG.sunColor.value.copy(C.fogSun).lerp(_cloudGrey, this.inCloud);
      FOG.sunDir.value.copy(this.sky.sunDir);
      FOG.sunFlat.value.copy(this.sky.sunFlat);
      C.ring.forEach((k, i) => (FOG.ring[i].value as THREE.Color).copy(k).lerp(_cloudGrey, this.inCloud));
      FOG.cloud.value = (1.65 / 90) * this.inCloud;
      FOG.heightK.value = 1 / 1100;
      // 晴天的远山偏蓝，太阳低、阴天时这一层色偏就没有了
      FOG.thin.value.setRGB(0.76, 0.88, 1.14).lerp(_white, Math.max(1 - this.sky.dayK, w.overcast, this.tod === 'night' ? 1 : 0));
      FOG.baseY.value = this.fogBaseY;
      // 体积雾（光束）：贴地薄雾的浓度随能见度与降雨变化，湿润的地图更浓；雾团随风飘动
      VFOG.sun.value.copy(C.sun).multiplyScalar(C.sunIntensity);
      // 月光照得亮地面（曝光开得大），但照不出光柱：夜里按太阳那样算，云底下全是一道道亮条
      VFOG.beam.value = this.tod === 'night' ? 0.08 : 1;
      VFOG.low.value = this.tod === 'night' ? 0 : (1 - this.sky.dayK) ** 2 * (1 - w.overcast);
      VFOG.amb.value.copy(FOG.color.value).multiplyScalar(0.9);
      // 舱内补光：地平线一带的天光，混一半内饰反射出来的暖色（否则座舱背光处全是天空的蓝）
      CABIN_FILL.value.copy(FOG.color.value).lerp(_cabinWarm, 0.55).multiplyScalar(0.62 * (1 - 0.35 * w.overcast));
      // 夜里舱内只有仪表的一点余光
      if (this.tod === 'night') CABIN_FILL.value.multiplyScalar(0.02).add(_cabinGlow);
      FOG.glint.value = this.tod === 'night' ? 0.42 : 1;
      // 清晨：谷地与林间的晨雾（更浓、更厚）；清晨与黄昏的低空霾也更重（逆光时的光束最明显）
      const todMist = this.tod === 'dawn' ? 1.9 : this.tod === 'dusk' ? 1.3 : this.tod === 'night' ? 1.25 : 1;
      VFOG.mist.value = Math.min(0.012, Math.max(0.0005, 8 / Math.max(300, w.visibility)) * (world.map.biome.mist ?? 1) * (1 + 0.6 * (w.rain + w.snow)) * todMist);
      VFOG.mistH.value = (40 + 30 * (w.rain + w.snow)) * (this.tod === 'dawn' ? 1.3 : 1);
      VFOG.haze.value = Math.min(1e-4, 0.25 / Math.max(300, w.visibility)) * (0.6 + 0.4 * (world.map.biome.mist ?? 1)) * (this.tod === 'day' ? 1 : this.tod === 'night' ? 0.6 : 1.7);
      VFOG.shade.value = 1 - Math.min(1, w.overcast * 1.4);
      WINDOW_LIGHT.value = Math.max(this.tod === 'dusk' || this.tod === 'night' ? 1 : this.tod === 'dawn' ? 0.35 : 0, Math.max(0, (w.overcast - 0.6) / 0.4) * 0.45);
      const lampK = this.tod === 'night' ? 1 : this.tod === 'dusk' ? 0.42 : this.tod === 'dawn' ? 0.2 : 0;
      if (this.nav) this.nav.flare = lampK;
      SCOTOPIC.value = this.tod === 'night' ? 1 : 0;
      CONTACT.sun.value.copy(this.sky.sunDir);
      // 影子的深浅：阳光越强（晴天、白天）越明显；阴天没有影子
      CONTACT.strength.value = (this.tod === 'night' ? 0.2 : 0.46) * Math.max(0, 1 - w.overcast * 1.1);
      CONTACT.frame.value = (CONTACT.frame.value + 1) % 64;
      // 光线追踪的全局光照：上面的太阳、天空都更新过了才能算；天气变暗时反弹光跟着变弱，天光反上来的那部分还在
      if (set.rayTracing && this.giDirty && !this.compiling) {
        bakeGi(this.renderer);
        this.giDirty = false;
        this.giSun = Math.max(C.sunIntensity, 1e-3);
      }
      GI.on.value = set.rayTracing && !this.giDirty ? 1 : 0;
      GI.gain.value = 0.3 + 0.7 * Math.min(1.4, C.sunIntensity / this.giSun);
      // 舱内的光也跟着脚下的地：飞过雪坡整个座舱亮起来，飞过红岩泛暖，飞过深水暗下去
      if (set.rayTracing && giGroundLight(cp.x, cp.z, world.map.size, _ground)) {
        _ground.multiplyScalar(GI.gain.value);
        _groundLit.lerp(_ground, 1 - Math.exp(-2.5 * f.dt));
        CABIN_FILL.value.add(_cabinBounce.copy(_groundLit).multiplyScalar(0.5));
      }
      const nightLight = Math.max(lampK, Math.max(0, (w.overcast - 0.7) / 0.3) * 0.35);
      this.lamps?.update(nightLight);
      this.padDetails?.update(nightLight);
      if (!f.replay) this.padLife?.update(s, f.t, f.dt);
      // 仪表背光：天越暗开得越亮
      CABIN_NIGHT.value = this.tod === 'night' ? 1 : this.tod === 'dusk' ? 0.32 : this.tod === 'dawn' ? 0.2 : Math.max(0, (w.overcast - 0.75) / 0.25) * 0.15;
      const sysNow = s?.sys;
      if (sysNow) {
        // 仪表背光要有电，亮度由 INST. LITE 旋钮决定；顶灯、地图灯、泛光灯把舱里照亮一片
        CABIN_NIGHT.value = (CABIN_NIGHT.value as number) * (sysNow.powered ? sysNow.c.instLite * 1.6 + (sysNow.c.flood > 0.5 ? sysNow.c.floodDim * 0.8 : 0) : 0);
        const lamp = sysNow.powered ? (sysNow.c.domeLt > 0.5 ? sysNow.c.domeDim * 0.3 : 0) + (sysNow.c.mapLt > 0.5 ? sysNow.c.mapDim * 0.12 : 0) : 0;
        if (lamp > 0) CABIN_FILL.value.add(_cabinLamp.copy(_cabinWarm).multiplyScalar(lamp));
      }
      VFOG.wind.value.x -= _w.x * f.dt;
      VFOG.wind.value.z -= _w.z * f.dt;
      // 清晨、黄昏整体更暗：曝光只补回一部分（像相机那样稍微提亮，但保留低光的气氛）
      const adapted = this.eye.update(f.dt);
      const fixed = this.tod === 'night' ? 2.8 : 1 + 0.32 * (1 - this.sky.dayK);
      const base = 1.0 - w.overcast * 0.12;
      const bias = 2 ** this.exposureBias;
      if (this.eye.onGpu) {
        // WebGL2：适应后的曝光在显卡上，后期把它乘在画面上；这里只放其余的倍数，闪电那一下加在适应之后（总数和下面一样）。
        // 关了人眼适应时显卡那边乘 1，固定曝光照旧放在这里
        const gpu = this.settings.eyeAdapt;
        this.eye.gpuOutput(gpu, (this.flash * 0.6) / base);
        this.renderer.toneMappingExposure = gpu ? base * bias : (base * fixed + this.flash * 0.6) * bias;
        // 屏幕调暗要知道总曝光，CPU 这边拿不到显卡上的值：按固定曝光估（夜里适应也是往大了开）
        this.glassExposure = (base * fixed + this.flash * 0.6) * bias;
      } else {
        this.renderer.toneMappingExposure = (base * (this.settings.eyeAdapt ? adapted : fixed) + this.flash * 0.6) * bias;
        this.glassExposure = this.renderer.toneMappingExposure;
      }
      const q = QUALITY[set.quality];
      // 分层阴影：视野或宽高比变了要重新划分；每帧把各层阴影框跟随相机（内部按纹素对齐，避免闪烁）
      this.syncCameraProjection();
      this.sun.update(cam);
      // 兜底：定期给新出现的透明材质套上“只写最终颜色”（见 post.ts keepGBuffer）
      if (f.t - this.gbT > 2 || f.t < this.gbT) {
        this.gbT = f.t;
        protectTransparent(this.scene);
        markNearShadow(this.scene);
      }
      this.updateEnv(w, f.t);
      if (this.terrain instanceof RealTerrain) this.terrain.update(cp, cam);
      else this.terrain?.update(cp);
      if (this.hiRing && this.sky && this.world) this.hiRing.update(cp, cam.getWorldDirection(_hiFwd), this.sky.sunDir, cp.y - this.world.terrain.heightAt(cp.x, cp.z), f.dt);
      if (this.terrainUniforms) this.terrainUniforms.uWet.value = w.wetness;
      WET.value = w.wetness;
      // 积雪慢慢涨、慢慢化；一进图就在下雪的话，地上已经积好了
      const snowy = Math.min(1, w.snow * 1.6);
      COVER.value = this.coverSet ? damp(COVER.value, snowy, 0.05, f.dt) : snowy;
      this.coverSet = s !== null;
      this.water?.update(f.t, _w.x, _w.z, Math.hypot(_w.x, _w.z), w.rain);
      const windAt = s ? (p: THREE.Vector3, out: THREE.Vector3) => addWashWind(p, s.wind.sample(p.x, p.y, p.z, s.t, out)) : (_p: THREE.Vector3, out: THREE.Vector3) => out.set(3, 0, 1);
      this.props?.update(f.t, cp, windAt);
      const gust = s ? Math.min(1, s.windInfo.gust / 8) : 0.2;
      this.trees?.update(f.t, cam, _w.x, _w.z, gust);
      if (s) this.nav?.update(s, f.t, cp, cam);
      if (s && this.wreckFx) {
        if (!f.replay && f.dt > 0) {
          const dur = s.damage.durability;
          _fx.set(0, 1.45, 1.5).applyQuaternion(_quat).add(_pos);
          if (s.state === 'crashed') this.wreckFx.wreck(_fx, f.dt, _pos.y < (s.world.map.waterLevel ?? -1e9) + 1.2);
          else if (dur < 60 && s.state === 'running') this.wreckFx.damage(_fx, _vel, (60 - dur) / 60, f.dt);
        }
        const wl = s.world.map.waterLevel ?? -1e9;
        this.wreckFx.update(f.dt, cam, _w.x, _w.z, (x, z) => Math.max(s.world.ctx.ground(x, z), wl));
      }
      this.rivers?.update(f.t);
      this.grass?.update(f.t, cp);
      if (this.rig.mode === 'photo' && this.dofOn) this.photoFocus();
      // （夜里和大雨的时候鸟都回去了）
      this.birds?.update(f.dt, f.t, s ? _pos : null, this.tod !== 'night' && w.rain + w.snow < 0.45);
      // （和物理同一个钟：飞行中用模拟时间，撞上的就是看到的那个位置；主菜单里没有模拟，用画面的钟）
      // 模拟时间每 1/60 秒才跳一格：直接用的话，120、144 Hz 的屏幕上船和车两三帧不动、再跳一下。
      // 和直升机一样插值到画面这一刻（比物理晚不到一步，和直升机自己差的一样多）
      const T = s ? s.t - (1 - f.alpha) * STEP : f.t;
      this.vessels?.update(T, this.sky?.night ?? 0);
      this.traffic?.update(T, f.dt, this.sky?.night ?? 0, PlaneMover.flies(w), cam.position);
      this.roadCars?.update(T, this.sky?.night ?? 0);
      this.scatter?.update(cp);
      if (s) this.scatter?.probe(this.renderer, s.body.pos as unknown as THREE.Vector3, f.t, (list) => s.setRingTrees(list));
      if (this.buildings && this.sky) this.buildings.night.value = this.sky.night;
      if (s && this.wash) {
        this.wash.update(f.dt, s, cam);
        this.water?.setWash(this.wash.state.x, this.wash.state.z, this.wash.state.water);
      }
      this.rain.update(f.t, cp, w.rain, _w, s ? _vel : _zero, q.rainDensity);
      this.snow.update(f.t, cp, w.snow, _w, s ? _vel : _zero, q.rainDensity);
      // 低云层：开着体积雾时由它画（按深度积分，和地形没有硬边），否则退回半透明的面片
      const volLow = !!this.post?.fog;
      VFOG.lowK.value = volLow ? w.lowCloud : 0;
      VFOG.lowBase.value = w.cloudBase;
      VFOG.lowTop.value = w.cloudTop;
      this.clouds?.update(f.dt, w.cloudBase, w.cloudTop, volLow ? 0 : w.lowCloud, _w.x, _w.z, w.overcast, cp);
    }
    if (!this.ready) return;
    this.renderer.info.reset();
    // 云影贴图（地面、建筑与体积雾里的云影都从这里查）
    updateCloudShadowMap(this.renderer, cp);
    if (this.sky && this.sky.u.steps.value > 0) this.sky.clouds.render(this.renderer, cam);
    const undoWarm = this.warm ? this.forceAllVisible() : null;
    try {
      if (this.post) this.post.pipeline.render();
      else this.renderer.render(this.scene, cam);
    } finally {
      undoWarm?.();
    }
    if (set.eyeAdapt) this.eye.sample(this.renderer, this.post?.hdr() ?? null, f.dt);
    this.frames++;
    this.frameStats.calls = this.renderer.info.render.drawCalls;
    this.frameStats.tris = this.renderer.info.render.triangles;
    if (this.trackGpu && !this.gpuBusy) {
      this.gpuBusy = true;
      this.renderer
        .resolveTimestampsAsync('render')
        .then(() => {
          const ms = this.renderer.info.render.timestamp;
          if (ms > 0) this.gpuMs = this.gpuMs > 0 ? this.gpuMs * 0.9 + ms * 0.1 : ms;
          (window as unknown as { __gpuMs: number }).__gpuMs = this.gpuMs;
        })
        .catch(() => { this.trackGpu = false; })
        .finally(() => (this.gpuBusy = false));
    }
  }

  /** 景深的开关：超仿真才有，拍照模式要的时候也开。管线要重建，放在加载阶段 */
  setDof(on: boolean, taps = 22): void {
    // （超仿真里进拍照模式又没动滑块：管线不用重建，但拍照时放大的上限要还回去）
    DOF.aperture.value = 0;
    DOF.max.value = DOF_EYE;
    if (on === this.dofOn && taps === this.dofTaps) return;
    this.dofOn = on;
    this.dofTaps = taps;
    this.buildPost();
  }

  /** 拍照的对焦：有直升机就对直升机，藏起来了就对画面中间的地面 */
  private photoFocus(): void {
    const cam = this.rig.camera;
    const world = this.world;
    let d = 3000;
    if (!this.hideHeli) d = cam.position.distanceTo(this.heli.root.position);
    else if (world) {
      _rayD.set(0, 0, -1).applyQuaternion(cam.quaternion);
      for (let t = 4; t < 12000; t *= 1.05) {
        _rayO.copy(cam.position).addScaledVector(_rayD, t);
        if (world.ctx.ground(_rayO.x, _rayO.z) > _rayO.y) {
          d = t;
          break;
        }
      }
    }
    DOF.max.value = 0.011;
    DOF.focus.value = d;
    DOF.aperture.value = this.photoBlur * d * 0.011 * 1.3;
  }

  /**
   * 眼睛对焦到哪：鼠标指着按钮就对按钮；指着仪表板的其他地方对仪表板；否则看窗外。
   * 调焦不是一下子的，大约 0.2 秒；按屈光度（距离的倒数）走，近处变化才均匀。
   */
  focusAt(mx: number, my: number, spot: Spot | null, dt: number): void {
    const cam = this.rig.camera;
    if (this.rig.mode !== 'cockpit') {
      DOF.aperture.value = 0;
      return;
    }
    DOF.aperture.value = 0.0022;
    let want = 900;
    if (spot) want = Math.max(0.3, _ndc.copy(spot.center).applyMatrix4(this.cockpit.root.matrixWorld).distanceTo(cam.position));
    else {
      // 仪表板这个平面：顶边到下沿、左右两边之内
      _ndc.set(mx, -my, 0.5).unproject(cam);
      _rayD.copy(_ndc).sub(cam.position).normalize();
      _rootInv.copy(this.cockpit.root.matrixWorld).invert();
      _rayD.transformDirection(_rootInv);
      _rayO.copy(cam.position).applyMatrix4(_rootInv);
      const t = (PANEL_POINT.clone().sub(_rayO).dot(PANEL_NORMAL)) / _rayD.dot(PANEL_NORMAL);
      const down = _rayD.y;
      if (t > 0.2 && t < 1.6) {
        const p = _rayO.addScaledVector(_rayD, t);
        if (Math.abs(p.x) < 0.56 && p.y < 0.14 && p.y > -0.42) want = t;
      }
      // 低头看腿、看手和地板：焦点在舱里
      if (want > 100 && down < -0.42) want = 0.75;
    }
    const k = 1 - Math.exp(-dt * 9);
    const d0 = 1 / (DOF.focus.value as number);
    DOF.focus.value = 1 / (d0 + (1 / want - d0) * k);
  }

  /** 超仿真要用的身体：第一次用时才下载模型。
   *  【目前没有地方调用】2026-11-08 人物模型先全部撤下，pilot.glb 已删除，等人物模型回来时再接上 */
  ensurePilot(): Promise<void> {
    if (!this.pilot) {
      this.pilot = new PilotBody((m) => this.cockpit.bodyMaterial(m));
      this.cockpit.root.add(this.pilot.root);
    }
    return this.pilot.ready;
  }

  /** 鼠标（画面坐标 -1..1，y 向下）指着座舱里的哪个控件 */
  pickControl(mx: number, my: number): Spot | null {
    const c = this.cockpit.controls;
    if (!c || this.rig.mode !== 'cockpit') return null;
    const cam = this.rig.camera;
    _rayO.setFromMatrixPosition(cam.matrixWorld);
    _ndc.set(mx, -my, 0.5).unproject(cam);
    _rayD.copy(_ndc).sub(_rayO).normalize();
    _rootInv.copy(this.cockpit.root.matrixWorld).invert();
    _rayO.applyMatrix4(_rootInv);
    _rayD.transformDirection(_rootInv);
    return c.pick(_rayO, _rayD);
  }

  drawInstruments(t: number, d: InstrumentData): void {
    // 在外面看的时候看不到仪表，不用画
    if (this.rig.mode === 'cockpit') this.cockpit.drawInstruments(t, d);
  }

  /** 投影世界坐标到屏幕（像素），在相机后方时返回 null。 */
  project(p: THREE.Vector3, out: { x: number; y: number; behind: boolean }): { x: number; y: number; behind: boolean } {
    const cam = this.rig.camera;
    const v = _project.copy(p).applyMatrix4(cam.matrixWorldInverse);
    out.behind = v.z > 0;
    v.applyMatrix4(cam.projectionMatrix);
    const c = this.renderer.domElement;
    out.x = (v.x * 0.5 + 0.5) * c.clientWidth;
    out.y = (-v.y * 0.5 + 0.5) * c.clientHeight;
    if (out.behind) {
      out.x = c.clientWidth - out.x;
      out.y = c.clientHeight - out.y;
    }
    return out;
  }

  info(): string {
    const i = this.renderer.info;
    return `${this.gpuInfo().backend} · draw ${this.frameStats.calls} · tris ${(this.frameStats.tris / 1000).toFixed(0)}k · geo ${i.memory.geometries} · tex ${i.memory.textures}`;
  }

  dispose(): void {
    this.unload();
    this.heli.dispose();
    this.pilot?.dispose();
    this.pilot = null;
    this.cockpit.dispose();
    this.rain.dispose();
    this.snow?.dispose();
    this.bolt?.dispose();
    this.eye.dispose();
    this.post?.dispose();
    disposeSharedPass();
    disposeGi();
    this.sun.dispose();
    this.pmrem?.dispose();
    // Renderer.dispose() is asynchronous and can reject if initialization itself
    // failed. Observe that cleanup failure rather than creating an unhandled one.
    void Promise.resolve(this.renderer.dispose()).catch((error) => console.warn('渲染器资源释放失败：', error));
  }
}
