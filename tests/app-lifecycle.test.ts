import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const constructed = vi.hoisted(() => ({ views: [] as any[], huds: [] as any[], failResize: false }));

vi.mock('../src/render/worldView', () => ({ WorldView: class {
  constructor() { constructed.views.push(this); }
  onThunder = null;
  rig = { mode: 'cockpit', setMode: vi.fn() };
  setTimeOfDay = vi.fn();
  prefetch = vi.fn();
  unload = vi.fn();
  gpuInfo = () => ({ backend: 'WebGPU', name: 'test' });
  render = vi.fn();
  drawInstruments = vi.fn();
  resize = vi.fn();
  dispose = vi.fn();
  applySettings = vi.fn();
  load = vi.fn();
  init = vi.fn();
  frames = 0;
  setWarm = vi.fn();
  parallelCompile = vi.fn();
  gpuIdle = vi.fn();
} }));
vi.mock('../src/ui/hud', () => ({ Hud: class {
  constructor() { constructed.huds.push(this); }
  setOpacity = vi.fn();
  setHint = vi.fn();
  toast = vi.fn();
  resize = vi.fn(() => { if (constructed.failResize) throw new Error('HUD resize failed'); });
  show = vi.fn();
  update = vi.fn();
  dispose = vi.fn();
} }));
vi.mock('../src/ui/menus', () => ({ UI: class {
  hasModal = false;
  main = vi.fn();
  loading = vi.fn();
  loadingFailure = vi.fn();
  pause = vi.fn();
  clear = vi.fn();
  clickToStart = vi.fn();
  dispose = vi.fn();
  compatError = vi.fn();
  gpuLost = vi.fn();
  saveChanged = vi.fn();
  settings = vi.fn();
} }));
vi.mock('../src/ui/replayPanel', () => ({ ReplayPanel: class {
  update = vi.fn();
  show = vi.fn();
  toggle = vi.fn();
  dispose = vi.fn();
} }));
vi.mock('../src/world/worldgen', () => ({ generateWorld: vi.fn() }));

import { App, autoQualityStep, defaultQuality, gpuWarning } from '../src/game/app';
import { browserOf } from '../src/game/version';
import { SAVE_KEY, SaveStore } from '../src/game/save';
import { TRAINING } from '../src/maps/training';
import { getMap } from '../src/maps/index';
import { FLIGHTS_KEY, FLIGHT_FORMAT, mapSig } from '../src/game/flightSave';
import { GameSession, newBody } from '../src/sim/session';
import { generateWorld } from '../src/world/worldgen';

class Element extends EventTarget {
  className = '';
  style = {};
  classList = { add: vi.fn(), remove: vi.fn(), toggle: vi.fn() };
  appendChild = vi.fn();
  remove = vi.fn();
  setAttribute = vi.fn();
  innerHTML = '';
}

