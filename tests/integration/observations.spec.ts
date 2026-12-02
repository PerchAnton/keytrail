import { test, expect, type Page, type JSHandle, type Locator } from '@playwright/test';
import { Driver } from '../../src/browser/driver.js';
import { DEFAULTS } from '../../src/contracts/dialog.js';
import { tabsHtml, tabsContract } from '../fixtures/tabs.js';
import { AsyncLocalStorage } from 'node:async_hooks';

function trackStores(page: Page) {
  const original = page.evaluateHandle, issued: JSHandle[] = [];
  page.evaluateHandle = (async (...args: Parameters<typeof original>) => {
    const handle: JSHandle = await Reflect.apply(original, page, args); issued.push(handle); return handle;
  }) as typeof original;
  return { issued, restore: () => { page.evaluateHandle = original; } };
}
async function expectCleared(stores: JSHandle[]) {
  expect(stores).toHaveLength(1);
  expect(await stores[0]!.evaluate(store => (store as Map<number, Element[]>).size)).toBe(0);
}
async function expectDisposed(stores: JSHandle[]) {
  for (const store of stores) await expect(store.evaluate(value => !!value)).rejects.toThrow();
}

test('observation dispatch preserves the caller async context', async ({ page }) => {
  await page.setContent('<section><button>Open</button></section>');
  const root = { id: 'root', locator: page.locator('section') };
  const driver = new Driver(page, [root], root, { ...DEFAULTS }, performance.now());
  const context = new AsyncLocalStorage<object>(), token = {};
  const original = root.locator.evaluateAll;
  let calls = 0;
  root.locator.evaluateAll = (async (...args: Parameters<typeof original>) => {
    expect(context.getStore()).toBe(token); calls++;
    return original.apply(root.locator, args);
  }) as typeof original;
  try {
    await context.run(token, async () => {
      expect((await driver.snapshot()).present.has('root')).toBe(true);
      expect((await driver.snapshot()).present.has('root')).toBe(true);
    });
    expect(calls).toBe(2); expect(driver.steps).toHaveLength(0);
  } finally { root.locator.evaluateAll = original; await driver.dispose(); }
});

test('queued observation dispatch checks the budget before sending locator reads', async ({ page }) => {
  await page.setContent('<section><button>Open</button></section>');
  const root = { id: 'root', locator: page.locator('section') }, config = { ...DEFAULTS };
  const driver = new Driver(page, [root], root, config, performance.now());
  const stores = trackStores(page), original = root.locator.evaluateAll;
  try {
    await driver.snapshot();
    let calls = 0;
    root.locator.evaluateAll = (async (...args: Parameters<typeof original>) => {
      calls++; return original.apply(root.locator, args);
    }) as typeof original;
    // Expire the budget at the handoff, after snapshot entry but before dispatch.
    queueMicrotask(() => { config.scenarioTimeoutMs = 0; });
    await expect(driver.snapshot()).rejects.toMatchObject({ code: 'SCENARIO_TIMEOUT' });
    expect(calls).toBe(0); expect(driver.steps).toHaveLength(0);
    await expectCleared(stores.issued);
  } finally { root.locator.evaluateAll = original; await driver.dispose(); stores.restore(); }
  await expectDisposed(stores.issued);
});

test('a focus observation cannot combine two different instants', async ({ page }) => {
  await page.setContent('<section id="dialog"><button id="a">A</button><button id="b">B</button></section>');
  const a = { id: 'a', locator: page.locator('#a') }, b = { id: 'b', locator: page.locator('#b') };
  const dialog = { id: 'dialog', locator: page.locator('#dialog') };
  await a.locator.focus();
  let release!: () => void;
  const moved = new Promise<void>(resolve => { release = resolve; });
  const rootRead = dialog.locator.evaluateAll;
  dialog.locator.evaluateAll = (async (...args: Parameters<typeof rootRead>) => {
    await moved; return rootRead.apply(dialog.locator, args);
  }) as typeof rootRead;
  const move = async () => { await b.locator.focus(); release(); };
  // Move focus after one locator has populated its slot, before the atomic read.
  const evaluateAll = a.locator.evaluateAll;
  a.locator.evaluateAll = (async (...args: Parameters<typeof evaluateAll>) => {
    const value = await evaluateAll.apply(a.locator, args); await move(); return value;
  }) as typeof evaluateAll;
  const driver = new Driver(page, [a, b, dialog], dialog, { ...DEFAULTS }, performance.now());
  try {
    const state = await driver.snapshot();
    expect([...state.focused]).toEqual(['b']);
    expect(state.focus).toBe('b');
    expect(state.inside).toBe(true);
    expect(driver.steps).toHaveLength(0);
  } finally { await driver.dispose(); }
});

