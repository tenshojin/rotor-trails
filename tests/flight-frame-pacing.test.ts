import { afterEach, describe, it, expect, vi } from 'vitest';
import { FixedStepper } from '../src/core/stepper';
import { App } from '../src/game/app';
import { flightFrameLimit, FramePacer } from '../src/game/framePacing';
import { sanitizeSettings } from '../src/game/settings';
import { markerRatio } from '../src/ui/hud';

afterEach(() => vi.unstubAllGlobals());

describe('flight presentation', () => {
  it('samples the live controls at 120 Hz, steps flight at 60 Hz and draws a full second of animation at 30 Hz', () => {
    vi.stubGlobal('document', { hidden: false });
    const noop = () => {};
    const run = Object.assign(Object.create(App.prototype), {
      state: 'playing', touchDisplay: true, settings: sanitizeSettings({}), last: 0, t: 0, frames: 0, fpsT: 0,
      pendingVisualDt: 0, presentation: new FramePacer(), stepper: new FixedStepper(1 / 60),
      session: { state: 'running', step: vi.fn(), drainEvents: () => [] },
      input: { active: true, pad: {}, pollPad: vi.fn() }, view: { rig: { mode: 'chase' }, render: vi.fn() },
      hud: { update: vi.fn() }, root: { classList: { toggle: noop } }, audio: { update: noop },
      readInput: vi.fn(), handleEvents: noop, recordTape: noop, stepPhoto: noop, replayKeys: noop, stepReplay: noop,
      listenForWalls: noop, listenFromCamera: noop, watchPlaces: noop, audioState: noop, watchFrameRate: noop,
    });
    for (let i = 1; i <= 120; i++) run.tick(i * 1000 / 120);
    expect(run.input.pollPad).toHaveBeenCalledTimes(120);
    expect(run.readInput).toHaveBeenCalledTimes(120);
    expect(run.session.step).toHaveBeenCalledTimes(60);
    expect(run.view.render).toHaveBeenCalledTimes(30);
    expect(run.hud.update).toHaveBeenCalledTimes(30);
    expect(run.fps).toBeCloseTo(30, 0);
    const visualSeconds = run.view.render.mock.calls.reduce((total: number, args: [unknown, { dt: number }]) => total + args[1].dt, 0);
    expect(visualSeconds + run.pendingVisualDt).toBeCloseTo(1);
  });
  it.each([60, 90, 120, 144])('presents 30 frames per second on a %i Hz screen without reducing simulation frequency', hz => {
    const sim = new FixedStepper(1 / 60);
    const presentation = new FramePacer();
    let steps = 0, frames = 0;
    for (let i = 1; i <= hz * 5; i++) {
      steps += sim.advance(1 / hz);
      if (presentation.due(i * 1000 / hz, 30)) frames++;
    }
    expect(steps).toBe(300);
    expect(frames).toBe(150);
  });

  it('does not skip a frame on a device slower than the limit, or burst to catch up after a stall', () => {
    const pacer = new FramePacer();
    for (let i = 0; i < 15; i++) expect(pacer.due(i * 1000 / 15, 30)).toBe(true);
    expect(pacer.due(60100, 30)).toBe(true);
    expect(pacer.due(60101, 30)).toBe(false);
    // Pausing/uncapping for graphics warm-up then going back to flight is immediate.
    expect(pacer.due(60102, 0)).toBe(true);
    expect(pacer.due(60103, 30)).toBe(true);
  });

  it('selects touch defaults for older saves and preserves explicit preferences across devices', () => {
    const stored = sanitizeSettings({ flightFrameRate: 'invalid' });
    expect(flightFrameLimit(stored.flightFrameRate, true)).toBe(30);
    expect(flightFrameLimit(stored.flightFrameRate, false)).toBe(0);
    expect(flightFrameLimit(sanitizeSettings({ flightFrameRate: '60' }).flightFrameRate, true)).toBe(60);
    expect(flightFrameLimit(sanitizeSettings({ flightFrameRate: 'display' }).flightFrameRate, true)).toBe(0);
  });

  it('bounds the fullscreen marker layer on a Retina tablet and retains the finer budget at manual Ultra', () => {
    const w = 1366, h = 1024;
    const low = markerRatio(w, h, 2, 'low');
    expect(low * low * w * h).toBeCloseTo(1920 * 1080);
    expect(markerRatio(w, h, 2, 'ultra')).toBe(2);
    expect(markerRatio(844, 390, 2, 'low')).toBe(2);
  });
});