describe('运行与加载恢复', () => {
  let app: App;
  let win: EventTarget;
  beforeEach(() => {
    constructed.failResize = false;
    constructed.views.length = constructed.huds.length = 0;
    win = Object.assign(new EventTarget(), { localStorage: null });
    vi.stubGlobal('window', win);
    vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false, createElement: () => new Element(), pointerLockElement: null }));
    vi.stubGlobal('requestAnimationFrame', vi.fn().mockReturnValue(17));
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    app = new App(new Element() as unknown as HTMLElement);
  });
  afterEach(() => { app.dispose(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('最低画质继续降低分辨率、不预热，长时间极低帧率也能触发，最低保留 50%', () => {
    const a = app as any;
    app.state = 'playing';
    app.session = { state: 'running', dispose: vi.fn() } as unknown as GameSession;
    app.settings.quality = 'low';
    app.settings.rayTracing = false;
    a.fps = 2; a.frameMax = 0.6;
    for (let i = 0; i < 8; i++) a.watchFrameRate();
    expect(app.settings.renderScale).toBe(0.8);
    expect(a.pendingQuality).toBeNull();
    expect(app.view.parallelCompile).not.toHaveBeenCalled();
    expect(app.view.applySettings).toHaveBeenCalledWith(expect.objectContaining({ renderScale: 0.8 }));
    for (let i = 0; i < 80; i++) a.watchFrameRate();
    expect(app.settings.renderScale).toBe(0.5);
    expect(app.view.applySettings).toHaveBeenCalledTimes(3);
  });

  it.each(['manual', 'rewarming', 'replay'])('不会在 %s 状态自动改画质', (mode) => {
    const a = app as any;
    app.state = 'playing';
    app.session = { state: 'running', dispose: vi.fn() } as unknown as GameSession;
    app.settings.quality = 'low';
    if (mode === 'manual') app.settings.autoQuality = false;
    if (mode === 'rewarming') a.rewarming = true;
    if (mode === 'replay') a.replay = {};
    a.fps = 12; a.frameMax = 0.1;
    for (let i = 0; i < 40; i++) a.watchFrameRate();
    expect(app.settings.renderScale).toBe(1);
    expect(a.pendingQuality).toBeNull();
    a.replay = null; a.rewarming = false;
  });

  it('后台 RAF 不绘图、不更新音频，返回时清除后台经过时间', () => {
    const a = app as any;
    const audio = vi.spyOn(app.audio, 'update');
    Object.assign(document, { hidden: true });
    a.frames = 20; a.fpsT = 2; a.lowFps = 7;
    a.tick(30000);
    expect(app.view.render).not.toHaveBeenCalled();
    expect(audio).not.toHaveBeenCalled();
    expect(a.last).toBe(30000);
    expect(a.frames + a.fpsT + a.lowFps).toBe(0);
    vi.spyOn(performance, 'now').mockReturnValue(60000);
    Object.assign(document, { hidden: false });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(a.last).toBe(60000);
  });

  it('暂停菜单在 120 Hz 屏幕上最多绘制 30 次，预热时恢复逐帧处理', () => {
    const a = app as any;
    app.state = 'paused';
    app.session = { state: 'complete', dispose: vi.fn() } as unknown as GameSession;
    a.instrumentData = vi.fn();
    a.audioState = vi.fn().mockReturnValue({ paused: true });
    a.last = 0;
    for (let i = 1; i <= 120; i++) a.tick(i * 1000 / 120);
    expect(app.view.render).toHaveBeenCalledTimes(30);
    a.rewarming = true;
    a.tick(1000 + 1000 / 120);
    expect(app.view.render).toHaveBeenCalledTimes(31);
    a.rewarming = false;
  });

  it('构造中途失败也释放已经创建的画面与 HUD，不遗留画布', () => {
    const canvas = new Element();
    vi.spyOn(document, 'createElement')
      .mockReturnValueOnce(canvas as unknown as HTMLCanvasElement)
      .mockImplementationOnce(() => { throw new Error('DOM unavailable'); });
    expect(() => new App(new Element() as unknown as HTMLElement)).toThrow('DOM unavailable');
    expect(constructed.views.at(-1).dispose).toHaveBeenCalledOnce();
    expect(constructed.huds.at(-1).dispose).toHaveBeenCalledOnce();
    expect(canvas.remove).toHaveBeenCalledOnce();
  });

  it('构造末尾失败会移除已经注册的输入与窗口回调', () => {
    const add = vi.spyOn(win, 'addEventListener');
    const remove = vi.spyOn(win, 'removeEventListener');
    constructed.failResize = true;
    expect(() => new App(new Element() as unknown as HTMLElement)).toThrow('HUD resize failed');
    constructed.failResize = false;
    const view = constructed.views.at(-1);
    win.dispatchEvent(new Event('resize'));
    expect(view.resize).not.toHaveBeenCalled();
    const capture = add.mock.calls.find(([type, , options]) => type === 'keydown' && (options as AddEventListenerOptions)?.capture);
    expect(capture).toBeDefined();
    expect(remove.mock.calls.some(([type, fn]) => type === 'keydown' && fn === capture![1])).toBe(true);
    expect(view.dispose).toHaveBeenCalledOnce();
  });

  it('改画质时盖上“正在应用画面设置”，在下面并行预热，编完撤掉；别的设置不用', async () => {
    app.state = 'paused';
    const view = app.view as any;
    let finish!: () => void;
    const compile = Object.assign(vi.fn(() => new Promise<void>((resolve) => { finish = resolve; })), { cancel: vi.fn() });
    view.parallelCompile.mockReturnValue(compile);
    view.gpuIdle.mockResolvedValue(undefined);
    const veils: Element[] = [];
    vi.mocked((app as any).root.appendChild).mockImplementation((el: Element) => { veils.push(el); return el; });
    app.applySettings({ ...app.settings, volMaster: 0.3 });
    expect(view.parallelCompile).not.toHaveBeenCalled();
    app.applySettings({ ...app.settings, quality: app.settings.quality === 'low' ? 'high' : 'low' });
    expect((app as any).rewarming).toBe(true);
    expect(view.setWarm).toHaveBeenCalledWith(true);
    expect(veils.map((v) => v.className)).toEqual(['screen center applying']);
    // 盖着的时候又改了一次：编完再来一轮，不另开
    app.applySettings({ ...app.settings, rayTracing: !app.settings.rayTracing });
    expect(view.parallelCompile).toHaveBeenCalledOnce();
    finish();
    await vi.waitFor(() => expect(view.parallelCompile).toHaveBeenCalledTimes(2));
    // 编完以后还要再画几帧（每次去看都过了一帧）
    let n = 0;
    Object.defineProperty(view, 'frames', { get: () => ++n, configurable: true });
    finish();
    await vi.waitFor(() => expect((app as any).rewarming).toBe(false));
    expect(compile.cancel).toHaveBeenCalledTimes(2);
    expect(view.setWarm).toHaveBeenLastCalledWith(false);
    expect(veils[0].remove).toHaveBeenCalledOnce();
  });

  it('加载中、主菜单第一次预热时改画质不另开预热（那边自己会编）', () => {
    const view = app.view as any;
    app.state = 'loading';
    app.applySettings({ ...app.settings, quality: app.settings.quality === 'low' ? 'high' : 'low' });
    app.state = 'menu';
    (app as any).menuWarm = { cancel: vi.fn() };
    app.applySettings({ ...app.settings, quality: app.settings.quality === 'low' ? 'high' : 'low' });
    expect(view.parallelCompile).not.toHaveBeenCalled();
    expect((app as any).rewarming).toBe(false);
  });

  it('操作提示开关立即生效，重新改键显示真实按键，暂停时收起', () => {
    app.state = 'ready';
    app.session = { restoreOptions: () => [], dispose: vi.fn() } as unknown as GameSession;
    vi.spyOn(app.input, 'requestLock').mockImplementation(() => undefined);
    vi.spyOn(app as any, 'audioState').mockReturnValue({ paused: true });
    app.beginFlight();
    expect(app.hud.setHint).toHaveBeenLastCalledWith(expect.stringContaining('悬停'));
    app.applySettings({ ...app.settings, hints: false });
    expect(app.hud.setHint).toHaveBeenLastCalledWith('');
    const settings = structuredClone(app.settings);
    settings.hints = true;
    settings.bindings.hover = ['KeyL'];
    app.applySettings(settings);
    expect(app.hud.setHint).toHaveBeenLastCalledWith(expect.stringContaining('<kbd>L</kbd>'));
    app.pause();
    expect(app.hud.setHint).toHaveBeenLastCalledWith('');
    app.resume();
    expect(app.hud.setHint).toHaveBeenLastCalledWith(expect.stringContaining('<kbd>L</kbd>'));
  });

  it.each([true, false])('起飞页尊重操作提示开关 %s，同时保留任务说明', async (hints) => {
    app.settings.hints = hints;
    app.world = { map: TRAINING } as never;
    vi.spyOn(app as any, 'warmUp').mockResolvedValue(undefined);
    vi.spyOn(GameSession, 'create').mockResolvedValue({
      step: vi.fn(), drainEvents: () => [], dispose: vi.fn(),
      mission: { current: () => ({ def: { title: '到达训练坪' } }) },
    } as unknown as GameSession);
    await app.startRun({ map: TRAINING, weather: 'clear', assist: 'novice', tutorial: false });
    expect(app.state).toBe('ready');
    const description = vi.mocked(app.ui.clickToStart).mock.calls[0][1];
    expect(description).toContain('到达训练坪');
    expect(description.includes('<kbd>')).toBe(hints);
  });


  it('读档后等待玩家开始，不多推进一帧物理或休闲回血', async () => {
    app.world = { map: TRAINING } as never;
    vi.spyOn(app as any, 'warmUp').mockResolvedValue(undefined);
    const session = {
      t: 0, damage: { durability: 100 },
      step: vi.fn(() => { session.t += 1 / 60; session.damage.durability += 4 / 60; }),
      restoreState: vi.fn(() => { session.t = 12.5; session.damage.durability = 64; return true; }),
      drainEvents: () => [], dispose: vi.fn(),
      mission: { current: () => ({ def: { title: '继续训练' } }) },
    };
    vi.spyOn(GameSession, 'create').mockResolvedValue(session as unknown as GameSession);
    await app.startRun({
      map: TRAINING, weather: 'clear', assist: 'standard', free: true, tutorial: false,
      resume: { sig: mapSig(TRAINING), run: { free: true }, state: {}, info: { step: 0, total: 2, durability: 64 } } as never,
    });
    expect(app.state).toBe('ready');
    expect(session.t).toBe(12.5);
    expect(session.damage.durability).toBe(64);
    expect(session.restoreState).toHaveBeenCalledOnce();
  });


  it('导出时当前飞行写入失败，明确返回已有存档备份而非当前完整状态', () => {
    vi.useFakeTimers();
    vi.spyOn(app as any, 'saveBlock').mockReturnValue(null);
    vi.spyOn(app as any, 'autoSaveFlight').mockReturnValue(false);
    vi.spyOn(app.save, 'exportText').mockReturnValue(JSON.stringify({ version: 5, settings: {}, flights: { format: 1, slots: {} } }));
    const click = vi.fn();
    vi.spyOn(document, 'createElement').mockReturnValue({ click } as unknown as HTMLAnchorElement);
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:backup-test');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    expect((app as any).exportSave()).toBe('saved-only');
    expect(click).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(2000);
    expect(revoke).toHaveBeenCalledWith('blob:backup-test');
  });

  it('回放放完飞机回到暂停时的地方，转速、镜头都还原，物理接着走', () => {
    const body = newBody();
    body.pos.set(100, 50, 0);
    body.vel.set(30, 0, 0);
    const tel = { rotorRpm: 1, thrust: 20000, airspeed: 30 };
    const s = { body, prev: newBody(), flight: { telemetry: tel }, gear: { weightOnSkids: 0 }, dispose: vi.fn(), restoreOptions: () => [] };
    const a = app as any;
    const tape = a.tape;
    for (let i = 0; i < 1200; i++) {
      body.pos.x += 0.5;
      a.recordTape(s, 1 / 60);
    }
    tel.rotorRpm = 0.42;
    const end = body.pos.x;
    a.session = s;
    a.state = 'paused';
    a.view.setDof = vi.fn();
    a.view.rig.mode = 'chase';
    a.view.rig.nextShot = vi.fn();
    const done = vi.fn();
    expect(tape.seconds).toBeGreaterThan(19);
    a.openReplay(done);
    expect(a.view.rig.setMode).toHaveBeenLastCalledWith('cinema');
    expect(a.replayDt(0.1)).toBeCloseTo(0.1);
    a.stepReplay(s, 3);
    expect(s.body.pos.x).toBeLessThan(end - 300);
    expect(s.prev.pos.x).toBe(s.body.pos.x);
    expect(tel.rotorRpm).toBe(1);
    a.onEdge('view');
    expect(a.view.rig.nextShot).toHaveBeenCalledOnce();
    a.stepReplay(s, 30);
    expect(a.replay.t).toBe(0);
    a.onEdge('pause');
    expect(a.replay).toBeNull();
    expect(done).toHaveBeenCalledOnce();
    expect(s.body.pos.x).toBe(end);
    expect(s.prev.pos.x).toBe(end);
    expect(tel.rotorRpm).toBe(0.42);
    expect(a.view.rig.setMode).toHaveBeenLastCalledWith('chase');
    a.session = null;
  });

  it('录得太短不放回放', () => {
    const a = app as any;
    a.session = { body: newBody(), prev: newBody(), flight: { telemetry: {} }, dispose: vi.fn() };
    a.openReplay(vi.fn());
    expect(a.replay).toBeNull();
    a.session = null;
  });

  it('验收实例可注入独立存储，完全不接触玩家浏览器存档', () => {
    const browserStore = { getItem: vi.fn(), setItem: vi.fn() };
    Object.assign(win, { localStorage: browserStore });
    const memory = new Map<string, string>([[SAVE_KEY, JSON.stringify({ version: 2, settings: { fov: 79, volMaster: 0 } })]]);
    app.dispose();
    app = new App(new Element() as unknown as HTMLElement, {
      getItem: (key) => memory.get(key) ?? null,
      setItem: (key, value) => { memory.set(key, value); },
    });
    expect(app.settings.fov).toBe(79);
    expect(app.settings.volMaster).toBe(0);
    app.settings.fov = 82;
    app.save.save();
    expect(JSON.parse(memory.get(SAVE_KEY)!).settings.fov).toBe(82);
    expect(browserStore.getItem).not.toHaveBeenCalled();
    expect(browserStore.setItem).not.toHaveBeenCalled();
  });

  it('无鼠标锁定的拖动模式切换窗口也会暂停（焦点 0.3 秒没回来）', () => {
    vi.useFakeTimers();
    try {
      app.state = 'playing';
      app.session = { restoreOptions: () => [], dispose: vi.fn() } as unknown as GameSession;
      vi.spyOn(app as any, 'audioState').mockReturnValue({ paused: true });
      win.dispatchEvent(new Event('blur'));
      expect(app.state).toBe('playing');
      vi.advanceTimersByTime(300);
      expect(app.state).toBe('paused');
      expect(app.input.active).toBe(false);
      expect(app.ui.pause).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  // Linux 玩家反馈“时不时卡一下”：自动降画质要重新编译着色器，WebGL2 上画面停好几秒；
  // 停的那几秒原来又被算成帧率低，接着再降、再停，一路降到最低
  it('自动降画质：先提示、下一帧才换；停顿的那一秒不算；换完 12 秒内不再降；差得多一次降两档', () => {
    const internals = app as any;
    app.state = 'playing';
    app.session = { state: 'running', restoreOptions: () => [], dispose: vi.fn() } as unknown as GameSession;
    app.settings.autoQuality = true;
    app.settings.quality = 'ultra';
    app.settings.rayTracing = true;
    const second = (fps: number, longest = 1 / fps) => {
      internals.fps = fps;
      internals.frameMax = longest;
      internals.watchFrameRate();
      internals.frameMax = 0;
    };
    for (let i = 0; i < 7; i++) second(25);
    second(25, 2.4);
    expect(internals.pendingQuality).toBeNull();
    second(25);
    expect(internals.pendingQuality).toEqual({ quality: 'ultra', rayTracing: false });
    expect(app.hud.toast).toHaveBeenLastCalledWith(expect.stringContaining('换的时候会停一下'), 'info', 6000);
    expect(app.settings.rayTracing).toBe(true);
    const applied = vi.mocked(app.view.applySettings).mock.calls.length;
    internals.applyAutoQuality();
    expect(app.settings.rayTracing).toBe(false);
    expect(vi.mocked(app.view.applySettings).mock.calls.length).toBe(applied + 1);
    for (let i = 0; i < 12; i++) second(4, 3);
    for (let i = 0; i < 7; i++) second(12);
    expect(internals.pendingQuality).toBeNull();
    second(12);
    expect(internals.pendingQuality).toEqual({ quality: 'medium', rayTracing: false });
  });

  // X11 上窗口管理器偶尔让窗口失焦一下又马上还回来：不该弹出暂停菜单
  it('失焦一下焦点马上回来，不暂停', () => {
    vi.useFakeTimers();
    try {
      app.state = 'playing';
      app.session = { restoreOptions: () => [], dispose: vi.fn() } as unknown as GameSession;
      vi.spyOn(app as any, 'audioState').mockReturnValue({ paused: true });
      (document as unknown as { hasFocus: () => boolean }).hasFocus = () => true;
      win.dispatchEvent(new Event('blur'));
      vi.advanceTimersByTime(300);
      expect(app.state).toBe('playing');
      expect(app.ui.pause).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['failTimer', 'completeTimer'])('暂停冻结 %s，继续飞行后再显示结果', (timer) => {
    app.state = 'paused';
    app.session = { state: timer === 'failTimer' ? 'crashed' : 'complete', dispose: vi.fn() } as unknown as GameSession;
    const internals = app as any;
    internals[timer] = 0.08;
    internals.instrumentData = vi.fn();
    internals.audioState = vi.fn().mockReturnValue({ paused: true });
    internals.showFailure = vi.fn();
    internals.showResult = vi.fn();
    internals.frame(100);
    expect(internals[timer]).toBe(0.08);
    expect(internals.showFailure).not.toHaveBeenCalled();
    expect(internals.showResult).not.toHaveBeenCalled();
    app.state = 'playing';
    internals.frame(200);
    expect(timer === 'failTimer' ? internals.showFailure : internals.showResult).toHaveBeenCalledOnce();
  });

  it('重复启动只加载一次，失败后返回菜单且可再次尝试', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let reject!: (error: Error) => void;
    vi.mocked(generateWorld).mockReset().mockReturnValueOnce(new Promise((_resolve, fail) => { reject = fail; }));
    const cfg = { map: TRAINING, weather: 'clear', assist: 'novice' as const, tutorial: true };
    const first = app.startRun(cfg);
    await app.startRun(cfg);
    expect(generateWorld).toHaveBeenCalledOnce();
    reject(new Error('texture unavailable'));
    await first;
    expect(app.state).toBe('menu');
    expect(app.session).toBeNull();
    expect(app.world).toBeNull();
    expect(app.ui.main).toHaveBeenCalledOnce();
    expect(app.ui.loadingFailure).toHaveBeenCalledOnce();
    expect(vi.mocked(app.ui.main).mock.lastCall?.[0].warning).toContain('生成地形');
    vi.mocked(generateWorld).mockRejectedValueOnce(new Error('offline'));
    await app.startRun(cfg);
    expect(generateWorld).toHaveBeenCalledTimes(2);
    expect(app.state).toBe('menu');
  });

  it('WebGL2 首次打开菜单不生成隐藏的训练场；只有选择飞行时才进入场景加载', async () => {
    vi.stubGlobal('location', { search: '' });
    (app.view as any).gpuInfo = () => ({ name: 'test', backend: 'WebGL2' });
    vi.mocked(generateWorld).mockClear();
    await app.start();
    expect(app.state).toBe('menu');
    expect(app.ui.main).toHaveBeenCalledOnce();
    expect(generateWorld).not.toHaveBeenCalled();
    expect(app.view.load).not.toHaveBeenCalled();
    expect(app.view.parallelCompile).not.toHaveBeenCalled();
    expect((app as any).menuStill).toBe(true);
  });

  it('桌面动态菜单背景失联后自动改为静态主页，仍能选择地图', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('location', { search: '' });
    vi.spyOn(app as any, 'preferStillMenu').mockReturnValue(false);
    vi.mocked(generateWorld).mockImplementationOnce((_m, _mesh, _step, opts) =>
      new Promise((_r, reject) => opts!.signal!.addEventListener('abort', () => reject(new Error('cancelled')))));
    const pending = app.start();
    await vi.advanceTimersByTimeAsync(30000);
    await pending;
    expect(app.state).toBe('menu');
    expect(app.ui.main).toHaveBeenCalledOnce();
    expect(app.view.load).not.toHaveBeenCalled();
    expect(app.ui.loadingFailure).not.toHaveBeenCalled();
    expect((app as any).menuStill).toBe(true);
  });

  it('程序地图的模型没有回音时可重试；连续有场景进展不会误判超时', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(generateWorld).mockResolvedValueOnce({ map: TRAINING } as never);
    vi.mocked(app.view.load).mockImplementationOnce((_w, _p, _assets, signal) =>
      new Promise((_r, reject) => signal!.addEventListener('abort', () => reject(new Error('cancelled')))));
    const pending = app.startRun({ map: TRAINING, weather: 'clear', assist: 'novice', tutorial: true });
    await vi.advanceTimersByTimeAsync(170000);
    const stage = vi.mocked(app.view.load).mock.lastCall![1]!;
    stage(0.92, '加载直升机模型');
    await vi.advanceTimersByTimeAsync(179999);
    expect(app.state).toBe('loading');
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(app.state).toBe('menu');
    expect(vi.mocked(app.ui.main).mock.lastCall![0].warning).toContain('加载直升机模型');
    expect(app.ui.loadingFailure).toHaveBeenCalledOnce();
  });

  it('取消地图后抑制迟到的进度和场景，并能开始另一张图', async () => {
    let finish!: (v: never) => void;
    vi.mocked(generateWorld).mockReset().mockReturnValueOnce(new Promise(r => { finish = r; }));
    const cfg = { map: TRAINING, weather: 'clear', assist: 'novice' as const, tutorial: false };
    const pending = app.startRun(cfg);
    const stale = vi.mocked(generateWorld).mock.calls[0][2]!;
    const signal = vi.mocked(generateWorld).mock.calls[0][3]!.signal!;
    const cancel = vi.mocked(app.ui.loading).mock.lastCall?.[3];
    expect(cancel).toEqual(expect.any(Function));
    // The same cancel path is reachable from the loading button and Esc / P.
    (app as any).onEdge('pause');
    expect(signal.aborted).toBe(true);
    finish({ map: TRAINING } as never);
    await pending;
    expect(app.state).toBe('menu');
    expect(app.view.load).not.toHaveBeenCalled();
    expect(app.ui.loadingFailure).not.toHaveBeenCalled();
    const calls = vi.mocked(app.ui.loading).mock.calls.length;
    stale(0.8, 'late progress');
    expect(app.ui.loading).toHaveBeenCalledTimes(calls);

    let stop!: (v: never) => void;
    vi.mocked(generateWorld).mockReturnValueOnce(new Promise(r => { stop = r; }));
    const second = app.startRun({ ...cfg, map: getMap('japan') });
    cancel?.(); // a stale DOM callback cannot cancel the newer map
    expect(vi.mocked(generateWorld).mock.lastCall![3]!.signal!.aborted).toBe(false);
    (app as any).cancelRun();
    stop({ map: getMap('japan') } as never);
    await second;
  });

  it('初始化物理超时保留读档的重试参数，迟到的物理世界只释放一次', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    app.world = { map: TRAINING } as never;
    let finish!: (v: GameSession) => void;
    vi.spyOn(GameSession, 'create').mockReturnValueOnce(new Promise(r => { finish = r; }));
    const cfg = { map: TRAINING, weather: 'clear', assist: 'novice' as const, tutorial: false, resume: { savedAt: 123 } as never };
    const pending = app.startRun(cfg);
    await vi.advanceTimersByTimeAsync(60000);
    await pending;
    expect(app.state).toBe('menu');
    expect(vi.mocked(app.ui.main).mock.lastCall![0].warning).toContain('初始化物理');
    const late = { dispose: vi.fn() } as unknown as GameSession;
    finish(late);
    await Promise.resolve();
    expect(late.dispose).toHaveBeenCalledOnce();
    const retry = vi.spyOn(app, 'startRun').mockResolvedValue(undefined);
    vi.mocked(app.ui.main).mock.lastCall![1].retryLow?.();
    expect(retry).toHaveBeenCalledWith(expect.objectContaining({ resume: { savedAt: 123 } }), true);
  });

  it('销毁停止帧循环和全局事件，且每项资源只释放一次', () => {
    const session = { dispose: vi.fn() };
    app.session = session as unknown as GameSession;
    const internals = app as any;
    internals.tick = vi.fn();
    internals.frame(10);
    const resizeCount = vi.mocked(app.view.resize).mock.calls.length;
    app.dispose();
    app.dispose();
    win.dispatchEvent(new Event('resize'));
    win.dispatchEvent(new Event('blur'));
    internals.frame(20);
    expect(cancelAnimationFrame).toHaveBeenCalledWith(17);
    expect(internals.tick).toHaveBeenCalledOnce();
    expect(app.view.resize).toHaveBeenCalledTimes(resizeCount);
    expect(app.view.dispose).toHaveBeenCalledOnce();
    expect(session.dispose).toHaveBeenCalledOnce();
    expect(app.hud.dispose).toHaveBeenCalledOnce();
    expect(app.ui.dispose).toHaveBeenCalledOnce();
    expect(app.state).toBe('disposed');
  });

  it('地图生成期间销毁不会让晚到结果复活，渲染器等构建收尾后释放', async () => {
    let finish!: (value: never) => void;
    vi.mocked(generateWorld).mockReset().mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const pending = app.startRun({ map: TRAINING, weather: 'clear', assist: 'novice', tutorial: false });
    app.dispose();
    expect(app.view.dispose).not.toHaveBeenCalled();
    finish({ map: TRAINING } as never);
    await pending;
    expect(app.view.load).not.toHaveBeenCalled();
    expect(app.view.dispose).toHaveBeenCalledOnce();
    expect(app.ui.main).not.toHaveBeenCalled();
    expect(app.session).toBeNull();
    expect(app.world).toBeNull();
  });

  it('重复 start 共用初始化，销毁后不再启动第二个帧循环', async () => {
    let finish!: () => void;
    vi.mocked(app.view.init).mockReturnValue(new Promise<void>((resolve) => { finish = resolve; }));
    const a = app.start();
    const b = app.start();
    expect(a).toBe(b);
    expect(app.view.init).toHaveBeenCalledOnce();
    const check = expect(a).rejects.toThrow('已停止');
    app.dispose();
    finish();
    await check;
    expect(requestAnimationFrame).not.toHaveBeenCalled();
    expect(app.view.dispose).toHaveBeenCalledOnce();
  });

  it('地图视觉资源仍在构建时，销毁等待当前加载收尾而不继续创建物理世界', async () => {
    const world = { map: TRAINING } as never;
    vi.mocked(generateWorld).mockReset().mockResolvedValue(world);
    let finish!: () => void;
    vi.mocked(app.view.load).mockReturnValue(new Promise<void>((resolve) => { finish = resolve; }));
    const create = vi.spyOn(GameSession, 'create');
    const pending = app.startRun({ map: TRAINING, weather: 'clear', assist: 'novice', tutorial: false });
    await Promise.resolve();
    expect(app.view.load).toHaveBeenCalledOnce();
    app.dispose();
    expect(app.view.dispose).not.toHaveBeenCalled();
    finish();
    await pending;
    expect(create).not.toHaveBeenCalled();
    expect(app.view.dispose).toHaveBeenCalledOnce();
    expect(app.world).toBeNull();
  });

  it('物理世界晚到时立即释放，不复活已停止的游戏', async () => {
    app.world = { map: TRAINING } as never;
    let finish!: (session: GameSession) => void;
    vi.spyOn(GameSession, 'create').mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const pending = app.startRun({ map: TRAINING, weather: 'clear', assist: 'novice', tutorial: false });
    app.dispose();
    const lateSession = { dispose: vi.fn() } as unknown as GameSession;
    finish(lateSession);
    await pending;
    expect(lateSession.dispose).toHaveBeenCalledOnce();
    expect(app.session).toBeNull();
    expect(app.state).toBe('disposed');
    expect(app.view.dispose).toHaveBeenCalledOnce();
  });

  it('绘制异常只报告一次，停止仿真和后续帧', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const internals = app as any;
    internals.tick = vi.fn(() => { throw new Error('device lost'); });
    internals.frame(10);
    internals.frame(20);
    expect(internals.tick).toHaveBeenCalledOnce();
    expect(console.error).toHaveBeenCalledOnce();
    expect(app.state).toBe('disposed');
    expect(app.view.dispose).toHaveBeenCalledOnce();
  });

  it('预热无帧进展会失败，并恢复编译钩子与预热状态', async () => {
    vi.useFakeTimers();
    const compile = Object.assign(vi.fn().mockResolvedValue(undefined), { cancel: vi.fn() });
    vi.mocked(app.view.parallelCompile).mockReturnValue(compile);
    const pending = (app as any).warmUp();
    const check = expect(pending).rejects.toThrow('无进展');
    await vi.advanceTimersByTimeAsync(60030);
    await check;
    expect(compile.cancel).toHaveBeenCalledOnce();
    expect(app.view.setWarm).toHaveBeenLastCalledWith(false);
  });

  it('场景准备期间首次绘制报错：停止旧绘制并允许同图重试，不销毁整个游戏', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(app as any, 'loadRun').mockImplementation(async (...args: unknown[]) => {
      const signal = args[1] as AbortSignal;
      app.state = 'ready';
      (app as any).showLoading('提交首批画面', 0.99, TRAINING);
      await new Promise<void>((_ok, fail) => signal.addEventListener('abort', () => fail(new Error('cancelled')), { once: true }));
    });
    const pending = app.startRun({ map: TRAINING, weather: 'clear', assist: 'standard', tutorial: true });
    const tick = vi.spyOn(app as any, 'tick').mockImplementation(() => { throw new Error('render pipeline unavailable'); });
    (app as any).frame(0);
    (app as any).frame(1);
    await pending;
    expect(tick).toHaveBeenCalledOnce();
    expect(app.state).toBe('menu');
    expect(app.ui.loadingFailure).toHaveBeenCalledWith(expect.any(String), 'render pipeline unavailable');
    expect(app.view.unload).toHaveBeenCalledOnce();
    expect(app.view.dispose).not.toHaveBeenCalled();
    expect(vi.mocked(app.ui.main).mock.lastCall?.[1].retry).toEqual(expect.any(Function));
  });

  it('WebGPU 编不好着色器：主菜单给“改用 WebGL2 重试”，点了带上 backend=webgl 重新打开', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    app.settings.quality = 'low';
    app.settings.rayTracing = false;
    const failure = Object.assign(new Error('着色器编译失败：Async render pipeline creation failed (Sky): Internal error'), { name: 'ShaderCompileError' });
    vi.spyOn(app as any, 'loadRun').mockRejectedValueOnce(failure);
    await app.startRun({ map: TRAINING, weather: 'clear', assist: 'novice', tutorial: true });
    const [opts, on] = vi.mocked(app.ui.main).mock.lastCall!;
    expect(app.ui.loadingFailure).toHaveBeenCalledWith(expect.any(String), failure.message);
    expect(on.retry).toEqual(expect.any(Function));
    expect(on.retryLow).toBeUndefined(); // 已经是低画质
    expect(on.retryGl).toEqual(expect.any(Function));
    expect(opts.warning).toContain('WebGL2');
    const assign = vi.fn();
    vi.stubGlobal('location', { href: 'https://example.test/rotor-trails/?lang=ja', assign });
    on.retryGl!();
    expect(assign).toHaveBeenCalledWith('https://example.test/rotor-trails/?lang=ja&backend=webgl');
  });

  it('别的加载失败、已经在 WebGL2 上：不给改用 WebGL2，重新加载时收起', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const run = vi.spyOn(app as any, 'loadRun');
    run.mockRejectedValueOnce(new Error('models/cockpit.glb: HTTP 404'));
    await app.startRun({ map: TRAINING, weather: 'clear', assist: 'novice', tutorial: true });
    expect(vi.mocked(app.ui.main).mock.lastCall![1].retryGl).toBeUndefined();
    (app.view as any).gpuInfo = () => ({ backend: 'WebGL2', name: 'test' });
    run.mockRejectedValueOnce(Object.assign(new Error('着色器编译失败'), { name: 'ShaderCompileError' }));
    await app.startRun({ map: TRAINING, weather: 'clear', assist: 'novice', tutorial: true });
    expect(vi.mocked(app.ui.main).mock.lastCall![1].retryGl).toBeUndefined();
    expect(vi.mocked(app.ui.main).mock.lastCall![0].warning).not.toContain('WebGL2');
  });

  it('后台浏览器暂停动画不会误报预热卡死，销毁仍会停止等待', async () => {
    vi.useFakeTimers();
    Object.assign(document, { hidden: true });
    const compile = Object.assign(vi.fn().mockResolvedValue(undefined), { cancel: vi.fn() });
    vi.mocked(app.view.parallelCompile).mockReturnValue(compile);
    const pending = (app as any).warmUp();
    const check = expect(pending).rejects.toThrow('已停止');
    await vi.advanceTimersByTimeAsync(65000);
    expect(app.view.setWarm).toHaveBeenLastCalledWith(true);
    app.dispose();
    await vi.advanceTimersByTimeAsync(30);
    await check;
    expect(compile.cancel).toHaveBeenCalledOnce();
  });

  // 玩家反馈“卡在进度条最后进不去”：WebGL2 第一次进图要把一百多个着色器一个一个编完，停在 99% 像是死了，刷新又得从头编
  const slowCompile = (backend: 'WebGL2' | 'WebGPU') => {
    vi.useFakeTimers();
    const view = app.view as any;
    view.gpuInfo = () => ({ backend, name: '' });
    view.compiledPrograms = 7;
    let n = 0;
    Object.defineProperty(view, 'frames', { get: () => ++n, configurable: true });
    view.gpuIdle.mockResolvedValue(undefined);
    let finish!: () => void;
    view.parallelCompile.mockReturnValue(Object.assign(vi.fn(() => new Promise<void>((resolve) => { finish = resolve; })), { cancel: vi.fn() }));
    const ui = (app as any).ui;
    ui.loadingNote = vi.fn();
    return { ui, done: () => finish() };
  };

  it('WebGL2 编得久：加载界面写出编好几个、等了几秒，5 秒以后底下说明这是正常的、别刷新', async () => {
    const { ui, done } = slowCompile('WebGL2');
    app.state = 'ready';
    const pending = (app as any).warmUp();
    await vi.advanceTimersByTimeAsync(4000);
    expect(ui.loading).toHaveBeenLastCalledWith(expect.stringMatching(/已编好 7 个 · [34] 秒/), 0.99, undefined);
    expect(ui.loadingNote).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2000);
    expect(ui.loadingNote).toHaveBeenCalledWith(expect.stringContaining('请别刷新'));
    done();
    // 编完还要再画几帧（等定时器）
    await vi.advanceTimersByTimeAsync(500);
    await pending;
    const calls = ui.loading.mock.calls.length;
    await vi.advanceTimersByTimeAsync(1000);
    expect(ui.loading.mock.calls.length).toBe(calls);
  });

  it('WebGPU 超过 5 秒也写出秒数、不出那段说明；暂停菜单里换时段的预热不弹加载界面', async () => {
    const { ui, done } = slowCompile('WebGPU');
    app.state = 'ready';
    let pending = (app as any).warmUp();
    await vi.advanceTimersByTimeAsync(4000);
    expect(ui.loading.mock.calls.some(([label]: [string]) => label.includes('提交首批画面'))).toBe(true);
    await vi.advanceTimersByTimeAsync(2500);
    expect(ui.loading).toHaveBeenLastCalledWith(expect.stringMatching(/：6 秒$/), 0.99, undefined);
    expect(ui.loadingNote).not.toHaveBeenCalled();
    done();
    await vi.advanceTimersByTimeAsync(500);
    await pending;
    ui.loading.mockClear();
    app.state = 'paused';
    pending = (app as any).warmUp();
    await vi.advanceTimersByTimeAsync(8000);
    done();
    await vi.advanceTimersByTimeAsync(500);
    await pending;
    expect(ui.loading).not.toHaveBeenCalled();
  });

  it('连续滑动设置仅写一次，退出实例前刷新尚未保存的最终值', async () => {
    vi.useFakeTimers();
    const save = vi.spyOn(app.save, 'save');
    for (let fov = 70; fov <= 90; fov++) app.applySettings({ ...app.settings, fov });
    expect(save).not.toHaveBeenCalled();
    expect(app.view.applySettings).toHaveBeenCalledTimes(21);
    await vi.advanceTimersByTimeAsync(200);
    expect(save).toHaveBeenCalledOnce();
    expect(app.save.data.settings.fov).toBe(90);
    app.applySettings({ ...app.settings, fov: 80 });
    app.dispose();
    expect(save).toHaveBeenCalledTimes(2);
    expect(app.save.data.settings.fov).toBe(80);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('帧率使用真实经过时间，长帧仍限制仿真与渲染推进量', () => {
    app.state = 'ready';
    app.session = { dispose: vi.fn() } as unknown as GameSession;
    const internals = app as any;
    internals.instrumentData = vi.fn();
    internals.audioState = vi.fn().mockReturnValue({ paused: true });
    internals.last = 0;
    internals.frame(2000);
    expect(app.fps).toBe(0.5);
    expect(app.view.render).toHaveBeenCalledWith(app.session, expect.objectContaining({ dt: 0.1 }));
  });
});