test('interaction observations re-resolve replaced tabs without inventing metadata', async ({ page }) => {
  await page.setContent(tabsHtml({ activation: 'manual' }));
  const contract = tabsContract(page, { activation: 'manual' });
  const driver = new Driver(page, [contract.tablist, ...contract.items.flatMap(i => [i.tab, i.panel])],
    contract.tablist, { ...DEFAULTS }, performance.now(), contract);
  try {
    const full = await driver.snapshot();
    expect(full.tabs).toMatchObject({ role: true, named: true, orientation: true });
    expect(full.tabs?.items).toHaveLength(3);
    await page.evaluate(() => {
      const old = document.querySelector('#tab-2')!, replacement = old.cloneNode(true) as HTMLElement;
      old.replaceWith(replacement);
      for (const tab of document.querySelectorAll<HTMLElement>('[role=tab]')) {
        tab.setAttribute('aria-selected', String(tab === replacement)); tab.tabIndex = tab === replacement ? 0 : -1;
      }
      for (const panel of document.querySelectorAll<HTMLElement>('[role=tabpanel]')) panel.hidden = panel.id !== 'panel-2';
      replacement.focus();
    });
    const state = await driver.snapshot('interaction');
    expect(state.focus).toBe('tab-2');
    expect(state.tabs).toEqual({ structure: true, selected: ['tab-2'], visiblePanels: ['panel-2'], selectionValid: true, roving: true });
    expect(driver.steps).toHaveLength(0);
  } finally { await driver.dispose(); }
});

test('interaction observations detect an added tab with fallback role tokens', async ({ page }) => {
  await page.setContent(tabsHtml({ activation: 'manual' }));
  const contract = tabsContract(page, { activation: 'manual' });
  const driver = new Driver(page, [contract.tablist, ...contract.items.flatMap(i => [i.tab, i.panel])],
    contract.tablist, { ...DEFAULTS }, performance.now(), contract);
  try {
    expect((await driver.snapshot('interaction')).tabs?.structure).toBe(true);
    await page.locator('#tabs').evaluate(root => root.insertAdjacentHTML('beforeend', '<button role="invalid tab" tabindex="-1">Extra</button>'));
    expect((await driver.snapshot('interaction')).tabs?.structure).toBe(false);
    expect(driver.steps).toHaveLength(0);
  } finally { await driver.dispose(); }
});

