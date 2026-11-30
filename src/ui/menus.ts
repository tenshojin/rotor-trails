// 菜单与界面：主菜单、地图选择、任务简介（天气/辅助选择）、加载、开始提示、暂停、失败、结算、设置（含改键）、操作说明、关于。

import { ASSISTS, type AssistId } from '../config/flight';
import { TIME_OF_DAY, type TimeOfDay } from '../render/timeOfDay';
import type { MapDef } from '../maps/types';
import { MAX_BACKUP_BYTES, type MapRecord } from '../game/save';
import { ACTION_LABEL, DEFAULT_BINDINGS, QUALITY, keyLabel, keyName, onTouchScreen, withSpeeds, type Action, type Settings } from '../game/settings';
import type { ScoreResult } from '../sim/scoring';
import type { LandingMetrics } from '../sim/mission';
import type { Lesson } from '../game/tutorial';
import { GRADE_LABEL } from '../sim/mission';
import { LANGS, tr, type Lang, type LangSetting } from '../i18n';
import { AUTHOR, FEEDBACK_URL, VERSION } from '../game/version';
import { inArtifact, openFeedback } from './feedback';

export interface CheckpointItem {
  index: number;
  label: string;
  durability: number;
  safe: boolean;
  t: number;
}

function h(html: string): HTMLDivElement {
  const d = document.createElement('div');
  d.innerHTML = html.trim();
  return d.firstElementChild as HTMLDivElement;
}

const stars = (n: number) => '★'.repeat(n) + '☆'.repeat(5 - n);
const fmtTime = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), a[href], [tabindex="0"]';

type Keys = (a: Action) => string;

/**
 * 等加载的时候看一句：这些东西不说的话没人知道。按键按玩家改过的键和正在用的设备写（拿着手柄就写手柄的键）；
 * pc：手机、平板上没有这个键（屏幕上没有收起 HUD、截图的按钮），触屏上不抽这一句
 */
export const TIPS: ReadonlyArray<{ text: (k: Keys) => string; pc?: boolean }> = [
  { text: () => tr('暂停菜单里有拍照模式：世界定格，机位随便放，焦距、曝光、虚化都能调。') },
  { text: (k) => tr`休闲飞行里 <kbd>${k('cruise')}</kbd> 自动巡航，动任何飞行键就交回给你。` },
  { text: (k) => tr`休闲飞行里 <kbd>${k('view')}</kbd> 能切到电影镜头：机位自己换，声音跟着距离走。` },
  { text: (k) => tr`<kbd>${k('hud')}</kbd> 收起 HUD，看风景的时候画面更干净。`, pc: true },
  { text: (k) => tr`<kbd>${k('photo')}</kbd> 截图，不带 HUD，暂停的时候也能拍。`, pc: true },
  { text: () => tr('飞行也可以用手柄，按键表在操作说明里。'), pc: true },
  { text: () => tr('贴着山壁飞的时候听一听：旋翼声会从山壁上弹回来。') },
  // （写“峡谷”不写“大峡谷”：私有试玩页里没有大峡谷那张图，赤岩峡谷的黄昏一样好看）
  { text: () => tr('暂停菜单里可以换时段和天气，黄昏的峡谷值得看一眼。') },
  { text: () => tr('暂停菜单和结算页都能看回放：电影镜头把刚才飞的再放一遍，停在哪一帧都能拍。') },
  { text: () => tr('休闲飞行飞到一个地方，屏幕上会写这是哪里；暂停菜单里看得到还有哪些地方没去过。') },
  { text: () => tr('挪威的峡湾选夜晚，抬头看看天。') },
];

/** 暂停菜单上存档、读档按钮的样子：block 存不了的原因；load 存档的进度和时间（没有就是 null）；saved 刚存过 */
export interface SaveButtons {
  block: string | null;
  load: string | null;
  saved: boolean;
}

export class UI {
  readonly root: HTMLDivElement;
  private screen: HTMLDivElement | null = null;
  private modal: HTMLDivElement | null = null;
  private modalReturnFocus: HTMLElement | null = null;
  private modalCleanup: ((notify: boolean) => void) | null = null;
  private disposed = false;
  private panelId = 0;
  private loadStarted = 0;
  private loadStage: { map: string; label: string; percent: number } | null = null;
  private loadDiagnostic: string | null = null;
  onClick: (() => void) | null = null;
  /** 手机、平板：操作说明多一段摇杆 */
  touch = false;
  /** 提示里按键的名字（App 换成按设置里的改键、正在用的设备写） */
  keys: Keys = (a) => keyName(DEFAULT_BINDINGS[a][0] ?? '');