describe('集成显卡的提示', () => {
  const WIN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36';
  const ANDROID = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Mobile Safari/537.36';
  const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Safari/605.1.15';

  it('Windows 电脑的浏览器跑在核显上：提示去系统设置里换显卡', () => {
    expect(gpuWarning('ANGLE (Intel, Intel(R) UHD Graphics 770 Direct3D11 vs_5_0 ps_5_0, D3D11)', WIN)).toContain('UHD Graphics 770');
    expect(gpuWarning('intel gen-12lp', WIN)).not.toBeNull();
  });

  it('独立显卡不提示', () => {
    expect(gpuWarning('ANGLE (NVIDIA, NVIDIA GeForce RTX 5070 Ti Laptop GPU Direct3D11 vs_5_0 ps_5_0, D3D11)', WIN)).toBeNull();
    expect(gpuWarning('nvidia blackwell', WIN)).toBeNull();
  });

  // Linux 上驱动不在浏览器支持名单里时常常是软件模拟，一秒几帧；双显卡笔记本浏览器默认用核显
  it('软件模拟：哪个系统都提示打开硬件加速；Linux 的核显提示双显卡笔记本怎么换', () => {
    const LINUX = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36';
    expect(gpuWarning('ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)', LINUX)).toContain('软件模拟');
    expect(gpuWarning('llvmpipe (LLVM 17.0.6, 256 bits)', LINUX)).toContain('硬件加速');
    expect(gpuWarning('ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)', WIN)).toContain('软件模拟');
    expect(gpuWarning('ANGLE (Intel, Mesa Intel(R) UHD Graphics 620 (KBL GT2), OpenGL 4.6)', LINUX)).toContain('prime-run');
    expect(gpuWarning('ANGLE (NVIDIA Corporation, NVIDIA GeForce RTX 3060/PCIe/SSE2, OpenGL 4.5.0)', LINUX)).toBeNull();
    expect(gpuWarning('SwiftShader', ANDROID)).toBeNull();
  });

  it('手机、平板、苹果电脑不提示：Windows 设置里换显卡对它们没有用', () => {
    expect(gpuWarning('ANGLE (Qualcomm, Adreno (TM) 740, OpenGL ES 3.2)', ANDROID)).toBeNull();
    expect(gpuWarning('Mali-G78', ANDROID)).toBeNull();
    expect(gpuWarning('Intel(R) Iris(TM) Plus Graphics 655', MAC)).toBeNull();
  });
});