for (const scope of ['complete', 'interaction'] as const) {
  const label = scope === 'complete' ? 'complete' : 'manual';
test(`grouped ${label} reads resolve targets and roles in one fresh request`, async ({ page }) => {
  await page.setContent(tabsHtml({ activation: 'manual' }));
  const contract = tabsContract(page, { activation: 'manual' }), stores = trackStores(page);
  const driver = new Driver(page, [contract.tablist, ...contract.items.flatMap(i => [i.tab, i.panel])],
    contract.tablist, { ...DEFAULTS }, performance.now(), contract);
  const prototype = Object.getPrototypeOf(contract.tablist.locator) as Locator, original = prototype.evaluateAll;
  let calls = 0;
  prototype.evaluateAll = (async function (this: Locator, ...args: Parameters<typeof original>) {
    calls++;
    if (args[1] && !('slot' in (args[1] as object))) {
      expect(Object.keys(args[1] as object).sort()).toEqual(['scope', 'store']);
    }
    return original.apply(this, args);
  }) as typeof original;
  try {
    const first = await driver.snapshot(scope); calls = 0;
    const next = await driver.snapshot(scope);
    expect(calls).toBe(1);
    expect(next.tabs).toEqual(first.tabs); expect(next.observedAt).toBeGreaterThan(first.observedAt);
    await expectCleared(stores.issued);
    // Complete reads refresh the plan after keyboard actions and mutations.
    await driver.snapshot(); await driver.snapshot(scope); calls = 0;
    await driver.snapshot(scope); expect(calls).toBe(1);
  } finally { prototype.evaluateAll = original; await driver.dispose(); stores.restore(); }
  await expectDisposed(stores.issued);
});

for (const change of ['missing-target', 'missing-role', 'added-role'] as const) {
  test(`grouped ${label} reads detect ${change} without DOM mutations`, async ({ page }) => {
    await page.setContent(tabsHtml({ activation: 'manual' }));
    const originalContract = tabsContract(page, { activation: 'manual' }), getByRole = page.getByRole;
    const contract = { ...originalContract, items: originalContract.items.map((item, index) =>
      index === 0 && change === 'missing-target' ? { ...item, tab: { ...item.tab, locator: page.locator('#tab-0:not(:focus)') } } : item) };
    // A controlled live query changes membership on focus, without changing
    // attributes/tree/text. The mutation observer cannot substitute for queries.
    if (change !== 'missing-target') page.getByRole = ((...args: Parameters<typeof getByRole>) => args[0] === 'tab'
      ? page.locator('[role=tab]:not(:focus)') : getByRole.apply(page, args)) as typeof getByRole;
    if (change === 'added-role') await page.locator('#tab-0').focus();
    const driver = new Driver(page, [contract.tablist, ...contract.items.flatMap(i => [i.tab, i.panel])],
      contract.tablist, { ...DEFAULTS }, performance.now(), contract);
    try {
      await driver.snapshot(scope); await driver.snapshot(scope);
      await page.locator(change === 'added-role' ? '#after' : '#tab-0').focus();
      const state = await driver.snapshot(scope);
      expect(state.present.has(contract.items[0]!.tab.id)).toBe(change !== 'missing-target');
      expect(state.tabs?.structure).toBe(change === 'added-role');
      expect(driver.steps).toHaveLength(0);
    } finally { page.getByRole = getByRole; await driver.dispose(); }
  });
}

test(`grouped ${label} reads reject mutations between resolution and the atomic callback`, async ({ page }) => {
  await page.setContent(tabsHtml({ activation: 'manual' }));
  const contract = tabsContract(page, { activation: 'manual' });
  const driver = new Driver(page, [contract.tablist, ...contract.items.flatMap(i => [i.tab, i.panel])],
    contract.tablist, { ...DEFAULTS }, performance.now(), contract);
  const prototype = Object.getPrototypeOf(contract.tablist.locator) as Locator, original = prototype.evaluateAll;
  let injected = false;
  try {
    await driver.snapshot(scope); await driver.snapshot(scope);
    prototype.evaluateAll = (async function (this: Locator, ...args: Parameters<typeof original>) {
      if (!injected && args[1] && !('slot' in (args[1] as object))) {
        injected = true;
        const wrapper = new Function('nodes', 'arg', `nodes.find(node => node.id === 'tab-0').setAttribute('role', 'button');
          return (${args[0].toString()})(nodes, arg);`);
        return original.call(this, wrapper as (nodes: Element[], arg: unknown) => unknown, args[1]);
      }
      return original.apply(this, args);
    }) as typeof original;
    expect((await driver.snapshot(scope)).tabs?.structure).toBe(false);
    expect(injected).toBe(true);
  } finally { prototype.evaluateAll = original; await driver.dispose(); }
});

for (const change of ['extra-match', 'rebound', 'swapped-ids'] as const) {
  test(`grouped ${label} reads resolve the original locator after ${change}`, async ({ page }) => {
    await page.setContent(tabsHtml({ activation: 'manual' }));
    const contract = tabsContract(page, { activation: 'manual' });
    const original = page.locator('#tab-0'), other = page.locator('#tab-1');
    await original.evaluate(el => el.setAttribute('data-candidate', ''));
    const probe = { id: 'probe', locator: page.locator('[data-candidate]') };
    const driver = new Driver(page, [contract.tablist, probe, contract.items[0]!.panel],
      contract.tablist, { ...DEFAULTS }, performance.now(), contract);
    try {
      await original.focus();
      expect((await driver.snapshot(scope)).focus).toBe('probe');
      expect((await driver.snapshot(scope)).focus).toBe('probe');
      if (change === 'extra-match') {
        await other.evaluate(el => el.setAttribute('data-candidate', ''));
        await expect(driver.snapshot(scope)).rejects.toMatchObject({ code: 'TARGET_AMBIGUOUS' });
      } else if (change === 'rebound') {
        await original.evaluate(el => el.removeAttribute('data-candidate'));
        await other.evaluate(el => el.setAttribute('data-candidate', ''));
        expect((await driver.snapshot(scope)).focus).toBe('unknown');
        await other.focus();
        expect((await driver.snapshot(scope)).focus).toBe('probe');
      } else {
        await original.evaluate(el => {
          const other = document.getElementById('panel-0')!;
          [el.id, other.id] = [other.id, el.id];
        });
        // The CSS panel locator now resolves to nothing. The still-focused
        // original node remains the probe even though it carries the old panel ID.
        const state = await driver.snapshot(scope);
        expect(state.focus).toBe('probe');
        expect(state.present.has(contract.items[0]!.panel.id)).toBe(false);
      }
    } finally { await driver.dispose(); }
  });
}

}