  constructor(parent: HTMLElement) {
    this.root = document.createElement('div');
    this.root.className = 'ui';
    parent.appendChild(this.root);
    this.root.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('button')) this.onClick?.();
    });
    this.root.addEventListener('keydown', (e) => {
      if (!this.modal || e.defaultPrevented) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        this.closeModal();
        return;
      }
      if (e.key !== 'Tab') return;
      const items = Array.from(this.modal.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((item) => item.getClientRects().length > 0);
      const first = items[0];
      const last = items.at(-1);
      if (!first || !last) {
        e.preventDefault();
        this.modal.focus();
      } else if (e.shiftKey && (document.activeElement === first || !items.includes(document.activeElement as HTMLElement))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (document.activeElement === last || !this.modal.contains(document.activeElement))) {
        e.preventDefault();
        first.focus();
      }
    });
  }

  private show(el: HTMLDivElement): HTMLDivElement {
    if (this.disposed) return el;
    this.closeModal();
    this.screen?.remove();
    this.screen = el;
    this.root.appendChild(el);
    el.tabIndex = -1;
    // （主按钮优先：按文档顺序的话休闲飞行的暂停菜单一进来焦点在第一个时段上，手柄的 A 和回车都按错）
    // （选图界面没有主按钮：先落在第一张地图上，不然焦点在“返回”上，手柄一按 A 就退回去了）
    (el.querySelector<HTMLElement>('.primary') ?? el.querySelector<HTMLElement>('.map-card:not([disabled])') ?? el.querySelector<HTMLElement>('button:not([disabled]), [tabindex="0"]') ?? el).focus({ preventScroll: true });
    return el;
  }

  clear(): void {
    this.screen?.remove();
    this.screen = null;
    this.closeModal();
  }

  get hasModal(): boolean {
    return !!this.modal;
  }

  closeModal(notify = true): void {
    if (!this.modal) return;
    this.modal?.remove();
    this.modal = null;
    if (this.screen) this.screen.inert = false;
    const cleanup = this.modalCleanup;
    this.modalCleanup = null;
    cleanup?.(notify);
    if (this.modalReturnFocus?.isConnected) this.modalReturnFocus.focus({ preventScroll: true });
    this.modalReturnFocus = null;
  }

  private openModal(el: HTMLDivElement, cleanup?: (notify: boolean) => void): HTMLDivElement {
    if (this.disposed) {
      cleanup?.(false);
      return el;
    }
    this.closeModal();
    this.modalReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    this.modal = el;
    this.modalCleanup = cleanup ?? null;
    if (this.screen) this.screen.inert = true;
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-modal', 'true');
    el.tabIndex = -1;
    const heading = el.querySelector('h2');
    if (heading) {
      heading.id = `ui-dialog-${++this.panelId}`;
      el.setAttribute('aria-labelledby', heading.id);
    }
    this.root.appendChild(el);
    (el.querySelector<HTMLElement>(FOCUSABLE) ?? el).focus({ preventScroll: true });
    return el;
  }

  /** Tear down without firing a settings-save/resume callback from a dead app. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.modalReturnFocus = null;
    this.screen?.remove();
    this.screen = null;
    this.closeModal(false);
    this.onClick = null;
    this.root.remove();
  }

  private bind(el: HTMLElement, handlers: Record<string, (btn: HTMLElement) => void>): void {
    el.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest('[data-a]') as HTMLElement | null;
      if (!b || !el.contains(b)) return;
      const f = handlers[b.dataset.a!];
      if (f) f(b);
    });
  }

  /** 显卡驱动重置、别的程序把显卡占满时：页面还活着，画面没了 */
  gpuLost(reload: () => void, flightSaved = false): void {
    const saved = flightSaved ? tr('这一趟飞行已经自动存好了：重新加载以后，在主菜单点“继续飞行”接着飞。') : tr('这一趟飞行没能存上，要重新开始（之前存的档不受影响）。');
    const el = this.show(
      h(`<div class="screen center"><div class="card narrow" role="alert"><h2>${tr`显卡重置了`}</h2>
      <p>${tr`浏览器和显卡的连接断了。通常是显卡被别的程序占满，或者驱动崩溃后自己恢复了。`}</p>
      <p>${saved}</p><p class="muted">${tr`如果经常这样，可以在设置里把画质调低，或者先关掉占用显卡的程序。`}</p>
      <button class="btn primary" data-a="reload">${tr`重新加载`}</button></div></div>`),
    );
    this.bind(el, { reload });
  }

  saveChanged(reload: () => void, imported = false): void {
    const title = imported ? tr('存档已导入') : tr('别的标签页导入了存档');
    const message = imported ? tr('进度和存档已经换好了，正在重新加载游戏。') : tr('这个标签页先停下了，免得把刚导入的存档盖掉。重新加载就能接着玩。');
    const el = this.show(h('<div class="screen center"><div class="card narrow" role="alert"><h2>' +
      escapeHtml(title) + '</h2><p>' + escapeHtml(message) + '</p><button class="btn primary" data-a="reload">' +
      tr('重新加载') + '</button></div></div>'));
    this.bind(el, { reload });
  }

  compatError(msg: string): void {
    this.show(
      h(`<div class="screen center"><div class="card narrow"><h1>${tr`无法启动 Rotor Trails`}</h1><p>${escapeHtml(msg)}</p>
      <p class="muted">${tr`需要支持 WebGL2 的桌面浏览器（推荐最新版 Chrome 或 Edge），并开启硬件加速。`}</p></div></div>`),
    );
  }

  /**
   * newcomer：一课没学过、一张图没飞完的人。主按钮换成“飞行训练”放在最上面：
   * 没学过操作直接进任务，头一分钟就摔，第一印象就坏了。
   * lang：右上角的语言切换（浏览器语言认错了的时候一眼能找到，三个名字用各自的文字写）
   */
  main(opts: { warning: string | null; tutorialDone: boolean; newcomer?: boolean; lang?: Lang; cont?: { title: string; sub: string } | null }, on: { play: () => void; free: () => void; tutorial: () => void; settings: () => void; help: () => void; about: () => void; log?: () => void; lang?: (l: Lang) => void; cont?: () => void; retry?: () => void; retryLow?: () => void; retryGl?: () => void }): void {
    // 有飞到一半的存档：“继续飞行”放最上面、当主按钮
    const retry = on.retry ? `<button class="btn primary" data-a="retry">${tr`重试此地图`}</button>` : '';
    const cont = opts.cont && on.cont ? `<button class="btn ${retry ? '' : 'primary'} cont" data-a="cont"><span>${opts.cont.title}</span><small>${opts.cont.sub}</small></button>` : '';
    const play = `<button class="btn ${opts.newcomer || cont || retry ? '' : 'primary'}" data-a="play">${tr`开始游戏`}</button>`;
    const free = `<button class="btn" data-a="free">${tr`休闲飞行`}</button>`;
    const train = `<button class="btn ${opts.newcomer && !cont && !retry ? 'primary' : ''}" data-a="tutorial">${tr`飞行训练`}${opts.tutorialDone ? '' : ` <span class="tag">${tr`推荐先玩`}</span>`}</button>`;
    const langs = on.lang
      ? `<div class="lang-pick" role="group" aria-label="Language">${LANGS.map((l) => `<button type="button" class="${l.id === opts.lang ? 'on' : ''}" data-a="lang" data-v="${l.id}" lang="${l.html}" aria-pressed="${l.id === opts.lang}">${l.name}</button>`).join('')}</div>`
      : '';
    const el = this.show(
      h(`<div class="screen main-menu">
        ${langs}
        <div class="title-block">
          <h1 class="logo">ROTOR TRAILS</h1>
          <div class="logo-sub">${tr`旋翼航迹 · 第一人称拟真直升机`}</div>
        </div>
        <div class="menu-col">
          ${retry}${on.retryLow ? `<button class="btn" data-a="retry-low">${tr`用低画质重试`}</button>` : ''}${on.retryGl ? `<button class="btn" data-a="retry-gl">${tr`改用 WebGL2 重试`}</button>` : ''}
          ${cont}${opts.newcomer ? train + play + free : play + free + train}
          ${on.log ? `<button class="btn" data-a="log">${tr`飞行记录`}</button>` : ''}
          <button class="btn" data-a="settings">${tr`设置`}</button>
          <button class="btn" data-a="help">${tr`操作说明`}</button>
          <button class="btn ghost" data-a="about">${tr`关于与授权`}</button>
        </div>
        <div class="menu-foot">${opts.warning ? `<div class="warnbox" role="status">${opts.warning}</div>` : ''}<span>v${VERSION} · ${tr`没有时间限制，按自己的节奏飞行`}</span>${this.loadDiagnostic ? ` <button class="foot-link" data-a="load-details">${tr`查看加载诊断`}</button>` : ''}${inArtifact() ? '' : ` <button class="foot-link" data-a="feedback">${tr`反馈问题和建议`}</button>`}</div>
      </div>`),
    );
    this.bind(el, { cont: () => on.cont?.(), play: on.play, free: on.free, tutorial: on.tutorial, settings: on.settings, help: on.help, about: on.about, log: () => on.log?.(), lang: (b) => on.lang?.(b.dataset.v as Lang), retry: () => on.retry?.(), 'retry-low': () => on.retryLow?.(), 'retry-gl': () => on.retryGl?.(), 'load-details': () => this.showLoadDiagnostic(), feedback: () => openFeedback('main-menu') });
  }

  /** 飞行训练的课程表 */
  training(lessons: Lesson[], done: number[], course: 'flight' | 'sim', on: { start: (lesson: number) => void; course: (c: 'flight' | 'sim') => void; back: () => void }): void {
    const sim = course === 'sim';
    const finished = lessons.every((_, i) => done.includes(i));
    const next = finished ? 0 : Math.max(0, lessons.findIndex((_, i) => !done.includes(i)));
    const rows = lessons
      .map((l, i) => `<button type="button" class="lesson ${done.includes(i) ? 'done' : ''}" data-a="lesson" data-i="${i}"><span class="ls-no">${done.includes(i) ? '✓' : i + 1}</span><span class="ls-body"><b>${l.title}</b><span>${l.sub}</span></span></button>`)
      .join('');
    const el = this.show(
      h(`<div class="screen"><div class="screen-head"><button class="btn ghost" data-a="back">${tr`← 返回`}</button><h2>${tr`飞行训练`}</h2><span class="muted">${sim ? tr('学过基础飞行再来。全部学完大约 20 分钟') : tr('不需要任何基础。全部学完大约 10 分钟，撞了也不要紧')}</span></div>
      <div class="course-tabs" role="tablist"><button type="button" role="tab" aria-selected="${!sim}" class="${sim ? '' : 'on'}" data-a="flight">${tr`基础飞行`}</button><button type="button" role="tab" aria-selected="${sim}" class="${sim ? 'on' : ''}" data-a="sim">${tr`超仿真`}</button></div>
      <div class="train"><div class="train-side card"><div class="brief-hero" style="background-image:url(ui/map_training.webp)" aria-hidden="true"></div>
        <p class="lead">${sim ? tr('没有任何飞行辅助：亲手启动发动机，靠自己悬停，搞懂飞机为什么总想往右转，最后学会发动机停车时怎么活下来。') : tr('坐进驾驶舱，一步一步学会飞直升机：从转头看四周开始，到能自己飞到另一块停机坪安全降落。')}</p>
        <button class="btn primary big" data-a="go">${done.length === 0 ? tr('从第 1 课开始') : finished ? tr('从头再学一遍') : tr`继续学第 ${next + 1} 课`}</button>
        <p class="muted">${tr`飞过的人可以直接点右边任何一课。`}</p></div>
      <div class="lessons">${rows}</div></div></div>`),
    );
    this.bind(el, { go: () => on.start(next), lesson: (b) => on.start(Number(b.dataset.i)), flight: () => on.course('flight'), sim: () => on.course('sim'), back: on.back });
  }

  /** 训练结束 */
  trainingDone(landing: LandingMetrics | null, sim: boolean, on: { next: () => void; free: () => void; again: () => void; menu: () => void }): void {
    const el = this.show(
      h(`<div class="screen center dim"><div class="card narrow"><div class="hud-label">${tr`训练完成`}</div><h2>${sim ? tr('你能亲手飞这架飞机了') : tr('你会飞直升机了')}</h2>
      ${landing ? `<p>${tr`最后这次降落：<b>${GRADE_LABEL[landing.grade]}</b>（下降速度 ${landing.descent.toFixed(1)} m/s）`}</p>` : ''}
      <p>${sim ? tr('冷舱启动、无辅助悬停、配平反扭矩、前飞转弯、进近降落、关车、发动机停车后自转落地，你都做到了。') : tr('起飞、悬停、前进刹车、转向、跟着导航飞、在风里定住、安全降落，你都做到了。')}</p>
      <p class="muted">${tr`忘了怎么操作？暂停菜单里有“操作说明”，也可以回来重学任何一课。`}</p>
      <button class="btn primary" data-a="next">${tr`开始第一个任务`}</button>
      <button class="btn" data-a="free">${tr`先随便飞飞（休闲飞行）`}</button>
      <button class="btn" data-a="again">${tr`回到课程表`}</button>
      <button class="btn ghost" data-a="menu">${tr`回主菜单`}</button></div></div>`),
    );
    this.bind(el, { next: on.next, free: on.free, again: on.again, menu: on.menu });
  }

  mapSelect(maps: MapDef[], records: Partial<Record<string, MapRecord>>, on: { pick: (m: MapDef) => void; back: () => void }, free = false, seen?: (m: MapDef) => string): void {
    const cards = maps
      .map((m, i) => {
        const r = records[m.id];
        return `<button type="button" class="map-card map-${m.id}" data-a="pick" data-i="${i}" aria-labelledby="map-name-${m.id}">
          <span class="mc-img" style="background-image:url(ui/map_${m.id}.webp)" aria-hidden="true"></span>
          <span class="mc-body">${free ? `<span class="mc-head"><span class="mc-no">${m.region}</span></span>` : `<span class="mc-head"><span class="mc-no">${m.id === 'training' ? tr('训练') : tr`第 ${maps.filter((x) => x.id !== 'training').indexOf(m) + 1} 关`}</span><span class="mc-stars" aria-label="${tr`推荐难度 ${m.difficulty} / 5`}">${stars(m.difficulty)}</span></span>`}
          <span class="mc-name" id="map-name-${m.id}">${m.name}</span><span class="mc-sub">${m.subtitle}</span>
          <span class="mc-desc">${m.description}</span>
          ${free ? (seen ? `<span class="mc-foot"><span class="muted">${seen(m)}</span></span>` : '') : `<span class="mc-foot"><span>${tr`推荐：${ASSISTS[m.recommendedAssist].label}`}</span>${r?.completed ? `<span class="mc-best">${tr`最佳 ${r.bestRating} · ${r.bestScore}`}</span>` : `<span class="muted">${tr`未完成`}</span>`}</span>`}</span>
        </button>`;
      })
      .join('');
    const el = this.show(
      h(`<div class="screen"><div class="screen-head"><button class="btn ghost" data-a="back">${tr`← 返回`}</button><h2>${free ? tr('休闲飞行') : tr('选择地图')}</h2><span class="muted">${free ? tr('没有任务，没有计时，撞了也没关系。选一个想去的地方') : tr('所有地图均可直接选择，无需解锁')}</span></div>
      <div class="map-grid">${cards}</div></div>`),
    );
    this.bind(el, { pick: (b) => on.pick(maps[Number(b.dataset.i)]), back: on.back });
  }

  briefing(m: MapDef, rec: MapRecord | undefined, settings: Settings, on: { start: (weather: string, assist: AssistId, time: TimeOfDay) => void; back: () => void; resume?: () => void }, saved: string | null = null): void {
    let weather = m.defaultWeather;
    let time: TimeOfDay = 'day';
    let assist: AssistId = settings.assist;
    const objs = m.mission.main
      .map((o) => `<li><b>${o.title}</b><span>${withSpeeds(o.detail, settings.speedUnit)}</span></li>`)
      .join('');
    const opt = m.mission.optional.map((o) => `<li><b>${rec?.optionalDone.includes(o.id) ? '✔ ' : ''}${o.title}</b><span>${withSpeeds(o.detail, settings.speedUnit)}</span></li>`).join('');
    const forks = m.legs
      .filter((l) => l.paths.length > 1)
      .map((l) => `<li>${l.paths.map((p) => tr`<b>${p.label}</b>：${p.detail}`).join('<br>')}</li>`)
      .join('');
    const el = this.show(
      h(`<div class="screen"><div class="screen-head"><button class="btn ghost" data-a="back">${tr`← 返回`}</button><h2>${m.name}</h2><span class="muted">${tr`${m.region} · 推荐难度 ${stars(m.difficulty)}`}</span></div>
      <div class="brief">
        <div class="brief-main card">
          <div class="brief-hero" style="background-image:url(ui/map_${m.id}.webp)" aria-hidden="true"></div>
          <p class="lead">${m.description}</p>
          ${m.briefing.map((b) => `<p>${b}</p>`).join('')}
          <h3>${tr`主线任务`}</h3><ol class="obj-list">${objs}</ol>
          ${opt ? `<h3>${tr`可选任务`}</h3><ul class="obj-list">${opt}</ul>` : ''}
          ${forks ? `<h3>${tr`路线选择`}</h3><ul class="obj-list">${forks}</ul>` : ''}
          <p class="muted">${tr`预计主线 ${m.estMinutes[0]}–${m.estMinutes[1]} 分钟（不限时）。`}${rec?.completed ? tr`最佳评价 ${rec.bestRating}（${rec.bestScore} 分）${rec.bestTime ? tr` · 最快 ${fmtTime(rec.bestTime)}（仅记录）` : ''}` : ''}</p>
        </div>
        <div class="brief-side">
          <div class="card"><h3 id="brief-weather">${tr`天气`}</h3><div class="opts" data-group="weather" role="group" aria-labelledby="brief-weather">${m.weathers
            .map((w) => `<button type="button" class="opt-card ${w.id === weather ? 'sel' : ''}" data-a="weather" data-v="${w.id}" aria-pressed="${w.id === weather}" title="${escapeHtml(w.desc)}"><b>${w.label}</b><span>${w.desc}</span></button>`)
            .join('')}</div></div>
          <div class="card"><h3 id="brief-time">${tr`时段`}</h3><div class="opts" data-group="time" role="group" aria-labelledby="brief-time">${(Object.keys(TIME_OF_DAY) as TimeOfDay[])
            .map((k) => `<button type="button" class="opt-card ${k === time ? 'sel' : ''}" data-a="time" data-v="${k}" aria-pressed="${k === time}" title="${escapeHtml(TIME_OF_DAY[k].desc)}"><b>${TIME_OF_DAY[k].label}</b><span>${TIME_OF_DAY[k].desc}</span></button>`)
            .join('')}</div></div>
          <div class="card"><h3 id="brief-assist">${tr`飞行辅助`}</h3><div class="opts" data-group="assist" role="group" aria-labelledby="brief-assist">${(Object.keys(ASSISTS) as AssistId[])
            .map((k) => `<button type="button" class="opt-card ${k === assist ? 'sel' : ''}" data-a="assist" data-v="${k}" aria-pressed="${k === assist}" title="${escapeHtml(ASSISTS[k].desc)}"><b>${ASSISTS[k].label}${k === m.recommendedAssist ? tr(' · 推荐') : ''}</b><span>${ASSISTS[k].desc}</span></button>`)
            .join('')}</div></div>
          ${this.goRow(tr('开始飞行'), on.resume ? saved : null)}
        </div>
      </div></div>`),
    );
    const sel = (group: string, v: string) => el.querySelectorAll<HTMLElement>(`[data-group="${group}"] .opt-card`).forEach((c) => {
      const selected = c.dataset.v === v;
      c.classList.toggle('sel', selected);
      c.setAttribute('aria-pressed', String(selected));
    });
    this.bind(el, {
      weather: (b) => {
        weather = b.dataset.v!;
        sel('weather', weather);
      },
      assist: (b) => {
        assist = b.dataset.v as AssistId;
        sel('assist', assist);
      },
      time: (b) => {
        time = b.dataset.v as TimeOfDay;
        sel('time', time);
      },
      start: () => on.start(weather, assist, time),
      resume: () => on.resume?.(),
      back: on.back,
    });
  }

  /** 简报页底下贴着的一排：开始按钮；有存档的话左边多一个“从存档继续”（写着进度和多久以前存的） */
  private goRow(start: string, saved: string | null): string {
    const resume = saved ? `<button class="btn big resume" data-a="resume"><span>${tr`从存档继续`}</span><small>${saved}</small></button>` : '';
    return `<div class="brief-go">${resume}<button class="btn primary big" data-a="start">${start}</button></div>`;
  }

  /** 休闲飞行：选时段和天气 */
  freeBrief(m: MapDef, settings: Settings, vistas: string[], on: { start: (weather: string, time: TimeOfDay, sim: boolean) => void; back: () => void; resume?: () => void }, saved: string | null = null): void {
    let weather = m.defaultWeather;
    let time: TimeOfDay = 'dusk';
    let sim = settings.assist === 'sim';
    const el = this.show(
      h(`<div class="screen"><div class="screen-head"><button class="btn ghost" data-a="back">${tr`← 返回`}</button><h2>${m.name}</h2><span class="muted">${tr`${m.region} · 休闲飞行`}</span></div>
      <div class="brief">
        <div class="brief-main card">
          <div class="brief-hero" style="background-image:url(ui/map_${m.id}.webp)" aria-hidden="true"></div>
          <p class="lead">${m.description}</p>
          <h3>${tr`值得一去的地方`}</h3>
          <p class="vistas">${vistas.map((v) => `<span>${v}</span>`).join('')}</p>
          <p class="muted">${tr`飞行中按暂停键可以随时换时段、换天气，或者直接跳到这些地方。`}</p>
          ${m.real ? `<p class="muted">${m.real.credit}</p>` : ''}
        </div>
        <div class="brief-side">
          <div class="card"><h3 id="brief-time">${tr`时段`}</h3><div class="opts" data-group="time" role="group" aria-labelledby="brief-time">${(Object.keys(TIME_OF_DAY) as TimeOfDay[])
            .map((k) => `<button type="button" class="opt-card ${k === time ? 'sel' : ''}" data-a="time" data-v="${k}" aria-pressed="${k === time}" title="${escapeHtml(TIME_OF_DAY[k].desc)}"><b>${TIME_OF_DAY[k].label}</b><span>${TIME_OF_DAY[k].desc}</span></button>`)
            .join('')}</div></div>
          <div class="card"><h3 id="brief-weather">${tr`天气`}</h3><div class="opts" data-group="weather" role="group" aria-labelledby="brief-weather">${m.weathers
            .map((w) => `<button type="button" class="opt-card ${w.id === weather ? 'sel' : ''}" data-a="weather" data-v="${w.id}" aria-pressed="${w.id === weather}" title="${escapeHtml(w.desc)}"><b>${w.label}</b><span>${w.desc}</span></button>`)
            .join('')}</div></div>
          <div class="card"><h3 id="brief-sim">${tr`飞行方式`}</h3><div class="opts" data-group="sim" role="group" aria-labelledby="brief-sim">
            <button type="button" class="opt-card ${sim ? '' : 'sel'}" data-a="sim" data-v="0" aria-pressed="${!sim}" title="${tr`辅助全开，飞到哪儿算哪儿。`}"><b>${tr`轻松`}</b><span>${tr`辅助全开，飞到哪儿算哪儿。`}</span></button>
            <button type="button" class="opt-card ${sim ? 'sel' : ''}" data-a="sim" data-v="1" aria-pressed="${sim}" title="${escapeHtml(ASSISTS.sim.desc)}"><b>${tr`超仿真`}</b><span>${ASSISTS.sim.desc}</span></button>
          </div></div>
          ${this.goRow(tr('起飞'), on.resume ? saved : null)}
        </div>
      </div></div>`),
    );
    const sel = (group: string, v: string) => el.querySelectorAll<HTMLElement>(`[data-group="${group}"] .opt-card`).forEach((c) => {
      const selected = c.dataset.v === v;
      c.classList.toggle('sel', selected);
      c.setAttribute('aria-pressed', String(selected));
    });
    this.bind(el, {
      weather: (b) => {
        weather = b.dataset.v!;
        sel('weather', weather);
      },
      time: (b) => {
        time = b.dataset.v as TimeOfDay;
        sel('time', time);
      },
      sim: (b) => {
        sim = b.dataset.v === '1';
        sel('sim', sim ? '1' : '0');
      },
      start: () => on.start(weather, time, sim),
      resume: () => on.resume?.(),
      back: on.back,
    });
  }

  /** 休闲飞行的暂停菜单 */
  freePause(o: { map: MapDef; time: TimeOfDay; weather: string; vistas: string[]; been: string[]; total: number; unseen: string[]; canGo?: boolean; cruise: boolean; replay?: boolean; save?: SaveButtons | null }, on: { replay?: () => void; go?: (i: number) => void; resume: () => void; time: (t: TimeOfDay) => void | Promise<void>; weather: (id: string) => void; vista: (i: number) => void; cruise: () => void; settings: () => void; help: () => void; quit: () => void; photo: () => void; save?: () => void; load?: () => void }): void {
    const chip = (a: string, v: string, label: string, sel: boolean) => `<button type="button" class="chip ${sel ? 'sel' : ''}" data-a="${a}" data-v="${v}" aria-pressed="${sel}">${label}</button>`;
    const el = this.show(
      h(`<div class="screen center dim"><div class="card free-pause"><h2>${o.map.name}</h2>
      <h3>${tr`时段`}</h3><div class="chips" data-group="time">${(Object.keys(TIME_OF_DAY) as TimeOfDay[]).map((k) => chip('time', k, TIME_OF_DAY[k].label, k === o.time)).join('')}</div>
      <h3>${tr`天气`}</h3><div class="chips" data-group="weather">${o.map.weathers.map((w) => chip('weather', w.id, w.label, w.id === o.weather)).join('')}</div>
      <h3>${tr`去这些地方`}</h3><div class="chips">${o.vistas.map((v, i) => chip('vista', String(i), `${o.been.includes(v) ? '✓ ' : ''}${tr(v)}`, false)).join('')}</div>
      ${o.unseen.length ? `<h3>${tr`还没去过（到过 ${o.been.length} / ${o.total}）`}${o.canGo ? tr(' · 点一下自动飞过去') : ''}</h3>${o.canGo ? `<div class="chips">${o.unseen.map((v, i) => chip('go', String(i), v, false)).join('')}</div>` : `<p class="vistas">${o.unseen.map((v) => `<span>${v}</span>`).join('')}</p>`}` : `<p class="muted been-all">${tr`这张图的 ${o.total} 个地方都到过了。`}</p>`}
      <div class="free-actions"><button class="btn primary" data-a="resume">${tr`继续飞行`}</button>
      <button class="btn" data-a="cruise">${o.cruise ? tr('关闭自动巡航') : tr('自动巡航（看风景）')}</button>
      <button class="btn" data-a="photo">${tr`拍照模式`}</button>
      ${o.replay ? `<button class="btn" data-a="replay">${tr`看回放`}</button>` : ''}
      ${o.save ? this.saveButtons(o.save) : ''}
      <button class="btn" data-a="settings">${tr`设置`}</button>
      <button class="btn" data-a="help">${tr`操作说明`}</button>
      <button class="btn ghost" data-a="quit">${tr`回主菜单`}</button></div></div></div>`),
    );
    const sel = (group: string, v: string) => el.querySelectorAll<HTMLElement>(`[data-group="${group}"] .chip`).forEach((c) => {
      const selected = c.dataset.v === v;
      c.classList.toggle('sel', selected);
      c.setAttribute('aria-pressed', String(selected));
    });
    this.bind(el, {
      resume: on.resume,
      time: (b) => {
        sel('time', b.dataset.v!);
        void on.time(b.dataset.v as TimeOfDay);
      },
      weather: (b) => {
        sel('weather', b.dataset.v!);
        on.weather(b.dataset.v!);
      },
      vista: (b) => on.vista(Number(b.dataset.v)),
      go: (b) => on.go?.(Number(b.dataset.v)),
      replay: () => on.replay?.(),
      save: () => on.save?.(),
      load: () => on.load?.(),
      cruise: on.cruise,
      photo: on.photo,
      settings: on.settings,
      help: on.help,
      quit: on.quit,
    });
  }

  /** map：这张图的实拍画面铺满背景，地图名压在上面（等待的时候看的是风景，不是一个进度条） */
  loading(label: string, p: number, map?: MapDef, onCancel?: () => void): void {
    let el = this.screen?.classList.contains('loading') ? this.screen : null;
    if (el && map && el.dataset.map !== map.id) el = null;
    if (!el) {
      this.loadStarted = performance.now();
      // （写在 CSS 变量里的相对地址按样式表的位置解析，这里要给完整地址）
      const art = map ? ` style="--art:url('${new URL(`ui/map_${map.id}_bg.webp`, document.baseURI).href}')" data-map="${map.id}"` : '';
      el = this.show(
        h(`<div class="screen loading"${art}>
          <div class="load-name">${map ? `<h2>${map.name}</h2><span>${map.subtitle}</span>` : `<h2>${tr`正在准备地图`}</h2>`}</div>
          <div class="load-foot"><div class="lbar" role="progressbar" aria-label="${tr`地图准备进度`}" aria-valuemin="0" aria-valuemax="100"><i></i></div><div class="llabel" role="status"></div><div class="ltip">${map ? this.pickTip() : ''}</div></div>
        </div>`),
      );
    }
    const percent = Math.round(Math.max(0, Math.min(1, Number.isFinite(p) ? p : 0)) * 100);
    this.loadStage = { map: map?.id ?? el.dataset.map ?? 'home', label, percent };
    (el.querySelector('.lbar i') as HTMLElement).style.width = `${percent}%`;
    el.querySelector('.lbar')?.setAttribute('aria-valuenow', String(percent));
    const status = el.querySelector('.llabel')!;
    if (status.textContent !== label) status.textContent = label;
    let button = el.querySelector<HTMLButtonElement>('.load-cancel');
    if (onCancel && !button) {
      button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn load-cancel';
      button.textContent = tr('取消加载');
      el.querySelector('.load-foot')?.append(button);
    }
    if (button) {
      if (!onCancel) button.remove();
      else button.onclick = onCancel;
    }
  }

  /** 只保留本页最后一次失败的阶段；玩家可以手动复制，无须联网或登录。 */
  loadingFailure(env?: string, detail?: string): void {
    const stage = this.loadStage;
    if (!stage) return;
    const elapsed = Math.max(0, Math.round((performance.now() - this.loadStarted) / 1000));
    const safeDetail = detail?.replace(/(https?:\/\/[^\s?#]*)[?#][^\s]*/g, '$1').replace(/[\r\n]+/g, ' ').slice(0, 300);
    this.loadDiagnostic = [env || `Rotor Trails v${VERSION}`, `${stage.map} · ${stage.percent}% · ${stage.label} · ${elapsed}s`, safeDetail].filter(Boolean).join('\n');
  }

  private showLoadDiagnostic(): void {
    if (!this.loadDiagnostic) return;
    const el = this.openModal(h(`<div class="modal"><div class="card narrow"><h2>${tr`加载诊断`}</h2><p>${tr`可复制下面的信息，连同你遇到的现象一起反馈。`}</p><textarea class="load-diagnostic" aria-label="${tr`加载诊断`}" readonly rows="4"></textarea><button type="button" class="btn" data-a="close">${tr`关闭`}</button></div></div>`));
    const field = el.querySelector('textarea')!;
    field.value = this.loadDiagnostic;
    field.focus({ preventScroll: true });
    field.select();
    this.bind(el, { close: () => this.closeModal() });
  }

  /** 加载画面底下那句小提示换成一段说明（例如 WebGL2 编译得久：说清楚停在这里是正常的）；不在加载画面就不管 */
  loadingNote(text: string): void {
    const tip = this.screen?.classList.contains('loading') ? this.screen.querySelector('.ltip') : null;
    if (!tip || tip.textContent === text) return;
    tip.textContent = text;
    tip.classList.add('lnote');
  }

  /** 抽一句加载提示：触屏上不抽要用键盘、手柄才有的键的那几句 */
  pickTip(rand = Math.random()): string {
    const pool = TIPS.filter((t) => !(this.touch && t.pc));
    return pool[Math.min(pool.length - 1, Math.floor(rand * pool.length))].text(this.keys);
  }

  clickToStart(text: string, sub: string, on: () => void): void {
    const el = this.show(h(`<div class="screen center click-start" data-a="go"><div class="card narrow"><h2>${text}</h2><p>${sub}</p><button class="btn primary" data-a="go">${this.touch ? tr('点击开始飞行@@触屏') : tr('点击开始飞行')}</button></div></div>`));
    this.bind(el, { go: on });
  }

  pause(opts: { tutorial: boolean; checkpoints: CheckpointItem[]; replay?: boolean; save?: SaveButtons | null }, on: { replay?: () => void; resume: () => void; checkpoint: (i: number, mode: 'exact' | 'safe') => void; restart: () => void; settings: () => void; help: () => void; quit: () => void; photo: () => void; skipStep?: () => void; save?: () => void; load?: () => void }): void {
    const last = opts.checkpoints[opts.checkpoints.length - 1];
    // 次要的按钮两个一排：加了存档、读档以后，矮窗口（1280×600）里也放得下
    const el = this.show(
      h(`<div class="screen center dim"><div class="card narrow pause"><h2>${tr`已暂停`}</h2>
      <button class="btn primary" data-a="resume">${tr`继续飞行`}</button>
      ${opts.tutorial ? `<button class="btn" data-a="skip">${tr`跳过当前教学步骤`}</button>` : ''}
      ${opts.save ? `<div class="btn-pair">${this.saveButtons(opts.save)}</div>` : ''}
      ${last && opts.checkpoints.length > 1 ? `<button class="btn" data-a="cp">${tr`从最近检查点继续（${last.label}）`}</button>` : ''}
      ${opts.checkpoints.length > 1 ? `<button class="btn" data-a="cplist">${tr`选择检查点…`}</button>` : ''}
      <button class="btn" data-a="restart">${opts.tutorial ? tr('重新开始这一课') : tr('从关卡起点重新开始')}</button>
      <div class="btn-pair"><button class="btn" data-a="photo">${tr`拍照模式`}</button>${opts.replay ? `<button class="btn" data-a="replay">${tr`看回放`}</button>` : ''}</div>
      <div class="btn-pair"><button class="btn" data-a="settings">${tr`设置`}</button><button class="btn" data-a="help">${tr`操作说明`}</button></div>
      <button class="btn ghost" data-a="quit">${opts.tutorial ? tr('退出教学') : tr('退出到主菜单')}</button></div></div>`),
    );
    this.bind(el, {
      save: () => on.save?.(),
      load: () => on.load?.(),
      resume: on.resume,
      skip: () => on.skipStep?.(),
      cp: () => on.checkpoint(last.index, 'exact'),
      cplist: () => this.checkpointList(opts.checkpoints, on.checkpoint),
      restart: on.restart,
      photo: on.photo,
      replay: () => on.replay?.(),
      settings: on.settings,
      help: on.help,
      quit: on.quit,
    });
  }

  /** 存档、读档两个按钮。存不了（飞机出事了等）存档按钮灰掉，鼠标停上去看原因；还没存过读档按钮灰掉 */
  private saveButtons(o: SaveButtons): string {
    const key = (a: Action): string => (this.touch ? '' : ` <kbd>${this.keys(a)}</kbd>`);
    const save = `<button class="btn${o.saved ? ' done' : ''}" data-a="save"${o.block ? ` disabled title="${escapeHtml(o.block)}"` : ''}>${o.saved ? tr('已存档 ✓') : tr('存档@@暂停菜单的按钮')}${o.saved ? '' : key('quickSave')}</button>`;
    const load = o.load
      ? `<button class="btn two-line" data-a="load"><span>${tr`读档`}${key('quickLoad')}</span><small>${o.load}</small></button>`
      : `<button class="btn" data-a="load" disabled>${tr`读档（还没有存档）`}</button>`;
    return save + load;
  }

  checkpointList(list: CheckpointItem[], pick: (i: number, mode: 'exact' | 'safe') => void): void {
    const rows = list
      .map(
        (c) => `<div class="cp-row"><div><b>${c.label}</b><span class="muted"> ${tr`· ${fmtTime(c.t)} · 耐久`} ${Math.round(c.durability)}${c.safe ? '' : ` · <span class="amber">${tr`状态不佳`}</span>`}</span></div>
        <div><button class="btn sm" data-a="exact" data-i="${c.index}">${tr`从此继续`}</button><button class="btn sm ghost" data-a="safe" data-i="${c.index}" title="${tr`在该位置以稳定悬停状态恢复，耐久至少 40（评分扣分）`}">${tr`安全恢复`}</button></div></div>`,
      )
      .reverse()
      .join('');
    const el = this.openModal(h(`<div class="modal"><div class="card wide"><div class="screen-head"><h2>${tr`选择检查点`}</h2><button class="btn ghost" data-a="close">${tr`关闭`}</button></div><div class="cp-list">${rows}</div>
      <p class="muted">${tr`“安全恢复”会在检查点位置以稳定悬停状态继续，耐久至少恢复到 40，用于避免严重受损时无法继续的情况（计入评分扣分）。已消耗的奖励不会因恢复检查点而重复获得。`}</p></div></div>`));
    this.bind(el, {
      exact: (b) => {
        this.closeModal();
        pick(Number(b.dataset.i), 'exact');
      },
      safe: (b) => {
        this.closeModal();
        pick(Number(b.dataset.i), 'safe');
      },
      close: () => this.closeModal(),
    });
  }

  failed(opts: { cause: string; detail: string; checkpoints: CheckpointItem[]; load?: string | null }, on: { checkpoint: (i: number, mode: 'exact' | 'safe') => void; restart: () => void; quit: () => void; replay?: () => void; load?: () => void }): void {
    const last = opts.checkpoints[opts.checkpoints.length - 1];
    const safeOnes = opts.checkpoints.filter((c) => c.safe);
    const earlier = safeOnes.length > 0 ? safeOnes[safeOnes.length - 1] : null;
    const el = this.show(
      h(`<div class="screen center dim"><div class="card narrow fail"><div class="fail-badge">${tr`任务失败`}</div><h2>${opts.cause}</h2><p>${opts.detail}</p>
      ${last ? `<button class="btn primary" data-a="cp">${tr`从最近检查点继续（${last.label} · 耐久 ${Math.round(last.durability)}）`}</button>` : ''}
      ${earlier && earlier !== last ? `<button class="btn" data-a="earlier">${tr`从较早的安全检查点继续（${earlier.label}）`}</button>` : ''}
      ${last && last.durability < 30 ? `<button class="btn" data-a="safe">${tr`安全恢复（悬停状态，耐久至少 40）`}</button>` : ''}
      ${opts.load && on.load ? `<button class="btn${last ? '' : ' primary'}" data-a="load">${tr`读取存档（${opts.load}）`}</button>` : ''}
      ${opts.checkpoints.length > 1 ? `<button class="btn" data-a="cplist">${tr`选择检查点…`}</button>` : ''}
      <button class="btn" data-a="restart">${tr`从关卡起点重新开始`}</button>
      ${on.replay ? `<button class="btn" data-a="replay">${tr`看回放：刚才怎么了`}</button>` : ''}
      <button class="btn ghost" data-a="quit">${tr`退出到主菜单`}</button></div></div>`),
    );
    this.bind(el, {
      cp: () => on.checkpoint(last.index, 'exact'),
      earlier: () => earlier && on.checkpoint(earlier.index, 'exact'),
      safe: () => on.checkpoint(last.index, 'safe'),
      cplist: () => this.checkpointList(opts.checkpoints, on.checkpoint),
      restart: on.restart,
      replay: () => on.replay?.(),
      load: () => on.load?.(),
      quit: on.quit,
    });
  }

  result(opts: { map: MapDef; score: ScoreResult; best: boolean; time: number; landing: LandingMetrics | null; optional: Array<{ title: string; done: boolean }>; next: MapDef | null; tutorial: boolean ; medals?: string[] }, on: { replay?: () => void; again: () => void; maps: () => void; next: () => void; menu: () => void; credits?: () => void }): void {
    const s = opts.score;
    const rows = s.breakdown.map((b) => `<tr><td>${b.label}</td><td class="muted">${b.note ?? ''}</td><td class="num">${b.value > 0 ? '+' : ''}${b.value}</td></tr>`).join('');
    const el = this.show(
      h(`<div class="screen center dim"><div class="card wide result">
        <div class="res-head"><div><div class="hud-label">${opts.tutorial ? tr('训练完成') : tr('任务完成')}</div><h2>${opts.map.name}</h2></div><div class="rating r-${s.rating}">${opts.tutorial ? '✔' : s.rating}</div></div>
        ${opts.tutorial ? `<p>${tr`你已经掌握了起飞、加速、减速、转向、高度控制、悬停、侧风修正和安全降落。可以开始正式地图了！`}</p>` : ''}
        <table class="score">${rows}<tr class="total"><td>${tr`总分`}</td><td></td><td class="num">${s.total}</td></tr></table>
        ${opts.best && !opts.tutorial ? `<div class="newbest">${tr`新的最佳成绩！`}</div>` : ''}
        ${opts.medals?.length ? `<div class="newbest">${tr`获得勋章：`}${opts.medals.join(tr('、'))}</div>` : ''}
        ${!opts.next && !opts.tutorial ? `<p class="muted">${tr`这是最后一张图了。还想飞的话：换个天气和时段再飞一遍、把每张图都拿到 S，或者去休闲飞行看看大峡谷。`}</p>` : ''}
        <div class="res-grid">
          <div><span class="muted">${tr`最终降落`}</span><b>${opts.landing ? tr`${GRADE_LABEL[opts.landing.grade]} · 下降 ${opts.landing.descent.toFixed(1)} m/s · 漂移 ${opts.landing.horizontal.toFixed(1)} m/s · 偏移 ${opts.landing.offset.toFixed(1)} m` : '—'}</b></div>
          <div><span class="muted">${tr`用时（仅记录，不计分）`}</span><b>${fmtTime(opts.time)}</b></div>
          <div><span class="muted">${tr`可选任务`}</span><b>${opts.optional.map((o) => `${o.done ? '✔' : '○'} ${o.title}`).join('<br>') || '—'}</b></div>
        </div>
        <div class="btn-row">${opts.next ? `<button class="btn primary" data-a="next">${tr`下一张地图：${opts.next.name}`}</button>` : ''}${on.credits ? `<button class="btn primary" data-a="credits">${tr`制作人员名单`}</button>` : ''}${on.replay ? `<button class="btn" data-a="replay">${tr`看回放`}</button>` : ''}<button class="btn" data-a="again">${tr`再飞一次`}</button><button class="btn" data-a="maps">${tr`地图选择`}</button><button class="btn ghost" data-a="menu">${tr`主菜单`}</button></div>
      </div></div>`),
    );
    this.bind(el, { again: on.again, maps: on.maps, next: on.next, menu: on.menu, replay: () => on.replay?.(), credits: () => on.credits?.() });
  }

  help(bindings: Settings['bindings']): void {
    const k = (a: Action) => [...new Set(bindings[a].map(keyLabel))].join(' / ');
    // 手机、平板上只写屏幕上有的摇杆和按键：没有键盘，写一个“N”只会让人找不到
    const row = (acts: Action[], keys: string, desc: string) =>
      !this.touch || acts.every((a) => bindings[a].some(onTouchScreen)) ? `<tr><td>${keys}</td><td>${desc}</td></tr>` : '';
    const el = this.openModal(
      h(`<div class="modal"><div class="card wide"><div class="screen-head"><h2>${tr`操作说明`}</h2><button class="btn ghost" data-a="close">${tr`关闭`}</button></div>
      <div class="help-grid">
        <div><h3>${tr`基本操控`}</h3><table class="keys">
          ${row(['forward'], k('forward'), tr('机体前倾，逐渐加速'))}
          ${row(['back'], k('back'), tr('后倾减速，低速下缓慢后退'))}
          ${row(['left', 'right'], `${k('left')} / ${k('right')}`, tr('左/右转（自动协调机头方向与坡度）'))}
          ${row(['up'], k('up'), tr('爬升（增加升力）'))}
          ${row(['down'], k('down'), tr('下降（减小升力）'))}
          ${row(['strafeLeft', 'strafeRight'], `${k('strafeLeft')} / ${k('strafeRight')}`, tr('向左/右平移（悬停修正、侧风修正）'))}
          ${row(['hover'], k('hover'), tr('悬停辅助：逐渐减速并保持位置'))}
          ${row(['boost'], k('boost'), tr('使用已获得的动力增强'))}
          <tr><td>${this.touch ? tr('拖动屏幕') : tr('鼠标')}</td><td>${tr`观察四周（不控制飞机方向）`}</td></tr>
          ${row(['center'], k('center'), tr('视角回正'))}
          ${row(['view'], k('view'), tr('切换座舱 / 追尾 / 电影镜头（休闲飞行；任务和训练固定座舱视角）'))}
          ${row(['nav'], k('nav'), this.touch ? tr('切换导航目标（主线/可选任务）；分岔处也可以直接点路线卡片选推荐路线') : tr('切换导航目标（主线/可选任务）；分岔处切换推荐路线'))}
          ${row(['mapRange'], k('mapRange'), tr('切换座舱地图显示范围'))}
          ${row(['hud'], k('hud'), tr('HUD 显示：自动（平稳飞行时收起）/ 完整 / 隐藏（想看风景、截图的时候）'))}
          ${row(['cruise'], k('cruise'), tr('自动巡航（休闲飞行）：沿着景点自己飞，动任何飞行键就交回给你'))}
          ${row(['photo'], k('photo'), tr('截图：把这一帧存成图片，不带 HUD，暂停的时候也能拍。想挑机位、调焦距和曝光，暂停菜单里有拍照模式'))}
          ${row(['pause'], k('pause'), tr('暂停。暂停菜单里还有回放（电影镜头再放一遍刚才飞的）；休闲飞行还能换时段、换天气、跳到景点'))}
          ${row(['quickSave', 'quickLoad'], `${k('quickSave')} / ${k('quickLoad')}`, tr('存档 / 读档：随时存下这一刻，读档要连按两下（暂停菜单里也有这两个按钮）。飞到一半回主菜单、关掉网页，会自动存一份，主菜单“继续飞行”接着飞'))}
          ${this.touch ? '' : `<tr><td>${tr`回放里`}</td><td>${tr`${k('up')} 暂停 / 继续，${k('strafeLeft')} / ${k('strafeRight')} 退 / 进 5 秒，${k('center')} 慢放，${k('nav')} 拍这一帧（也可以用鼠标点下面的面板）`}</td></tr>`}</table></div>
        ${this.touch ? `<div><h3>${tr`手机和平板`}</h3><table class="keys">
          <tr><td>${tr`左边按住`}</td><td>${tr`出现左摇杆：上下爬升、下降，左右转向`}</td></tr>
          <tr><td>${tr`右边按住`}</td><td>${tr`出现右摇杆：上下前进、后退，左右平移`}</td></tr>
          <tr><td>${tr`中间拖动`}</td><td>${tr`转头看四周`}</td></tr>
          <tr><td>${tr`上面两边的键`}</td><td>${tr`暂停、切换视角（休闲飞行）、导航（任务）、视角回正、悬停、动力增强、自动巡航（休闲飞行）。悬停、巡航开着时键是亮的；手里没有动力增强时增强键是暗的，有好几次时写着次数`}</td></tr>
          <tr><td>${tr`拍照模式`}</td><td>${tr`暂停菜单里进：左摇杆升降，右摇杆前后左右挪机位，拖动屏幕转镜头`}</td></tr>
          <tr><td>${tr`存档 / 读档`}</td><td>${tr`在暂停菜单里。飞到一半切到别的应用、关掉网页，会自动存一份，主菜单“继续飞行”接着飞`}</td></tr></table>
          <p class="muted">${tr`超仿真要用鼠标按开关，只能在电脑上玩。`}</p>
          ${(globalThis as { __artifact?: boolean }).__artifact ? '' : `<p class="muted">${tr`iPhone 的 Safari 不能网页全屏：点分享 →“添加到主屏幕”，从主屏幕打开就是全屏（那里的存档和 Safari 里的分开存）。`}</p>`}</div>` : ''}
        <div><h3>${tr`手柄（Xbox / PS 布局）`}</h3><table class="keys">
          <tr><td>${tr`左摇杆`}</td><td>${tr`前后 = 机头俯仰，左右 = 转向`}</td></tr>
          <tr><td>${tr`右摇杆`}</td><td>${tr`转头看（速度在设置里调）`}</td></tr>
          <tr><td>LT / RT</td><td>${tr`下降 / 爬升（按得越深越快）`}</td></tr>
          <tr><td>LB / RB</td><td>${tr`向左 / 右平移`}</td></tr>
          <tr><td>A / B</td><td>${tr`悬停辅助 / 动力增强`}</td></tr>
          <tr><td>X / Y</td><td>${tr`切换视角（休闲飞行） / 视角回正`}</td></tr>
          <tr><td>${tr`十字键`}</td><td>${tr`上 导航目标，下 HUD，左右 地图范围`}</td></tr>
          <tr><td>${tr`菜单键 / 视图键`}</td><td>${tr`暂停 / 自动巡航`}</td></tr>
          <tr><td>${tr`按下右摇杆 / 左摇杆`}</td><td>${tr`截图 / 配平（超仿真）`}</td></tr>
          <tr><td>${tr`菜单里`}</td><td>${tr`十字键或左摇杆走，A 确认，B 返回，右摇杆滚动长页面`}</td></tr>
          <tr><td>${tr`拍照模式`}</td><td>${tr`摇杆、扳机、肩键挪机位，按住 B 走得快，十字键左右挑项目、上下调（焦距、曝光……），A 勾选，视图键收起面板`}</td></tr>
          <tr><td>${tr`回放`}</td><td>${tr`A 暂停 / 继续，LB / RB 退 / 进 5 秒，Y 慢放，X 换镜头，十字键上 拍这一帧，B 结束`}</td></tr>
          <tr><td>${tr`教学`}</td><td>${tr`说明页按 A 继续`}</td></tr>
          <tr><td>${tr`超仿真`}</td><td>${tr`屏幕中间有准星：右摇杆转头对准开关，A 往前拨、X 往回拨，按住 A / X 转旋钮`}</td></tr></table>
          <p class="muted">${tr`拿起手柄，提示里的按键就换成手柄上的；飞行中手柄断开会自动暂停。接了好几个手柄时，谁最后动听谁的。`}</p></div>
        <div><h3>${tr`飞行要点`}</h3><ul class="tips">
          <li>${tr`直升机有真实的重量和惯性：加速、减速、转弯都需要时间和空间，<b>高速时请提前减速</b>。`}</li>
          <li>${tr`升力来自旋翼，机身倾斜时升力方向也随之倾斜；急转弯需要更多动力，动力不足时会掉高度。`}</li>
          <li>${tr`风通过相对气流影响飞机：侧风会让飞机漂移，顶风降低地速、顺风增加地速。注意风向袋、旗帜、树木和右侧风速表。`}</li>
          <li>${tr`降落时看右下角“着陆辅助”：下降速度 ≤ 2.5 m/s、水平漂移 ≤ 2.5 m/s、姿态 ≤ 12° 且落在坪内才算安全着陆。`}</li>
          <li>${tr`耐久 70 以下性能逐渐下降，30 以下明显下降，但始终保留控制能力；可前往绿色维修坪或拾取绿色维修补给。`}</li>
          <li>${tr`Buff：黄色闪电 = 动力增强（储存后按 ${k('boost')} 使用）；蓝色六边形 = 免伤护盾（自动生效）；绿色十字 = 维修 +25。`}</li>
          <li>${tr`没有时间限制：可以慢慢探索、练习和欣赏风景。`}</li>
          <li>${tr`浏览器不允许网页拦截 Ctrl+W 等快捷键，所以默认键位里没有 Ctrl。在设置里改键时也请避开 Ctrl，否则和字母键一起按可能会关闭页面。`}</li>
        </ul></div>
      </div></div></div>`),
    );
    this.bind(el, { close: () => this.closeModal() });
  }

  /** 飞行记录：飞了多久、落了多少次、到过多少地方 */
  logbook(o: { seconds: number; landings: number; softest: number | null; photos: number; maps: Array<{ name: string; been: number; total: number; rating: string }>; medals?: Array<{ name: string; how: string; done: boolean; note: string }> }): void {
    const m = Math.floor(o.seconds / 60);
    const time = m >= 60 ? tr`${Math.floor(m / 60)} 小时 ${m % 60} 分` : tr`${m} 分钟`;
    const rows = o.maps.map((r) => `<tr><td>${r.name}</td><td class="muted">${r.rating ? tr`最佳 ${r.rating}` : ''}</td><td class="num">${r.been} / ${r.total}</td></tr>`).join('');
    const been = o.maps.reduce((a, r) => a + r.been, 0);
    const total = o.maps.reduce((a, r) => a + r.total, 0);
    const medals = o.medals ?? [];
    const el = this.openModal(
      h(`<div class="modal"><div class="card wide"><div class="screen-head"><h2>${tr`飞行记录`}</h2><button class="btn ghost" data-a="close">${tr`关闭`}</button></div>
      <div class="res-grid log-grid">
        <div><span class="muted">${tr`飞行时间`}</span><b>${time}</b></div>
        <div><span class="muted">${tr`平安落地`}</span><b>${tr`${o.landings} 次`}</b></div>
        <div><span class="muted">${tr`最轻的一次`}</span><b>${o.softest === null ? '—' : `${o.softest.toFixed(2)} m/s`}</b></div>
        <div><span class="muted">${tr`存下的照片`}</span><b>${tr`${o.photos} 张`}</b></div>
      </div>
      ${medals.length ? `<h3>${tr`勋章（${medals.filter((m) => m.done).length} / ${medals.length}）`}</h3><div class="medals">${medals.map((m) => `<div class="medal ${m.done ? 'on' : ''}"><i aria-hidden="true">${m.done ? '★' : '☆'}</i><span><b>${m.name}</b><small>${m.how}${m.note ? ` · ${m.note}` : ''}</small></span></div>`).join('')}</div>` : ''}
      <h3>${tr`到过的地方（${been} / ${total}）`}</h3>
      <table class="score">${rows}</table>
      <p class="muted">${tr`休闲飞行飞到一个地方就算到过。记录存在这个浏览器里。`}</p></div></div>`),
    );
    this.bind(el, { close: () => this.closeModal() });
  }

  /** env：运行环境那一行（浏览器、系统、WebGPU 还是 WebGL2、显卡），玩家反馈问题时附上 */
  about(on: { credits?: () => void; env?: string } = {}): void {
    const el = this.openModal(
      h(`<div class="modal"><div class="card wide"><div class="screen-head"><h2>${tr`关于与授权`}</h2><button class="btn ghost" data-a="close">${tr`关闭`}</button>${on.credits ? `<button class="btn" data-a="credits">${tr`制作人员名单`}</button>` : ''}</div>
      <p>${tr`<b>Rotor Trails（旋翼航迹）</b> — 第一人称拟真直升机闯关游戏。地形高度、仪表画面与音效由程序生成；驾驶舱、直升机外观、建筑与树木由本项目的 Blender 脚本建模。`}</p>
      <p>${tr`地形与建筑使用 Poly Haven 的 CC0 照片材质。建模参照照片仅用于结构与比例参考，不随游戏分发。`}</p>
      <p>${tr`“大峡谷”地图的高程来自 USGS 3D Elevation Program，影像来自 USDA National Agriculture Imagery Program（2023 年，经 USGS The National Map 分发），均为美国政府公有领域数据，courtesy of the U.S. Geological Survey。`}</p>
      <h3>${tr`第三方开源库`}</h3>
      <ul class="tips"><li>three.js — MIT License</li><li>${tr`Rapier（@dimforge/rapier3d-compat）— Apache License 2.0`}</li><li>${tr`开发工具：Vite（MIT）、TypeScript（Apache-2.0）、Vitest（MIT）`}</li></ul>
      <p class="muted">${tr`除大峡谷外，地图都是虚构地形，仅体现日本海湾、美国西南峡谷、亚马孙雨林、挪威峡湾、尼泊尔高山的地貌特色，不对应真实地理位置。`} <a href="./licenses.md" target="_blank" rel="noopener">${tr`第三方素材与开源许可`}</a></p>
      <p class="muted">${tr`版本 ${VERSION}。飞起来哪里别扭、哪里出了问题，欢迎告诉我们：`} ${inArtifact() ? `<a href="${FEEDBACK_URL}" target="_blank" rel="noopener">${tr`反馈问题和建议`}</a>` : `<button class="btn" data-a="feedback">${tr`反馈问题和建议`}</button> <a href="${FEEDBACK_URL}" target="_blank" rel="noopener">${tr`也可以在 GitHub 上提`}</a>`}</p>
      ${on.env ? `<p class="muted env-line">${tr`运行环境（反馈问题时请附上这一行）：`}<code>${escapeHtml(on.env)}</code></p>` : ''}</div></div>`),
    );
    this.bind(el, {
      close: () => this.closeModal(),
      credits: () => {
        this.closeModal(false);
        on.credits?.();
      },
      feedback: () => openFeedback('about', on.env),
    });
  }

  /**
   * 制作人员名单：盖在一段自动巡航的飞行上，从下往上慢慢走。走完（或者点“跳过”）停在最后一张卡片上：接着飞，或者回主菜单。
   * stats：这位玩家自己的飞行记录，写在名单最后
   */
  credits(stats: { seconds: number; landings: number; places: number }, on: { fly: () => void; menu: () => void }): void {
    const m = Math.floor(stats.seconds / 60);
    const time = m >= 60 ? tr`${Math.floor(m / 60)} 小时 ${m % 60} 分` : tr`${m} 分钟`;
    const block = (title: string, lines: string[]): string => `<section><h3>${title}</h3>${lines.map((l) => `<p>${l}</p>`).join('')}</section>`;
    const el = this.show(
      h(`<div class="screen credits-screen">
        <div class="credits-roll">
          <h1 class="logo">ROTOR TRAILS</h1>
          <div class="logo-sub">${tr`旋翼航迹`}</div>
          ${block(tr('设计与制作'), [AUTHOR])}
          ${block(tr('代码、建模脚本与声音合成'), [tr`${AUTHOR}，与 AI 编程助手协作`])}
          ${block(tr('大峡谷的地形与影像'), ['USGS 3D Elevation Program', 'USDA National Agriculture Imagery Program', tr('经 USGS The National Map 分发，美国政府公有领域数据')])}
          ${block(tr('照片材质'), ['Poly Haven (CC0)'])}
          ${block(tr('开源库与工具'), ['three.js · Rapier', 'Blender · Vite · TypeScript · Vitest'])}
          ${block(tr('感谢'), [tr('每一位试玩、挑毛病、提意见的人')])}
          <p class="credits-thanks">${tr`感谢你飞到这里。`}</p>
          ${m >= 1 ? `<p class="credits-stats">${tr`这一路你飞了 ${time}，平安落地 ${stats.landings} 次，到过 ${stats.places} 个地方。`}</p>` : ''}
        </div>
        <div class="credits-end hidden"><h2>${tr`没有时间限制。想飞的时候，再回来。`}</h2>
          <div class="btn-row"><button class="btn primary" data-a="fly">${tr`接着飞`}</button><button class="btn" data-a="menu">${tr`回主菜单`}</button></div></div>
        <button class="btn ghost credits-skip" data-a="skip">${tr`跳过`}</button>
      </div>`),
    );
    const roll = el.querySelector<HTMLElement>('.credits-roll')!;
    const end = el.querySelector<HTMLElement>('.credits-end')!;
    const skip = el.querySelector<HTMLElement>('.credits-skip')!;
    // 走多久看名单有多长：每秒 38 像素，读得过来
    const seconds = Math.max(20, (window.innerHeight + roll.scrollHeight) / 38);
    roll.style.animationDuration = `${seconds.toFixed(1)}s`;
    const finish = (): void => {
      if (!end.classList.contains('hidden')) return;
      roll.remove();
      skip.remove();
      end.classList.remove('hidden');
      end.querySelector<HTMLElement>('.primary')?.focus({ preventScroll: true });
    };
    roll.addEventListener('animationend', finish);
    skip.focus({ preventScroll: true });
    this.bind(el, { skip: finish, fly: on.fly, menu: on.menu });
  }

  /**
   * exportSave / checkSave / importSave：存档只在这个浏览器里，换电脑、清浏览器数据就没了，所以能导出成文件再导入。
   * 导入要点两次：选好文件先检查（checkSave），提示会覆盖，确认了才真的换（importSave，之后游戏重新加载）
   */
  settings(cur: Settings, on: { change: (s: Settings) => void; capture: (cb: (code: string) => void) => (() => void) | void; close: () => void; exportSave?: () => void | 'complete' | 'progress' | 'saved-only' | 'failed'; describeSave?: (text: string) => { completedMaps: number; flightCount: number | null; exportedAt: number | null } | null; checkSave?: (text: string) => 'ok' | 'invalid' | 'newer'; importSave?: (text: string) => void }): void {
    const s: Settings = structuredClone(cur);
    let tab = 'controls';
    let pendingImport: string | null = null;
    let fileReadVersion = 0;
    let comfortNotice = '';
    let pendingPreview: ReturnType<NonNullable<typeof on.describeSave>> = null;
    let saveNotice = '';
    const canFull = !this.touch && typeof document !== 'undefined' && document.fullscreenEnabled === true;
    let cancelCapture: (() => void) | void;
    let captureVersion = 0;
    let bindingNotice = tr('点一个键再按新键就换成新键；按 Delete 删掉这个备用键，按 Esc 取消。每个动作最多 3 个键。');
    const stopCapture = () => {
      captureVersion++;
      cancelCapture?.();
      cancelCapture = undefined;
    };
    const el = this.openModal(h(`<div class="modal"><div class="card wide settings"><div class="screen-head"><h2>${tr`设置`}</h2><button class="btn ghost" data-a="close">${tr('完成@@关闭设置的按钮')}</button></div>
      <div class="tabs" role="tablist" aria-label="${tr`设置分类`}"><button class="tab" id="settings-controls" role="tab" aria-controls="settings-panel" data-a="tab" data-t="controls">${tr`操作`}</button><button class="tab" id="settings-video" role="tab" aria-controls="settings-panel" data-a="tab" data-t="video">${tr`画面`}</button><button class="tab" id="settings-audio" role="tab" aria-controls="settings-panel" data-a="tab" data-t="audio">${tr`声音`}</button><button class="tab" id="settings-assist" role="tab" aria-controls="settings-panel" data-a="tab" data-t="assist">${tr`辅助与显示`}</button></div>
      <div class="tab-body" id="settings-panel" role="tabpanel"></div><p class="settings-save muted">${tr`设置自动保存到此浏览器`}</p></div></div>`), (notify) => { fileReadVersion++; stopCapture(); if (notify) on.close(); });
    const body = el.querySelector('.tab-body') as HTMLDivElement;
    const range = (key: keyof Settings, label: string, min: number, max: number, step: number, fmt: (v: number) => string) =>
      `<label class="set-row"><span>${label}</span><input type="range" data-k="${key}" min="${min}" max="${max}" step="${step}" value="${s[key] as number}"><em>${fmt(s[key] as number)}</em></label>`;
    const check = (key: keyof Settings, label: string, note = '') => `<label class="set-row"><span>${label}</span><input type="checkbox" data-k="${key}" ${s[key] ? 'checked' : ''}><em class="muted">${note}</em></label>`;
    const select = (key: keyof Settings, label: string, opts: Array<[string, string]>) =>
      `<label class="set-row"><span>${label}</span><select data-k="${key}">${opts.map(([v, l]) => `<option value="${v}" ${s[key] === v ? 'selected' : ''}>${l}</option>`).join('')}</select><em></em></label>`;
    const pct = (v: number) => `${Math.round(v * 100)}%`;
    const render = () => {
      el.querySelectorAll<HTMLElement>('.tab').forEach((t) => {
        const selected = t.dataset.t === tab;
        t.classList.toggle('sel', selected);
        t.setAttribute('aria-selected', String(selected));
        t.tabIndex = selected ? 0 : -1;
      });
      body.setAttribute('aria-labelledby', `settings-${tab}`);
      if (tab === 'controls') {
        const rows = (Object.keys(ACTION_LABEL) as Action[])
          .map((a) => `<div class="bind-row"><span>${ACTION_LABEL[a]}</span><div>${s.bindings[a].map((c, i) => `<button class="key" data-a="rebind" data-act="${a}" data-i="${i}" aria-label="${tr`${ACTION_LABEL[a]}：${escapeHtml(keyLabel(c))}，点击改键`}">${escapeHtml(keyLabel(c))}</button>`).join('')}${s.bindings[a].length < 3 ? `<button class="key add" data-a="rebind" data-act="${a}" data-i="${s.bindings[a].length}" aria-label="${tr`为${ACTION_LABEL[a]}添加备用按键`}" title="${tr`添加备用按键`}">${tr`＋`}</button>` : ''}</div></div>`)
          .join('');
        // 手机、平板：转头是手指拖，没有键盘可改（屏幕上的摇杆和按键是固定的）
        body.innerHTML =
          range('mouseSensitivity', this.touch ? tr('拖动转头灵敏度') : tr('鼠标灵敏度'), 0.1, 4, 0.05, (v) => v.toFixed(2)) +
          range('padSensitivity', tr('手柄转头速度（右摇杆）'), 0.3, 2.5, 0.05, (v) => v.toFixed(2)) +
          check('invertY', tr('视角上下反转')) +
          check('invertX', tr('视角左右反转')) +
          (this.touch
            ? `<p class="muted">${tr`手机、平板上用屏幕上的摇杆和按键，没有要改的键。接上手柄也能玩，键位见操作说明。`}</p>`
            : `<h3>${tr`按键绑定`} <button class="btn sm ghost" data-a="resetKeys">${tr`恢复默认`}</button></h3><p class="binding-notice" role="status">${escapeHtml(bindingNotice)}</p><div class="bind-list">${rows}</div>`);
      } else if (tab === 'video') {
        body.innerHTML =
          (canFull ? `<div class="set-row"><span>${tr`全屏显示`}</span><button type="button" class="btn sm" data-a="fullscreen">${document.fullscreenElement ? tr('退出全屏') : tr('进入全屏')}</button><em class="muted">${tr`也可以按 F11。全屏时 Esc 是暂停，按住 Esc 才退出全屏`}</em></div>` : '') +
          `<div class="comfort-preset"><h3>${tr`舒适显示`}</h3><p class="muted">${tr`容易晕 3D、或者对闪光敏感：一下关掉镜头震动、头部晃动、动态模糊和闪电闪光。只改画面，飞行手感和天气对飞机的影响不变。`}</p><button type="button" class="btn sm" data-a="comfort">${tr`一键关掉`}</button><p role="status">${escapeHtml(comfortNotice)}</p></div>` +
          select('quality', tr('画质'), (Object.keys(QUALITY) as Array<keyof typeof QUALITY>).map((q) => [q, QUALITY[q].label])) +
          select('flightFrameRate', tr('飞行帧率上限'), [['auto', tr('自动（触屏设备 30 帧）')], ['30', tr('30 帧（省电）')], ['60', tr('60 帧')], ['display', tr('跟随屏幕刷新率')]]) +
          check('autoQuality', tr('自动性能优化'), tr('持续掉帧时自动降低画质，最低档继续调整渲染分辨率。手动修改画质、光线追踪或分辨率后关闭，可在此重新开启。')) +
          check('rayTracing', tr('光线追踪'), tr('增加地形反弹光与金属反射，也会增加加载和渲染负担；低配设备建议关闭。')) +
          check('volumetric', tr('体积雾与光束'), tr('贴地薄雾、穿过树林与云缝的光束（丁达尔效应）；中画质及以上生效')) +
          range('renderScale', tr('渲染分辨率（中及以上使用时间超分，低画质直接缩放）'), 0.5, 1, 0.05, pct) +
          range('fov', tr('视野范围（FOV）'), 50, 100, 1, (v) => `${Math.round(v)}°`) +
          range('viewCenter', tr('座舱视点居中（0% = 右侧机长座位）'), 0, 1, 0.05, pct) +
          range('shake', tr('镜头震动强度'), 0, 1, 0.05, pct) +
          check('headMotion', tr('头部晃动（加速度引起）'), tr('关闭后机体的真实运动仍会反映在画面上')) +
          check('motionBlur', tr('动态模糊'), tr('中及以上画质，或开启光线追踪时生效；默认关闭')) +
          check('navGuides', tr('三维航线标记'), tr('在场景里显示光环和箭头，默认关闭（方向看 HUD 的菱形标记）')) +
          check('eyeAdapt', tr('人眼适应'), tr('看向明暗不同的地方时，曝光像眼睛一样慢慢调整；关闭后曝光固定。')) +
          check('lightning', tr('闪电闪光'), tr('对光敏感可关闭')) +
          `<p class="muted">${tr`低画质减少远景细节、阴影和雨滴数量，不改变碰撞、导航或物理难度。画面卡顿时，先降低画质或渲染分辨率，再关闭光线追踪。`}</p>` +
          // （界面没有单独的“字号”设置：浏览器自带的缩放就是，菜单和 HUD 会跟着重新排版）
          (this.touch ? '' : `<p class="muted">${tr`界面的字太小或太大：用浏览器自带的缩放，Ctrl 加 + 放大、Ctrl 加 − 缩小、Ctrl 加 0 还原（苹果电脑是 ⌘）。`}</p>`);
      } else if (tab === 'audio') {
        body.innerHTML = range('volMaster', tr('总音量'), 0, 1, 0.05, pct) + range('volEngine', tr('发动机与旋翼'), 0, 1, 0.05, pct) + range('volAmbience', tr('环境与天气'), 0, 1, 0.05, pct) + range('volAlerts', tr('告警与提示'), 0, 1, 0.05, pct) + range('volMusic', tr('背景音乐（菜单和休闲飞行）'), 0, 1, 0.05, pct);
      } else {
        // （“语言 / Language”这个标签不翻：不管现在是哪种语言，都要让人认得出这一项是什么）
        const langs: Array<[LangSetting, string]> = [['auto', tr('跟随浏览器')], ...LANGS.map((l): [LangSetting, string] => [l.id, l.name])];
        body.innerHTML =
          select('lang', '语言 / Language', langs) +
          `<p class="muted">${tr`换语言会重新加载游戏；飞行中改的话，回到主菜单时才换。`}</p>` +
          select('assist', tr('默认飞行辅助'), (Object.keys(ASSISTS) as AssistId[]).map((a) => [a, ASSISTS[a].label])) +
          `<p class="muted">${ASSISTS[s.assist].desc}</p>` +
          select('speedUnit', tr('HUD 速度单位'), [
            ['kmh', 'km/h'],
            ['kt', tr('节（kt）')],
            ['ms', 'm/s'],
          ]) +
          range('hudOpacity', tr('HUD 不透明度'), 0.3, 1, 0.05, pct) +
          check('hints', tr('显示操作提示'), tr('常规提示；教学与安全告警始终保留')) +
          (on.exportSave && on.checkSave && on.importSave
            ? `<h3>${tr`存档`}</h3><p class="muted">${tr`进度、设置和飞到一半的存档都只存在这个浏览器里。换电脑、换浏览器或者清理浏览器数据之前，先导出一份，到那边再导入。`}</p>
              <div class="btn-row save-row"><button type="button" class="btn sm" data-a="exportSave">${tr`导出存档`}</button><button type="button" class="btn sm" data-a="pickSave">${tr`导入存档…`}</button><input type="file" class="save-file" accept=".json,application/json" hidden></div>
              ${pendingImport !== null ? `<div class="save-preview"><p>${pendingPreview ? tr`通关的地图：${pendingPreview.completedMaps}` : ''}</p><p>${pendingPreview?.exportedAt !== null && pendingPreview?.exportedAt !== undefined ? tr`导出时间：${escapeHtml(new Date(pendingPreview.exportedAt).toLocaleString())}` : ''}</p><p>${pendingPreview?.flightCount !== null && pendingPreview?.flightCount !== undefined ? tr`飞到一半的存档：${pendingPreview.flightCount} 份` : tr`这份是旧版的存档文件，只有进度和设置；这个浏览器里飞到一半的存档会留着。`}</p></div><p class="warnbox save-confirm">${pendingPreview?.flightCount !== null && pendingPreview?.flightCount !== undefined ? tr`导入会换掉这个浏览器里的进度、设置和所有飞到一半的存档，然后重新加载游戏。` : tr`导入会覆盖现在的进度和设置，然后重新加载游戏。`} <button type="button" class="btn sm primary" data-a="confirmImport">${tr`确认导入`}</button> <button type="button" class="btn sm ghost" data-a="cancelImport">${tr`取消`}</button></p>` : ''}
              <p class="save-notice muted" role="status">${escapeHtml(saveNotice)}</p>`
            : '');
      }
    };
    render();
    el.querySelector('.tabs')?.addEventListener('keydown', (event) => {
      const e = event as KeyboardEvent;
      const tabs = Array.from(el.querySelectorAll<HTMLButtonElement>('.tab'));
      const current = tabs.indexOf(document.activeElement as HTMLButtonElement);
      if (current < 0 || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
      e.preventDefault();
      const index = e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : (current + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
      tabs[index].click();
      tabs[index].focus();
    });
    body.addEventListener('input', (e) => {
      const t = e.target as HTMLInputElement | HTMLSelectElement;
      const k = t.dataset.k as keyof Settings | undefined;
      if (!k) return;
      const rec = s as unknown as Record<string, unknown>;
      if (t instanceof HTMLInputElement && t.type === 'checkbox') rec[k] = t.checked;
      else if (t instanceof HTMLInputElement && t.type === 'range') {
        rec[k] = Number(t.value);
        const em = t.parentElement?.querySelector('em');
        if (em) em.textContent = k === 'fov' ? `${Math.round(Number(t.value))}°` : k === 'mouseSensitivity' || k === 'padSensitivity' ? Number(t.value).toFixed(2) : `${Math.round(Number(t.value) * 100)}%`;
      } else rec[k] = t.value;
      if (k === 'quality' || k === 'rayTracing' || k === 'renderScale') {
        s.autoQuality = false;
        const auto = body.querySelector<HTMLInputElement>('[data-k="autoQuality"]');
        if (auto) auto.checked = false;
      }
      on.change(structuredClone(s));
      if (k === 'assist') {
        render();
        body.querySelector<HTMLElement>('[data-k="assist"]')?.focus({ preventScroll: true });
      }
    });
    body.addEventListener('change', (e) => {
      const input = e.target as HTMLInputElement;
      if (!input.classList?.contains('save-file')) return;
      const file = input.files?.[0];
      if (!file) return;
      const request = ++fileReadVersion;
      const show = (notice: string, text: string | null): void => {
        if (!el.isConnected || request !== fileReadVersion) return;
        pendingPreview = text === null ? null : on.describeSave?.(text) ?? null;
        saveNotice = notice;
        pendingImport = text;
        if (tab === 'assist') {
          render();
          body.querySelector<HTMLElement>(text === null ? '[data-a="pickSave"]' : '[data-a="confirmImport"]')?.focus({ preventScroll: true });
        }
      };
      show(tr('正在读文件…'), null);
      // 选错了一个大文件：读进内存之前就不要了
      if (file.size > MAX_BACKUP_BYTES) return show(tr('这个文件太大了（存档文件不会超过 10 MB），没有读。现在的进度没有动。'), null);
      void file.text().then(
        (text) => {
          if (!el.isConnected || request !== fileReadVersion) return;
          const r = on.checkSave?.(text) ?? 'invalid';
          if (r === 'ok') show('', text);
          else show(r === 'newer' ? tr('这份存档来自更新的版本，现在这个版本读不了。刷新页面更新游戏后再导入。') : tr('这不是旋翼航迹的存档文件。'), null);
        },
        () => show(tr('文件读不出来，换一个再试。'), null),
      );
    });
    this.bind(el, {
      close: () => this.closeModal(),
      tab: (b) => {
        stopCapture();
        fileReadVersion++;
        tab = b.dataset.t!;
        pendingImport = null;
        pendingPreview = null;
        saveNotice = '';
        render();
      },
      fullscreen: () => {
        const done = (): void => {
          if (!el.isConnected || tab !== 'video') return;
          render();
          body.querySelector<HTMLElement>('[data-a="fullscreen"]')?.focus({ preventScroll: true });
        };
        if (document.fullscreenElement) void document.exitFullscreen().then(done, done);
        else {
          void document.documentElement.requestFullscreen({ navigationUI: 'hide' }).then(() => {
            // 全屏时让 Esc 留给游戏当暂停键（长按才退出全屏）；只有 Chrome、Edge 支持，别的浏览器照旧
            void (navigator as unknown as { keyboard?: { lock?: (keys: string[]) => Promise<void> } }).keyboard?.lock?.(['Escape'])?.catch(() => {});
            done();
          }, done);
        }
      },
      comfort: () => {
        s.shake = 0;
        s.headMotion = s.motionBlur = s.lightning = false;
        comfortNotice = tr('已关掉。下面每一项还能单独再打开。');
        on.change(structuredClone(s));
        render();
        body.querySelector<HTMLElement>('[data-a="comfort"]')?.focus({ preventScroll: true });
      },
      exportSave: () => {
        fileReadVersion++;
        const result = on.exportSave?.();
        saveNotice = result === 'failed' ? tr('没导出成功：浏览器没让下载。再试一次，或者看看浏览器的下载设置。') : result === 'progress' ? tr('已导出进度和设置；飞到一半的存档读不出来，没有放进去。') : result === 'saved-only' ? tr('已导出，但这一趟飞行没存上：文件里是之前存的。') : tr('已导出：存档文件在浏览器的下载文件夹里（进度、设置和飞到一半的存档都在里面）。');
        pendingImport = null;
        render();
        body.querySelector<HTMLElement>('[data-a="exportSave"]')?.focus({ preventScroll: true });
      },
      pickSave: () => body.querySelector<HTMLInputElement>('.save-file')?.click(),
      confirmImport: () => {
        if (pendingImport !== null) { fileReadVersion++; on.importSave?.(pendingImport); }
      },
      cancelImport: () => {
        fileReadVersion++;
        pendingImport = null;
        pendingPreview = null;
        saveNotice = '';
        render();
        body.querySelector<HTMLElement>('[data-a="pickSave"]')?.focus({ preventScroll: true });
      },
      resetKeys: () => {
        stopCapture();
        s.bindings = structuredClone(DEFAULT_BINDINGS);
        bindingNotice = tr('已恢复默认按键。');
        on.change(structuredClone(s));
        render();
        body.querySelector<HTMLElement>('[data-a="resetKeys"]')?.focus({ preventScroll: true });
      },
      rebind: (b) => {
        stopCapture();
        const act = b.dataset.act as Action;
        const i = Number(b.dataset.i);
        const version = captureVersion;
        render();
        b = body.querySelector<HTMLElement>(`[data-a="rebind"][data-act="${act}"][data-i="${i}"]`)!;
        b.textContent = tr('按下新按键…');
        b.classList.add('wait');
        b.focus({ preventScroll: true });
        const removable = i < s.bindings[act].length && s.bindings[act].length > 1;
        body.querySelector('.binding-notice')!.textContent = tr`正在修改“${ACTION_LABEL[act]}”：按下新按键${removable ? tr('，按 Delete 删掉这个键') : ''}，或按 Esc 取消。`;
        cancelCapture = on.capture((code) => {
          if (version !== captureVersion || !el.isConnected) return;
          cancelCapture = undefined;
          const conflict = (Object.keys(s.bindings) as Action[]).find((a) => a !== act && s.bindings[a].includes(code));
          if (code === 'Escape') {
            bindingNotice = tr('已取消改键，原按键保留。');
          } else if (code === 'Delete') {
            // 加错了的备用键删得掉；每个动作至少留一个键
            if (i >= s.bindings[act].length) bindingNotice = tr('已取消，没有添加按键。');
            else if (s.bindings[act].length <= 1) bindingNotice = tr`“${ACTION_LABEL[act]}”至少要留一个键：想换成别的键，直接按新键。`;
            else {
              s.bindings[act] = s.bindings[act].filter((_, j) => j !== i);
              bindingNotice = tr`已删掉，“${ACTION_LABEL[act]}”现在是 ${s.bindings[act].map(keyLabel).join(' / ')}。`;
              on.change(structuredClone(s));
            }
          } else if (conflict) {
            bindingNotice = tr`${keyLabel(code)} 已用于“${ACTION_LABEL[conflict]}”，请先修改该动作，或选用其他按键。原按键保留。`;
          } else if (/^(Control|Alt|Meta)/.test(code) || ['Tab', 'F5', 'F11', 'F12'].includes(code)) {
            bindingNotice = tr`${keyLabel(code)} 是浏览器或菜单快捷键，请选用字母、数字、方向键或 Shift。原按键保留。`;
          } else {
            const list = s.bindings[act].filter((_, j) => j !== i);
            list.splice(Math.min(i, list.length), 0, code);
            s.bindings[act] = Array.from(new Set(list)).slice(0, 3);
            bindingNotice = tr`“${ACTION_LABEL[act]}”已设为 ${s.bindings[act].map(keyLabel).join(' / ')}。`;
            on.change(structuredClone(s));
          }
          render();
          body.querySelector<HTMLElement>(`[data-a="rebind"][data-act="${act}"][data-i="${Math.min(i, s.bindings[act].length - 1)}"]`)?.focus({ preventScroll: true });
        });
      },
    });
  }
}