describe('飞行存档：离开时自动存、读档键连按两下', () => {
  let app: App;
  let win: EventTarget;
  let memory: Map<string, string>;
  const fakeSession = (state = 'running') =>
    ({
      state,
      mission: { main: [{}, {}, {}, {}], index: 1, complete: false },
      damage: { durability: 64 },
      weather: { preset: { id: 'clear' } },
      saveState: () => ({ snap: { t: 12 }, checkpoints: [], stats: {} }),
      restoreOptions: () => [],
      dispose: vi.fn(),
    }) as unknown as GameSession;
  beforeEach(() => {
    win = Object.assign(new EventTarget(), { localStorage: null });
    vi.stubGlobal('window', win);
    vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false, createElement: () => new Element(), pointerLockElement: null }));
    vi.stubGlobal('requestAnimationFrame', vi.fn().mockReturnValue(17));
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    memory = new Map();
    app = new App(new Element() as unknown as HTMLElement, { getItem: (k) => memory.get(k) ?? null, setItem: (k, v) => void memory.set(k, v) });
    app.run = { map: getMap('japan'), weather: 'clear', assist: 'novice', tutorial: false, time: 'dusk' } as never;
  });
  afterEach(() => { app.dispose(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  const slots = () => JSON.parse(memory.get(FLIGHTS_KEY) ?? '{"slots":{}}').slots;

  it('飞到一半回主菜单：自动存一份（单独一格），进度写对', () => {
    app.state = 'paused';
    app.session = fakeSession();
    app.quitToMenu();
    const f = slots().resume;
    expect(f.auto).toBe(true);
    expect(f.info).toEqual({ step: 2, total: 4, durability: 64 });
    expect(f.run).toMatchObject({ map: 'japan', time: 'dusk', free: false, assist: 'novice' });
    expect(slots()['japan/mission']).toBeUndefined();
    expect(app.ui.main).toHaveBeenLastCalledWith(expect.objectContaining({ cont: expect.objectContaining({ title: expect.stringContaining('继续飞行') }) }), expect.anything());
  });

  it('坠毁了、教学里回主菜单不存', () => {
    app.state = 'paused';
    app.session = fakeSession('crashed');
    app.quitToMenu();
    expect(slots().resume).toBeUndefined();
    app.state = 'paused';
    app.session = fakeSession();
    (app as any).tutorial = {};
    app.quitToMenu();
    expect(slots().resume).toBeUndefined();
  });

  it('手机转竖屏会释放摇杆并暂停，横回来不会擅自继续', () => {
    app.state = 'playing';
    app.session = fakeSession();
    vi.spyOn(app as any, 'audioState').mockReturnValue({ paused: true });
    const touch = { setMode: vi.fn(), reset: vi.fn(), dispose: vi.fn() };
    (app as any).touch = touch;
    app.input.touchActive = true;
    Object.assign(win, { innerWidth: 390, innerHeight: 844 });
    win.dispatchEvent(new Event('resize'));
    expect(app.state).toBe('paused');
    expect(touch.setMode).toHaveBeenCalledWith('off');
    expect(app.hud.toast).toHaveBeenCalledWith(expect.stringContaining('竖屏'), 'info', 6000);
    Object.assign(win, { innerWidth: 844, innerHeight: 390 });
    win.dispatchEvent(new Event('resize'));
    expect(app.state).toBe('paused');
    (app as any).touch = null;
  });

  it('键鼠切换到触屏主动解除鼠标锁定时不暂停；键鼠失去锁定仍暂停', () => {
    app.state = 'playing';
    app.session = fakeSession();
    vi.spyOn(app as any, 'audioState').mockReturnValue({ paused: true });
    app.input.touchActive = true;
    app.input.onLockChange?.(false);
    expect(app.state).toBe('playing');
    app.input.touchActive = false;
    app.input.onLockChange?.(false);
    expect(app.state).toBe('paused');
  });

  it.each([false, true])('导入后停止旧会话；刷新被阻止=%s 时也不覆盖新存档', (blocked) => {
    vi.useFakeTimers();
    const reload = vi.fn(() => { if (blocked) throw new Error('reload blocked'); });
    vi.stubGlobal('location', { reload });
    app.state = 'paused';
    const session = app.session = fakeSession();
    app.applySettings({ ...app.settings, fov: 91 });
    app.openSettings();
    const options = vi.mocked(app.ui.settings).mock.calls.at(-1)![1];
    options.importSave!(JSON.stringify({ version: 4, settings: { fov: 62 }, maps: {} }));
    const imported = memory.get(SAVE_KEY);
    expect(app.state).toBe('disposed');
    expect(session.dispose).toHaveBeenCalledOnce();
    expect(reload).toHaveBeenCalledOnce();
    win.dispatchEvent(new Event('pagehide'));
    win.dispatchEvent(new Event('beforeunload', { cancelable: true }));
    Object.assign(document, { hidden: true });
    document.dispatchEvent(new Event('visibilitychange'));
    vi.runAllTimers();
    expect(memory.get(SAVE_KEY)).toBe(imported);
    expect(JSON.parse(imported!).settings.fov).toBe(62);
    expect(slots().resume).toBeUndefined();
  });

  it('其他标签页导入的存储事件终止旧飞行，旧设置和航程不能反向写回', () => {
    app.state = 'playing';
    app.session = fakeSession();
    const store = { getItem: (k: string) => memory.get(k) ?? null, setItem: (k: string, v: string) => { memory.set(k, v); } };
    const other = new SaveStore(store);
    expect(other.importText(JSON.stringify({ version: 4, settings: { fov: 63 }, maps: {} }))).toBe(true);
    const imported = memory.get(SAVE_KEY);
    win.dispatchEvent(Object.assign(new Event('storage'), { key: SAVE_KEY }));
    expect(app.state).toBe('disposed');
    win.dispatchEvent(new Event('pagehide'));
    expect(memory.get(SAVE_KEY)).toBe(imported);
    expect(slots().resume).toBeUndefined();
  });

  it('pagehide 即使没有 visibilitychange / beforeunload 也暂停并写入自动存档', () => {
    app.state = 'playing';
    app.session = fakeSession();
    vi.spyOn(app as any, 'audioState').mockReturnValue({ paused: true });
    win.dispatchEvent(new Event('pagehide'));
    expect(app.state).toBe('paused');
    expect(app.input.active).toBe(false);
    expect(slots().resume.info.durability).toBe(64);
    expect(slots().resume.state.snap.t).toBe(12);
  });

  it('GPU 丢失会保存当前飞行，停止模拟、输入和帧循环；恢复按钮之前不能再起飞', () => {
    app.state = 'playing';
    app.session = fakeSession();
    app.input.active = true;
    const a = app as any;
    a.frameId = a.earlyId = 17;
    const audio = vi.spyOn(app.audio, 'suspend');
    a.view.onGpuLost();
    expect(app.state).toBe('paused');
    expect(slots().resume.state.snap.t).toBe(12);
    expect(app.ui.gpuLost).toHaveBeenCalledWith(expect.any(Function), true);
    expect(app.input.active).toBe(false);
    expect(cancelAnimationFrame).toHaveBeenCalledWith(17);
    vi.mocked(app.ui.loading).mockClear();
    a.showLoading('late download', 0.5, getMap('japan'));
    expect(app.ui.loading).not.toHaveBeenCalled();
    expect(a.loadingLifetime.signal.aborted).toBe(true);
    const tick = vi.spyOn(a, 'tick');
    a.frame(1000);
    a.early();
    app.resume();
    expect(tick).not.toHaveBeenCalled();
    expect(requestAnimationFrame).not.toHaveBeenCalled();
    expect(app.state).toBe('paused');
    a.view.onGpuLost();
    expect(app.ui.gpuLost).toHaveBeenCalledOnce();
    expect(audio).toHaveBeenCalledOnce();
  });

  it('GPU 丢失时不能保存也停止飞行，并如实报告失败', () => {
    app.state = 'playing';
    app.session = fakeSession();
    vi.spyOn(app.save.flights, 'put').mockReturnValue(false);
    (app as any).view.onGpuLost();
    expect(app.state).toBe('paused');
    expect(app.ui.gpuLost).toHaveBeenCalledWith(expect.any(Function), false);
    expect(slots().resume).toBeUndefined();
  });

  it('关网页、刷新：存上了就不弹“确认离开”；存不上（浏览器不让存）才弹', () => {
    app.state = 'paused';
    app.session = fakeSession();
    const e = new Event('beforeunload', { cancelable: true });
    win.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(false);
    expect(slots().resume.auto).toBe(true);
    app.dispose();
    app = new App(new Element() as unknown as HTMLElement, null);
    app.run = { map: getMap('japan'), weather: 'clear', assist: 'novice', tutorial: false } as never;
    app.state = 'paused';
    app.session = fakeSession();
    const e2 = new Event('beforeunload', { cancelable: true });
    win.dispatchEvent(e2);
    expect(e2.defaultPrevented).toBe(true);
  });

  // 任务刚完成、结算要等 1.6 秒才出来：这时关网页原来既丢成绩、又问“确定离开吗”
  it('任务刚完成就关网页：先把成绩记下，不问“确定离开”', () => {
    app.state = 'playing';
    app.session = fakeSession('complete');
    (app as any).completeTimer = 1.2;
    const show = vi.spyOn(app as any, 'showResult').mockImplementation(() => { app.state = 'result'; });
    const e = new Event('beforeunload', { cancelable: true });
    win.dispatchEvent(e);
    expect(show).toHaveBeenCalledOnce();
    expect(e.defaultPrevented).toBe(false);
  });

  it('读档键按一下只提示，2.5 秒内再按一下才读；读的是这张图自己存的那一格', () => {
    const map = getMap('japan');
    const save = { format: FLIGHT_FORMAT, savedAt: Date.now(), version: '1.1', auto: false, run: { map: 'japan', weather: 'clear', assist: 'standard', free: false, time: 'day' }, sig: mapSig(map), info: { step: 3, total: 4, durability: 90 }, state: {} };
    memory.set(FLIGHTS_KEY, JSON.stringify({ format: FLIGHT_FORMAT, slots: { 'japan/mission': save } }));
    app.state = 'playing';
    app.session = fakeSession();
    const start = vi.spyOn(app, 'startRun').mockResolvedValue();
    (app as any).quickLoad();
    expect(start).not.toHaveBeenCalled();
    expect(app.hud.toast).toHaveBeenLastCalledWith(expect.stringContaining('再按一次'), 'info', 2500);
    (app as any).quickLoad();
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ map, assist: 'standard', free: false, resume: expect.objectContaining({ info: save.info }) }));
  });

  it('飞行状态坏了（有 NaN，比如出错的那一帧）：不存，上一份好的留着', () => {
    app.state = 'paused';
    app.session = fakeSession();
    expect((app as any).autoSaveFlight()).toBe(true);
    const before = memory.get(FLIGHTS_KEY);
    app.session = { ...fakeSession(), saveState: () => ({ snap: { t: NaN }, checkpoints: [], stats: {} }) } as unknown as GameSession;
    expect((app as any).autoSaveFlight()).toBe(false);
    expect(memory.get(FLIGHTS_KEY)).toBe(before);
  });

  it('飞行存档是更新版本的游戏存的：不覆盖，按存档键时说清楚原因', () => {
    const newer = JSON.stringify({ format: 99, slots: {} });
    memory.set(FLIGHTS_KEY, newer);
    app.state = 'playing';
    app.session = fakeSession();
    (app as any).quickSave();
    expect(memory.get(FLIGHTS_KEY)).toBe(newer);
    expect(app.hud.toast).toHaveBeenLastCalledWith(expect.stringContaining('更新版本'), 'warn', 6000);
  });

  it('按存档键：存进这张图自己的那一格；存不了的时候说原因', () => {
    app.state = 'playing';
    app.session = fakeSession();
    (app as any).quickSave();
    expect(slots()['japan/mission'].auto).toBe(false);
    app.session = fakeSession('crashed');
    (app as any).quickSave();
    expect(app.hud.toast).toHaveBeenLastCalledWith('飞机出事了，现在不能存档', 'warn', 2500);
  });
});