test('replacement during observation is re-resolved and stored nodes are cleared', async ({ page }) => {
  await page.setContent('<section id="dialog"><button id="a">A</button></section>');
  const a = { id: 'a', locator: page.locator('#a') }, dialog = { id: 'dialog', locator: page.locator('#dialog') };
  const stores = trackStores(page), evaluateAll = a.locator.evaluateAll;
  let resolutions = 0, release!: () => void;
  const replaced = new Promise<void>(resolve => { release = resolve; });
  const rootRead = dialog.locator.evaluateAll;
  dialog.locator.evaluateAll = (async (...args: Parameters<typeof rootRead>) => {
    await replaced; return rootRead.apply(dialog.locator, args);
  }) as typeof rootRead;
  a.locator.evaluateAll = (async (...args: Parameters<typeof evaluateAll>) => {
    const value = await evaluateAll.apply(a.locator, args);
    if (++resolutions === 1) {
      await a.locator.evaluate(el => el.replaceWith(el.cloneNode(true)));
      await a.locator.focus(); release();
    }
    return value;
  }) as typeof evaluateAll;
  const driver = new Driver(page, [a, dialog], dialog, { ...DEFAULTS }, performance.now());
  try {
    const state = await driver.snapshot();
    expect([...state.focused]).toEqual(['a']); expect(state.inside).toBe(true);
    expect(resolutions).toBeGreaterThan(1);
    await expectCleared(stores.issued); expect(driver.steps).toHaveLength(0);
  } finally { await driver.dispose(); stores.restore(); }
  await expectDisposed(stores.issued);
});

test('an early resolution error awaits slower sibling reads before clearing stored nodes', async ({ page }) => {
  await page.setContent('<section id="dialog"><button>A</button><button>B</button></section>');
  const ambiguous = { id: 'ambiguous', locator: page.locator('button') };
  const slow = { id: 'slow', locator: page.locator('#dialog') };
  const stores = trackStores(page), evaluateAll = slow.locator.evaluateAll;
  let completed = false;
  slow.locator.evaluateAll = (async (...args: Parameters<typeof evaluateAll>) => {
    await new Promise(resolve => setTimeout(resolve, 30));
    const value = await evaluateAll.apply(slow.locator, args); completed = true; return value;
  }) as typeof evaluateAll;
  const driver = new Driver(page, [ambiguous, slow], slow, { ...DEFAULTS }, performance.now());
  try {
    await expect(driver.snapshot()).rejects.toMatchObject({ code: 'TARGET_AMBIGUOUS' });
    expect(completed).toBe(true); await expectCleared(stores.issued);
    await new Promise(resolve => setTimeout(resolve, 50)); await expectCleared(stores.issued);
    expect(driver.steps).toHaveLength(0);
  } finally { await driver.dispose(); stores.restore(); }
  await expectDisposed(stores.issued);
});

