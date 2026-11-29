import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';

// Run the actual classic script: this recovery UI must work even if **none**
// of the Vite modules arrive. No game/THREE imports are available here.
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const inline = html.match(/<script id="boot-ui">([\s\S]*?)<\/script>/)![1];
const legacy = html.match(/<script nomodule>([\s\S]*?)<\/script>/)![1];
function harness(address = 'https://example.com/game/?map=japan#run', earlyFailure = false) {
  vi.useFakeTimers();
  const url = new URL(address);
  const location = { protocol: url.protocol, search: url.search, href: url.href, reload: vi.fn(), assign: vi.fn() };
  const el = () => ({ textContent: '', hidden: false, onclick: () => {}, remove: vi.fn(), appendChild: vi.fn(), querySelector: () => bar });
  const bar = { hidden: false };
  const nodes = new Map<string, ReturnType<typeof el>>();
  const get = (id: string) => {
    if (!nodes.has(id)) nodes.set(id, el());
    return nodes.get(id)!;
  };
  const document = { documentElement: { lang: '' }, getElementById: get, querySelector: () => ({src: 'https://example.com/game/entry.js'}) };
  const localStorage = { getItem: () => '{"settings":{"lang":"ja"}}', setItem: vi.fn(), clear: vi.fn() };
  let onError: (e: { target: { tagName: string; type: string } }) => void;
  const window = { __rotorEntryFailed: earlyFailure, removeEventListener: vi.fn(), addEventListener: (name: string, cb: typeof onError) => { if (name === 'error') onError = cb; } } as unknown as Window;
  const context = { document, window, localStorage, location, navigator: { languages: ['en'] }, URLSearchParams, URL, setTimeout, clearTimeout };
  runInNewContext(inline, context);
  return { get, status: window.__rotorBoot!, location, localStorage, context, entryFails: () => onError({ target: { tagName: 'SCRIPT', type: 'module' } }) };
}
afterEach(() => vi.useRealTimers());

it('before any modules load an entry failure exposes a manual retry and never reloads itself', () => {
  const h = harness();
  h.entryFails();
  expect(h.get('boot-detail').textContent).toContain('起動できません');
  expect(h.get('boot-actions').hidden).toBe(false);
  vi.advanceTimersByTime(60000);
  expect(h.get('boot-detail').textContent).toContain('起動できません');
  expect(h.location.reload).not.toHaveBeenCalled();
  h.get('boot-retry').onclick();
  expect(h.location.reload).toHaveBeenCalledOnce();
  expect(harness(undefined, true).get('boot-actions').hidden).toBe(false);
});

it('a slow stage can finish naturally; its timer cannot relabel the next stage or interrupt the app', () => {
  const h = harness();
  h.status.stage('language');
  vi.advanceTimersByTime(24000);
  h.status.stage('physics');
  vi.advanceTimersByTime(2000);
  expect(h.get('boot-detail').hidden).toBe(true);
  vi.advanceTimersByTime(23000);
  expect(h.get('boot-msg').textContent).toContain('物理');
  expect(h.get('boot-actions').hidden).toBe(false);
  expect(h.get('boot-alternate').hidden).toBe(true);
  h.status.stage('graphics');
  h.status.handoff();
  vi.advanceTimersByTime(60000);
  expect(h.get('boot-splash').remove).toHaveBeenCalledOnce();
  expect(h.get('boot-actions').hidden).toBe(true);
  h.status.fail('scene failed');
  expect(h.get('app').appendChild).toHaveBeenCalledWith(h.get('boot-splash'));
  expect(h.get('boot-detail').textContent).toBe('scene failed');
  expect(h.get('boot-alternate').hidden).toBe(true);
});

it.each([['language', 'lang', 'zh'], ['graphics', 'backend', 'webgl']] as const)('manual %s fallback preserves the deep link and stored settings', (stage, key, value) => {
  const h = harness();
  h.status.stage(stage);
  vi.advanceTimersByTime(25000);
  expect(h.get('boot-alternate').hidden).toBe(false);
  h.get('boot-alternate').onclick();
  const next = new URL(h.location.assign.mock.calls[0][0]);
  expect([next.searchParams.get(key), next.searchParams.get('map'), next.hash]).toEqual([value, 'japan', '#run']);
  expect(h.localStorage.setItem).not.toHaveBeenCalled();
  expect(h.localStorage.clear).not.toHaveBeenCalled();
});

it('legacy and local file errors remain specific, with no useless retry after the watchdog period', () => {
  const old = harness();
  runInNewContext(legacy, old.context);
  const file = harness('file:///C:/rotor/index.html');
  vi.advanceTimersByTime(60000);
  expect(old.get('boot-detail').textContent).toContain('ブラウザは古い');
  expect(file.get('boot-detail').textContent).toContain('ウェブサーバー');
  expect(old.get('boot-actions').hidden).toBe(true);
  expect(file.get('boot-actions').hidden).toBe(true);
});