describe('默认画质和自动降档', () => {
  it('入门独显不开极高或光追；WebGL2 高档降一级，触屏和核显从低档开始', () => {
    const rtx = 'NVIDIA RTX 3060';
    expect(defaultQuality(rtx, false, false)).toEqual({ quality: 'medium', rayTracing: false });
    expect(defaultQuality(rtx, true, false)).toEqual({ quality: 'medium', rayTracing: false });
    expect(defaultQuality('NVIDIA GeForce RTX 5090', false, false)).toEqual({ quality: 'high', rayTracing: false });
    expect(defaultQuality('NVIDIA GeForce RTX 5090', true, false)).toEqual({ quality: 'medium', rayTracing: false });
    expect(defaultQuality('NVIDIA GeForce RTX 5070 Ti Laptop GPU', false, false)).toEqual({ quality: 'medium', rayTracing: false });
    expect(defaultQuality('AMD Radeon RX 6500 XT', false, false)).toEqual({ quality: 'medium', rayTracing: false });
    expect(defaultQuality('AMD Radeon 780M', false, false)).toEqual({ quality: 'low', rayTracing: false });
    expect(defaultQuality('Apple M1', false, false)).toEqual({ quality: 'medium', rayTracing: false });
    expect(defaultQuality('nvidia blackwell', false, false)).toEqual({ quality: 'high', rayTracing: false });
    expect(defaultQuality('nvidia blackwell', false, false, 'ultra')).toEqual({ quality: 'high', rayTracing: false });
    expect(defaultQuality('amd rdna-3', false, false)).toEqual({ quality: 'high', rayTracing: false });
    expect(defaultQuality('nvidia turing', false, false)).toEqual({ quality: 'medium', rayTracing: false });
    expect(defaultQuality('apple metal-3', false, false)).toEqual({ quality: 'medium', rayTracing: false });
    expect(defaultQuality(rtx, false, false, 'ultra')).toEqual({ quality: 'medium', rayTracing: false });
    expect(defaultQuality('NVIDIA RTX 5090', false, false, 'low')).toEqual({ quality: 'low', rayTracing: false });
    expect(defaultQuality('NVIDIA GeForce GTX 1660', true, false)).toEqual({ quality: 'medium', rayTracing: false });
    expect(defaultQuality('Mesa Intel(R) UHD Graphics 620', true, false)).toEqual({ quality: 'low', rayTracing: false });
    expect(defaultQuality(rtx, false, true)).toEqual({ quality: 'low', rayTracing: false });
  });

  it('光线追踪和画质一起降，平均不到 18 帧一次降两档，最低档不再动', () => {
    expect(autoQualityStep('ultra', true, 25)).toEqual({ quality: 'ultra', rayTracing: false });
    expect(autoQualityStep('ultra', true, 12)).toEqual({ quality: 'high', rayTracing: false });
    expect(autoQualityStep('ultra', false, 25)).toEqual({ quality: 'high', rayTracing: false });
    expect(autoQualityStep('high', false, 10)).toEqual({ quality: 'low', rayTracing: false });
    expect(autoQualityStep('medium', false, 10)).toEqual({ quality: 'low', rayTracing: false });
    expect(autoQualityStep('low', false, 5)).toBeNull();
    expect(autoQualityStep('low', true, 5)).toEqual({ quality: 'low', rayTracing: false });
  });
});

describe('关于页的运行环境', () => {
  it('认得出常见的浏览器和系统（Linux 玩家反馈时附上这一行）', () => {
    expect(browserOf('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36')).toBe('Chrome 156 · Linux');
    expect(browserOf('Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0')).toBe('Firefox 146 · Linux');
    expect(browserOf('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36 Edg/156.0.0.0')).toBe('Edge 156 · Windows');
    expect(browserOf('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Safari/605.1.15')).toBe('Safari 19 · macOS');
    expect(browserOf('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Mobile Safari/537.36')).toBe('Chrome 156 · Android');
    expect(browserOf('')).toBe('? · ?');
  });
});