for (const context of ['main', 'iframe'] as const) test(`a rejected ${context} observation preserves its context diagnosis and releases handles`, async ({ page }) => {
  await page.setContent('<button id="main">Main</button><iframe srcdoc="<button>Inner</button>"></iframe>');
  await expect(page.frameLocator('iframe').locator('button')).toBeVisible();
  const target = { id: 'target', locator: context === 'main' ? page.locator('#main') : page.frameLocator('iframe').locator('button') };
  const stores = trackStores(page);
  // Ordinary transport failure stays a browser error. A foreign context is
  // rejected naturally when it tries to register with the main-document store.
  const evaluateAll = target.locator.evaluateAll;
  if (context === 'main') target.locator.evaluateAll = async () => { throw new Error('CANARY_transport'); };
  const driver = new Driver(page, [target], target, { ...DEFAULTS }, performance.now());
  try {
    await expect(driver.snapshot()).rejects.toMatchObject({ code: context === 'iframe' ? 'UNSUPPORTED_CONTEXT' : 'BROWSER_ERROR' });
    await expectCleared(stores.issued); expect(driver.steps).toHaveLength(0);
  } finally { target.locator.evaluateAll = evaluateAll; await driver.dispose(); stores.restore(); }
  await expectDisposed(stores.issued);
});

test('live locator bindings change even when the previous element remains connected', async ({ page }) => {
  await page.setContent('<section><button id="a" data-current>A</button><button id="b">B</button></section>');
  const target = { id: 'current', locator: page.locator('[data-current]') }, root = { id: 'root', locator: page.locator('section') };
  const stores = trackStores(page), driver = new Driver(page, [target, root], root, { ...DEFAULTS }, performance.now());
  try {
    await page.locator('#a').focus(); expect((await driver.snapshot()).focus).toBe('current');
    await page.evaluate(() => { document.querySelector('#a')!.removeAttribute('data-current'); document.querySelector('#b')!.setAttribute('data-current', ''); });
    expect((await driver.snapshot()).focus).toBe('unknown');
    await page.locator('#b').focus(); expect((await driver.snapshot()).focus).toBe('current');
    await page.locator('#b').evaluate(el => el.removeAttribute('data-current'));
    expect((await driver.snapshot()).present.has('current')).toBe(false);
    await expectCleared(stores.issued); expect(driver.steps).toHaveLength(0);
  } finally { await driver.dispose(); stores.restore(); }
  await expectDisposed(stores.issued);
});

test('an absent foreign target cannot reuse a main-document binding', async ({ page }) => {
  await page.setContent('<button id="main">Main</button><iframe srcdoc="<p>Empty</p>"></iframe>');
  const target = { id: 'target', locator: page.locator('#main') };
  const stores = trackStores(page), driver = new Driver(page, [target], target, { ...DEFAULTS }, performance.now());
  try {
    expect((await driver.snapshot()).present.has('target')).toBe(true);
    // Playwright can evaluate an empty frame-locator result in the main context.
    // No foreign element exists to classify; the result must remain unresolved.
    target.locator = page.frameLocator('iframe').locator('button');
    const state = await driver.snapshot();
    expect(state.present.size).toBe(0); expect(state.inside).toBe(false);
    await expectCleared(stores.issued); expect(driver.steps).toHaveLength(0);
  } finally { await driver.dispose(); stores.restore(); }
  await expectDisposed(stores.issued);
});
