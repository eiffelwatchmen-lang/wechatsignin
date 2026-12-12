import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const source = fs.readFileSync(path.resolve(import.meta.dirname, '../src/public/app.js'), 'utf8');

function browser(pathname = '/screen/lottery') {
  const app = { innerHTML: '' };
  const masks = [];
  const selectors = new Map([['#app', app]]);
  const events = new Map();
  const timers = [];
  const stopLabel = { textContent: '' };
  selectors.set('#screenPrize', { value: 'first', addEventListener() {} });
  selectors.set('#screenCount', { value: '2' });
  selectors.set('#drawStopButton', { querySelector: () => stopLabel, addEventListener() {} });
  selectors.set('#drawLiveStatus', { textContent: '' });
  selectors.set('#loginForm', { addEventListener() {} });
  const context = vm.createContext({
    document: {
      querySelector: (selector) => selectors.get(selector) || null,
      querySelectorAll: () => [],
      addEventListener() {},
      createElement: () => ({ innerHTML: '', querySelectorAll: () => [], querySelector: () => ({ addEventListener() {} }) }),
      body: { appendChild: (mask) => masks.push(mask) }
    },
    window: {
      location: { pathname },
      innerWidth: 1440,
      innerHeight: 900,
      addEventListener() {},
      requestAnimationFrame() {},
      setInterval: (fn) => timers.push(fn),
      clearInterval() {}
    },
    performance: { now: () => 2500 },
    io: () => ({ on: (event, callback) => events.set(event, callback) }),
    CSS: { escape: (value) => value },
    btoa: (value) => Buffer.from(value, 'binary').toString('base64')
  });
  vm.runInContext(source, context);
  vm.runInContext(`state = {
    accessRole: 'screen',
    config: {},
    attendees: [{ id: 'a', name: '嘉宾甲' }, { id: 'b', name: '嘉宾乙' }, { id: 'c', name: '嘉宾丙' }],
    prizes: [
      { id: 'first', name: '一等奖', quantity: 3, drawCount: 2, animation: 'sphere' },
      { id: 'second', name: '二等奖', quantity: 5, drawCount: 1, animation: 'wall' },
      { id: 'third', name: '三等奖', quantity: 10, drawCount: 1, animation: 'orbit' }
    ],
    winners: [], checkinUrl: 'http://example.test/checkin'
  };`, context);
  return { context, app, masks, selectors, timers, events, run: (code) => vm.runInContext(code, context) };
}

test('check-in and lottery have independent display routes', () => {
  const checkin = browser('/screen/checkin');
  checkin.context.render();
  assert.match(checkin.app.innerHTML, /签到头像墙/);
  assert.match(checkin.app.innerHTML, /签到二维码/);
  assert.doesNotMatch(checkin.app.innerHTML, /id="drawButton"|id="prizeResults"/);
  assert.match(checkin.app.innerHTML, /qr-resize-handle/);
  assert.doesNotMatch(checkin.app.innerHTML, /shapeButton|backAdminButton|data-drag-key|\/screen\/settings/);

  for (const route of ['/screen/lottery', '/screen']) {
    const lottery = browser(route);
    lottery.context.render();
    assert.match(lottery.app.innerHTML, /id="drawButton"/);
    assert.match(lottery.app.innerHTML, /id="prizeResults"/);
    assert.doesNotMatch(lottery.app.innerHTML, /签到二维码|最近签到/);
    assert.doesNotMatch(lottery.app.innerHTML, /backAdminButton|data-drag-key|\/screen\/settings/);
  }
});

test('the admin can distinguish paused check-in from missing WeChat configuration', () => {
  const ui = browser('/admin');
  ui.run(`state.accessRole = 'admin'; state.config.checkinEnabled = false;`);
  ui.context.render();
  assert.match(ui.app.innerHTML, /签到已暂停/);
  assert.match(ui.app.innerHTML, /开始签到/);
  ui.run(`state.config.checkinEnabled = true; state.deployment = 'public'; state.wechat = { ready: false };`);
  ui.context.render();
  assert.match(ui.app.innerHTML, /暂停签到/);
  assert.match(ui.app.innerHTML, /微信授权未配置/);
});

test('QR layouts fit the current viewport and clamp oversized or negative input', () => {
  const ui = browser('/screen/checkin');
  assert.equal(ui.context.qrLayout(900, -200, -200).qrSize, 480);
  assert.equal(ui.context.qrLayout(900, -200, -200).qrPosition.x, 0);
  ui.run(`window.innerWidth = 390; window.innerHeight = 844;`);
  const layout = ui.context.qrLayout(480, 4000, 4000);
  assert.ok(layout.qrPosition.x + layout.qrSize <= 390);
  assert.ok(layout.qrPosition.y + layout.qrSize + 34 <= 844);
});

test('QR saves use the limited layout endpoint and restore the layout after a failed save', async () => {
  const ui = browser('/screen/checkin');
  ui.context.location = { pathname: '/screen/checkin' };
  ui.run(`
    state.config = { qrSize: 106, qrPosition: { x: 50, y: 28 }, eventTitle: '保留标题' };
    toast = () => {};
    renderCheckinScreen = () => {};
    api = async (path, options) => {
      if (path !== '/api/screen/qr-layout' || options.method !== 'PUT') throw new Error('wrong endpoint');
      return options.body;
    };
  `);
  await ui.context.saveQrLayout({ qrSize: 230, qrPosition: { x: 860, y: 40 } });
  assert.equal(ui.run('state.config.qrSize'), 230);
  ui.run(`api = async () => { throw new Error('Network unavailable'); };`);
  await ui.context.saveQrLayout({ qrSize: 320, qrPosition: { x: 1200, y: 400 } });
  assert.equal(ui.run('state.config.qrSize'), 230);
  assert.equal(ui.run('state.config.qrPosition.x'), 860);
  assert.equal(ui.run('state.config.eventTitle'), '保留标题');
  assert.equal(ui.run('qrSaving'), false);
});

test('settings stay inside the admin shell without a second password', () => {
  const ui = browser('/admin');
  ui.run(`state.accessRole = 'admin'; activeAdminTab = 'settings';`);
  ui.context.render();
  assert.match(ui.app.innerHTML, /class="admin-shell"/);
  assert.match(ui.app.innerHTML, /data-tab="settings" class="active"/);
  assert.match(ui.app.innerHTML, /id="settingsForm"/);
  assert.match(ui.app.innerHTML, /name="qrSize"/);
  assert.match(ui.app.innerHTML, /name="logoX"/);
  assert.doesNotMatch(ui.app.innerHTML, /settingsUnlockForm|大屏设置密码|锁定设置/);
  for (const field of ['checkinMusic', 'lotteryMusic', 'drawMusic', 'resultMusic']) {
    assert.match(ui.app.innerHTML, new RegExp(`name="${field}" type="file"`));
  }
  assert.doesNotMatch(ui.app.innerHTML, /class="settings-page"|href="\/screen\/settings"/);
});

test('live sign-ins update admin counts without replacing the settings draft', () => {
  const ui = browser('/admin');
  ui.run(`state.accessRole = 'admin'; state.hasSettingsAccess = true; activeAdminTab = 'settings';`);
  ui.context.render();
  const original = ui.app.innerHTML;
  const draft = { innerHTML: 'Unsaved settings' };
  const count = { textContent: '3' };
  ui.selectors.set('#adminPanel', draft);
  ui.selectors.set('#adminCheckinCount', count);
  ui.context.connectSocket();
  const next = ui.run(`({ ...state, attendees: [...state.attendees, { id: 'new', name: '新签到' }] })`);
  ui.events.get('state')(next);
  assert.equal(ui.app.innerHTML, original);
  assert.equal(draft.innerHTML, 'Unsaved settings');
  assert.equal(count.textContent, 4);
  assert.equal(ui.run('state.attendees.length'), 4);
});

test('screen branding is empty by default but still supports an uploaded logo', () => {
  for (const pathname of ['/screen/checkin', '/screen/lottery']) {
    const ui = browser(pathname);
    ui.context.render();
    assert.doesNotMatch(ui.app.innerHTML, /class="screen-logo"|class="brand-mark"|活动现场/);
    ui.run(`state.config.logoUrl = '/uploads/logo-test.png';`);
    ui.context.render();
    assert.match(ui.app.innerHTML, /src="\/uploads\/logo-test.png" alt="活动 Logo"/);
    assert.doesNotMatch(ui.app.innerHTML, /class="brand-mark"|活动现场/);
  }
});

test('the winner presentation never labels a fixed winner', () => {
  const ui = browser();
  ui.context.showWinnerModal({ name: '一等奖' }, [{ name: '嘉宾甲', nickname: 'kiki', fixed: true }]);
  assert.match(ui.masks[0].innerHTML, /嘉宾甲/);
  assert.doesNotMatch(ui.masks[0].innerHTML, /内定|winner-fixed/);
});

test('recent check-ins are removed while the wall, count and admin arrival animation remain', () => {
  const live = browser('/screen/checkin');
  live.context.render();
  assert.doesNotMatch(live.app.innerHTML, /checkin-arrival/);
  live.context.connectSocket();
  const next = live.run(`({ ...state, attendees: [...state.attendees, { id: 'new', name: '新签到来宾' }] })`);
  live.events.get('state')(next);
  assert.doesNotMatch(live.app.innerHTML, /最近签到|recent-checkin/);
  assert.match(live.app.innerHTML, /<strong>4<\/strong> 位/);
  assert.match(live.app.innerHTML, /签到头像墙/);
  live.events.get('state')(next);
  assert.doesNotMatch(live.app.innerHTML, /checkin-arrival/);
  const admin = browser('/admin');
  admin.run(`state.accessRole = 'admin';`);
  admin.context.connectSocket();
  admin.events.get('state')({ ...next, accessRole: 'admin' });
  assert.match(admin.app.innerHTML, /<tr class="checkin-arrival" data-checkin-id="new"/);
});

test('the check-in sphere projects rotating avatars with depth', () => {
  const ui = browser('/screen/checkin');
  const sphere = ui.context.spatialAvatarPoints(18, 'sphere');
  assert.equal(sphere.length, 18);
  assert.ok(sphere.every(({ x, y, z }) => Math.abs(Math.hypot(x, y, z) - 1) < 1e-10));
  const point = { x: 1, y: 0, z: 0 };
  const side = ui.context.projectAvatarPoint(point, 0, 1);
  const front = ui.context.projectAvatarPoint(point, -1, 0);
  const back = ui.context.projectAvatarPoint(point, 1, 0);
  assert.notEqual(side.x, front.x);
  assert.ok(front.scale > back.scale);
  assert.ok(front.opacity > back.opacity);
  assert.ok(front.depth > back.depth);
  assert.ok(front.scale > 1.5 && back.scale < 0.8);
});

test('sphere and orbit geometry do not depend on the QR position or size', () => {
  for (const mode of ['sphere', 'orbit']) {
    for (const count of [1, 5, 200]) {
      const ui = browser('/screen/checkin');
      const properties = {};
      const nodes = Array.from({ length: count }, () => ({ style: {} }));
      const stage = {
        clientWidth: 1440, clientHeight: 900,
        getBoundingClientRect: () => ({ left:0, top:0, right:1440, bottom:900 }),
        classList: { add() {}, remove() {}, toggle() {} },
        style: { setProperty: (key, value) => { properties[key] = value; } },
        querySelectorAll: () => nodes
      };
      ui.selectors.set('#avatarStage', stage);
      ui.run(`state.config.wallMode = '${mode}'; state.attendees = Array.from({length:${count}}, (_, i) => ({id:String(i), name:'来宾'+i}));`);
      let initial;
      for (const rect of [null, {left:30, top:20, right:230, bottom:254}, {left:1100, top:20, right:1420, bottom:374}, {left:750, top:10, right:1230, bottom:524}]) {
        if (rect) ui.selectors.set('.qr-card', { getBoundingClientRect: () => rect });
        else ui.selectors.delete('.qr-card');
        ui.context.paintAvatarStage();
        const geometry = { x:properties['--scene-x'], y:properties['--scene-y'], diameter:properties['--scene-diameter'], size:properties['--avatar-size'], transforms:nodes.map(node => node.style.transform) };
        if (!initial) initial = geometry;
        else assert.deepEqual(geometry, initial);
      }
      assert.equal(properties['--scene-x'], '720px');
    }
  }
});

test('QR saves and remote layout updates preserve the running scene, including rollback', async () => {
  const ui = browser('/screen/checkin');
  const properties = {};
  const page = { style: { setProperty() {} } };
  const card = { style: { setProperty: (key, value) => { properties[key] = value; } }, closest: () => page };
  ui.selectors.set('.qr-card', card);
  ui.selectors.set('.checkin-display-page', page);
  ui.context.location = { pathname: '/screen/checkin' };
  let renders = 0;
  ui.context.renderCheckinScreen = () => { renders += 1; };
  ui.context.api = async (url, options) => options.body;
  ui.context.toast = () => {};
  ui.run('spatialRotationFrame = 42;');
  await ui.context.saveQrLayout({ qrSize:220, qrPosition:{x:1000,y:80} });
  assert.equal(card.style.left, '1000px');
  assert.equal(properties['--qr-size'], '220px');
  assert.equal(renders, 0);
  ui.context.connectSocket();
  ui.events.get('state')(ui.run('({...state, config:{...state.config, qrPosition:{x:20,y:80}}})'));
  assert.equal(card.style.left, '20px');
  assert.equal(renders, 0);
  ui.context.api = async () => { throw new Error('Save failed'); };
  await ui.context.saveQrLayout({ qrSize:320, qrPosition:{x:900,y:80} });
  assert.equal(card.style.left, '20px');
  assert.equal(properties['--qr-size'], '220px');
  assert.equal(ui.run('spatialRotationFrame'), 42);
  assert.equal(renders, 0);
  ui.events.get('state')(ui.run('({...state, attendees:[...state.attendees,{id:"new",name:"新来宾"}]})'));
  assert.equal(renders, 1);
  const beforeDrag = ui.run('({...state})');
  ui.run('state = {...state, attendees:[...state.attendees,{id:"during-drag",name:"拖动时签到"}]};');
  ui.context.api = async (url, options) => options.body;
  await ui.context.saveQrLayout({ qrSize:220, qrPosition:{x:1000,y:80} }, beforeDrag);
  assert.equal(renders, 2);
});

test('check-in defaults to orbit without switching modes at participant-count thresholds', () => {
  const ui = browser('/screen/checkin');
  for (const count of [0, 1, 4, 35, 36, 200, 520]) {
    assert.equal(ui.context.getVisualWallMode(undefined, count), 'orbit');
    assert.equal(ui.context.getVisualWallMode('invalid', count), 'orbit');
    for (const mode of ['orbit', 'sphere', 'wall', 'text']) assert.equal(ui.context.getVisualWallMode(mode, count), mode);
  }
});

test('the default orbit keeps scheduling rotation frames for one, four and many attendees', () => {
  for (const count of [1, 4, 36, 200]) {
    const ui = browser('/screen/checkin');
    const classes = new Set();
    const frames = [];
    const nodes = Array.from({ length: count }, () => ({ style: {} }));
    ui.context.window.matchMedia = () => ({ matches: true });
    ui.context.window.requestAnimationFrame = (callback) => { frames.push(callback); return frames.length; };
    ui.context.window.cancelAnimationFrame = () => {};
    ui.selectors.set('#avatarStage', {
      clientWidth: 1280, clientHeight: 720,
      classList: {
        add: (...names) => names.forEach((name) => classes.add(name)),
        remove: (...names) => names.forEach((name) => classes.delete(name)),
        toggle: (name, enabled) => enabled ? classes.add(name) : classes.delete(name)
      },
      style: { setProperty() {} },
      querySelectorAll: () => nodes
    });
    ui.run(`state.attendees = Array.from({ length: ${count} }, (_, index) => ({ id: String(index), name: '测试嘉宾' }));`);
    ui.context.paintAvatarStage();
    assert.ok(classes.has('orbit'));
    assert.ok(classes.has('is-spatial'));
    assert.equal(frames.length, 1);
    const initial = nodes.map((node) => node.style.transform);
    frames.shift()(5000);
    assert.equal(frames.length, 1);
    assert.ok(nodes.some((node, index) => node.style.transform !== initial[index]));
    assert.equal(ui.run('state.attendees.length'), count);
  }
});

test('check-in sphere and orbit keep moving with reduced or unknown motion preferences', () => {
  for (const preference of ['reduce', 'unsupported', 'unavailable']) {
    const ui = browser('/screen/checkin');
    if (preference !== 'unavailable') {
      ui.context.window.matchMedia = (query) => ({
        matches: preference === 'reduce' && query === '(prefers-reduced-motion: reduce)'
      });
    }
    const frames = new Map();
    let frameId = 0;
    ui.context.window.requestAnimationFrame = (fn) => { frames.set(++frameId, fn); return frameId; };
    ui.context.window.cancelAnimationFrame = (id) => frames.delete(id);
    const nodes = Array.from({ length: 18 }, () => ({ style: {} }));
    ui.selectors.set('#avatarStage', {
      clientWidth: 1280, clientHeight: 720,
      classList: { add() {}, remove() {}, toggle() {} },
      style: { setProperty() {} },
      querySelectorAll: () => nodes
    });
    ui.run(`state.attendees = Array.from({ length: 18 }, (_, i) => ({ id: String(i), name: '来宾' + i }));`);
    for (const mode of ['orbit', 'sphere']) {
      ui.run(`state.config.wallMode = '${mode}';`);
      ui.context.paintAvatarStage();
      for (const time of [3000, 3500]) {
        assert.equal(frames.size, 1, `${preference} / ${mode} should have one active loop`);
        const before = nodes.map((node) => node.style.transform);
        const [id, callback] = frames.entries().next().value;
        frames.delete(id);
        callback(time);
        assert.ok(nodes.every((node, i) => node.style.transform !== before[i]));
      }
    }
    ui.context.stopSpatialRotation();
    assert.equal(frames.size, 0);
  }
});

test('a spherical draw uses the selected prize animation instead of the check-in wall layout', () => {
  const ui = browser();
  const classes = new Set();
  const stage = {
    clientWidth: 1440,
    clientHeight: 900,
    classList: {
      add: (...names) => names.forEach((name) => classes.add(name)),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      toggle: (name, enabled) => enabled ? classes.add(name) : classes.delete(name)
    },
    style: { setProperty() {} },
    querySelectorAll: () => []
  };
  ui.selectors.set('#avatarStage', stage);
  ui.run("state.config.wallMode = 'wall'; drawState.rolling = true;");
  ui.context.paintAvatarStage();
  assert.ok(classes.has('sphere'));
  assert.ok(classes.has('is-spatial'));
  assert.match(stage.innerHTML, /data-attendee-id="a"/);
  const highlighted = new Set();
  ui.selectors.set('[data-attendee-id="a"]', { classList: { add: (name) => highlighted.add(name) } });
  ui.context.highlightRollingCandidate({ id: 'a' });
  assert.deepEqual([...highlighted], ['draw-hot']);
});

test('the preset editor separates an empty selection from saved names', () => {
  const ui = browser('/admin');
  const empty = ui.run('renderFixedWinnerEditor(state.prizes[0])');
  assert.match(empty, /内定人员（0）/);
  assert.match(empty, /value="" disabled selected/);
  assert.match(empty, /暂无内定人员/);
  assert.match(empty, /添加内定/);
  assert.doesNotMatch(empty, /data-remove-fixed/);
  ui.run(`state.prizes[0].fixedWinnerIds = ['a'];`);
  const saved = ui.run('renderFixedWinnerEditor(state.prizes[0])');
  assert.match(saved, /内定人员（1）/);
  assert.match(saved, /data-remove-fixed="a"/);
  assert.match(saved, /删除<\/button>/);
  assert.doesNotMatch(saved, /<option value="a"/);
});

test('results and expanded list include only the selected prize', () => {
  const ui = browser();
  ui.run(`state.winners = state.prizes.map((prize, index) => ({
    id: 'winner-' + index, attendeeId: 'guest-' + index, prizeId: prize.id, name: '专属嘉宾' + index
  }));`);
  for (const [index, id] of ['first', 'second', 'third'].entries()) {
    ui.run(`screenUiState.selectedPrizeId = '${id}'`);
    const html = ui.run(`renderPrizeResults(getSelectedScreenPrize())`);
    assert.match(html, new RegExp(`专属嘉宾${index}`));
    for (const other of [0, 1, 2].filter((value) => value !== index)) {
      assert.doesNotMatch(html, new RegExp(`专属嘉宾${other}`));
    }
    ui.context.showWinnerBookModal();
    const book = ui.masks.at(-1).innerHTML;
    assert.match(book, new RegExp(`专属嘉宾${index}`));
    assert.doesNotMatch(book, /完整中奖名单/);
    assert.equal((book.match(/class="winner-book-item"/g) || []).length, 1);
  }
});

test('starting only animates; stop draws once using the frozen prize and count', async () => {
  const ui = browser();
  const calls = [];
  let finish;
  ui.context.api = (url, options) => {
    calls.push({ url, body: JSON.parse(JSON.stringify(options.body)) });
    return new Promise((resolve) => { finish = resolve; });
  };
  ui.context.startDraw();
  ui.context.startDraw();
  assert.equal(calls.length, 0);
  assert.equal(ui.timers.length, 1);
  assert.equal(ui.run('drawState.rolling'), true);
  assert.equal(ui.run('state.winners.length'), 0);

  ui.selectors.get('#screenPrize').value = 'second';
  ui.selectors.get('#screenCount').value = '5';
  const stopping = ui.context.stopDraw();
  await ui.context.stopDraw();
  assert.deepEqual(calls, [{ url: '/api/draw', body: { prizeId: 'first', count: 2 } }]);
  assert.equal(ui.run('drawState.rolling && drawState.stopping'), true);
  const winners = [{ id: 'new-winner', prizeId: 'first', attendeeId: 'a', name: '嘉宾甲' }];
  ui.context.incoming = winners;
  ui.run('state.winners = [...incoming]');
  finish({ prize: { id: 'first', name: '一等奖' }, winners });
  await stopping;
  assert.equal(ui.run('drawState.rolling || drawState.stopping'), false);
  assert.equal(ui.run('state.winners.length'), 1);
  assert.equal(ui.run('screenUiState.selectedPrizeId'), 'first');
  assert.match(ui.app.innerHTML, /data-winner-id="new-winner"/);
  assert.match(ui.masks[0].innerHTML, /返回抽奖结果/);
});

test('HTTP results persist locally even when the socket has not delivered them yet', async () => {
  const ui = browser();
  ui.context.api = async () => ({
    prize: { id: 'first', name: '一等奖' },
    winners: [{ id: 'winner-http', prizeId: 'first', attendeeId: 'a', name: '嘉宾甲' }]
  });
  ui.context.startDraw();
  await ui.context.stopDraw();
  assert.equal(ui.run('state.winners.length'), 1);
  assert.match(ui.app.innerHTML, /data-winner-id="winner-http"/);
  ui.context.cycleScreenPrize(1);
  assert.doesNotMatch(ui.app.innerHTML, /data-winner-id="winner-http"/);
  ui.context.cycleScreenPrize(-1);
  assert.match(ui.app.innerHTML, /data-winner-id="winner-http"/);
});

test('a failed draw unlocks the page without adding a winner', async () => {
  const ui = browser();
  let message;
  ui.context.toast = (text) => { message = text; };
  ui.context.api = async () => { throw new Error('没有可抽取的签到人员'); };
  ui.context.startDraw();
  await ui.context.stopDraw();
  assert.equal(ui.run('drawState.rolling || drawState.stopping'), false);
  assert.equal(ui.run('state.winners.length'), 0);
  assert.equal(message, '没有可抽取的签到人员');
  assert.match(ui.app.innerHTML, /id="drawButton"/);
});

test('exhausted prizes cannot start another draw', () => {
  const ui = browser();
  ui.run(`state.winners = [1, 2, 3].map(id => ({ id, prizeId: 'first' }));`);
  let notice;
  ui.context.showScreenNotice = (text) => { notice = text; };
  ui.context.startDraw();
  assert.equal(notice, '该奖项已全部发放');
  assert.equal(ui.run('drawState.rolling'), false);
  ui.context.renderScreen();
  assert.match(ui.app.innerHTML, /本奖项已抽完/);
});

test('previous winners are excluded from the animation candidate pool', () => {
  const ui = browser();
  ui.run(`state.winners = [{ attendeeId: 'a', prizeId: 'second' }];`);
  assert.equal(ui.run('availableCandidates().length'), 2);
  ui.run('state.config.allowRepeatWinners = true');
  assert.equal(ui.run('availableCandidates().length'), 3);
});

test('empty data renders useful page states', () => {
  const ui = browser();
  ui.run('state.prizes = []; state.attendees = [];');
  ui.context.renderScreen();
  assert.match(ui.app.innerHTML, /暂无奖项/);
  assert.match(ui.app.innerHTML, /id="drawButton" disabled/);
  ui.context.renderCheckinScreen();
  assert.match(ui.app.innerHTML, /<strong>0<\/strong> 位/);
  assert.doesNotMatch(ui.app.innerHTML, /最近签到/);
});

test('the focus rail follows draw count and never duplicates a candidate', () => {
  const ui = browser();
  const properties = {};
  const rail = { innerHTML: '', style: { setProperty: (key, value) => { properties[key] = value; } } };
  ui.selectors.set('#drawFocusRail', rail);
  ui.run(`drawState.rolling = true; drawState.candidates = Array.from({length:12}, (_, i) => ({ id:String(i), name:'来宾'+i }));`);
  for (const count of [1, 2, 8, 20]) {
    ui.run(`drawState.count = ${count}; updateDrawFocusRail(drawState.candidates[0]);`);
    assert.equal((rail.innerHTML.match(/class="focus-card /g) || []).length, Math.min(count, 12));
    assert.equal(properties['--focus-columns'], String(Math.min(count, 8)));
    assert.equal((rail.innerHTML.match(/<strong>来宾0<\/strong>/g) || []).length, 1);
    if (count === 1) {
      assert.equal(properties['--focus-width'], '420px');
      assert.equal(properties['--focus-avatar-size'], '168px');
      assert.equal(properties['--focus-name-size'], '32px');
    }
  }
  ui.run(`window.innerWidth = 390; drawState.count = 8; updateDrawFocusRail(drawState.candidates[0]);`);
  assert.equal(properties['--focus-columns'], '4');
  ui.run(`window.innerHeight = 390; drawState.count = 1; updateDrawFocusRail(drawState.candidates[0]);`);
  assert.equal(properties['--focus-width'], '320px');
  assert.equal(properties['--focus-avatar-size'], '112px');
  assert.equal(properties['--focus-name-size'], '24px');
});

function mockAudio(ui) {
  const audio = { paused: true, ended: false, plays: 0, pauses: 0,
    addEventListener() {},
    async play() { this.paused = false; this.plays += 1; },
    pause() { this.paused = true; this.pauses += 1; }
  };
  const create = ui.context.document.createElement;
  ui.context.document.createElement = (tag) => tag === 'audio' ? audio : create(tag);
  return audio;
}

test('music persists across QR saves and live screen redraws without restarting', async () => {
  const ui = browser('/screen/checkin');
  const audio = mockAudio(ui);
  ui.run(`state.config.checkinMusicUrl = '/uploads/checkin.mp3';`);
  ui.context.renderCheckinScreen();
  assert.equal(audio.src, '/uploads/checkin.mp3');
  assert.equal(audio.loop, true);
  audio.currentTime = 42;
  ui.context.location = { pathname: '/screen/checkin' };
  ui.context.api = async (url, options) => options.body;
  await ui.context.saveQrLayout({ qrSize: 200, qrPosition: { x: 20, y: 40 } });
  ui.context.renderCheckinScreen();
  assert.equal(ui.run('screenMusic.audio'), audio);
  assert.equal(audio.plays, 1);
  assert.equal(audio.currentTime, 42);
  assert.equal(audio.paused, false);
});

test('lottery music switches background to drawing to result and resumes on return', async () => {
  const ui = browser();
  const audio = mockAudio(ui);
  let close;
  const create = ui.context.document.createElement;
  ui.context.document.createElement = (tag) => tag === 'div' ? {
    innerHTML: '', querySelectorAll: () => [{ addEventListener: (event, handler) => { close = handler; } }], remove() {}
  } : create(tag);
  ui.run(`state.config = { checkinMusicUrl:'/qd.mp3', lotteryMusicUrl:'/cj.mp3', drawMusicUrl:'/cjing.mp3', resultMusicUrl:'/cjend.mp3' };`);
  ui.context.renderScreen();
  assert.equal(audio.src, '/cj.mp3');
  ui.context.startDraw();
  assert.equal(audio.src, '/cjing.mp3');
  assert.equal(audio.loop, true);
  ui.context.api = async () => ({ prize: { id:'first', name:'一等奖' }, winners: [{ id:'new', prizeId:'first', name:'来宾' }] });
  await ui.context.stopDraw();
  assert.equal(audio.src, '/cjend.mp3');
  assert.equal(audio.loop, false);
  audio.ended = true;
  audio.paused = true;
  await ui.context.syncScreenMusic();
  assert.equal(audio.src, '/cjend.mp3');
  close();
  assert.equal(audio.src, '/cj.mp3');
  assert.equal(audio.loop, true);
});

test('legacy music remains a background fallback and manual pause survives redraws', async () => {
  const ui = browser('/screen/checkin');
  const audio = mockAudio(ui);
  ui.run(`state.config.musicUrl = '/legacy.mp3';`);
  ui.context.renderCheckinScreen();
  assert.equal(audio.src, '/legacy.mp3');
  ui.run(`screenMusic.enabled = false;`);
  ui.context.renderCheckinScreen();
  assert.equal(audio.paused, true);
  assert.equal(audio.plays, 1);
  ui.run(`state.config.checkinMusicUrl = '';`);
  await ui.context.syncScreenMusic();
  assert.equal(audio.paused, true);
  assert.equal(ui.context.hasScreenMusic('checkin'), false);
});

test('QR visibility hides only the display QR and restores its saved layout', () => {
  const ui = browser('/screen/checkin');
  ui.run('state.config.qrPosition = {x:70,y:80}; state.config.qrSize = 200;');
  ui.context.renderCheckinScreen();
  assert.match(ui.app.innerHTML, /class="qr-card"/);
  ui.run('state.config.qrVisible = false;');
  ui.context.renderCheckinScreen();
  assert.doesNotMatch(ui.app.innerHTML, /class="qr-card"/);
  assert.match(ui.app.innerHTML, /--checkin-qr-clearance:0px/);
  assert.match(ui.app.innerHTML, /签到头像墙|已签到/);
  ui.run('state.config.qrVisible = true;');
  ui.context.renderCheckinScreen();
  assert.match(ui.app.innerHTML, /left:70px; top:80px; --qr-size:200px/);
  const settings = ui.context.renderSettingsPanel();
  assert.match(settings, /二维码设置/);
  assert.match(settings, /name="hideQr"/);
});

test('check-in management keeps all sign-ins and manual entry without blacklist controls', () => {
  const ui = browser('/admin');
  ui.run(`state.accessRole = 'admin'; state.attendees[1].lotteryExcluded = true;`);
  ui.context.renderAdmin();
  assert.match(ui.app.innerHTML, /id="manualCheckinButton"/);
  for (const id of ['a', 'b', 'c']) assert.match(ui.app.innerHTML, new RegExp(`data-checkin-id="${id}"`));
  assert.match(ui.app.innerHTML, /class="nowrap">2<\/td>/);
  assert.doesNotMatch(ui.app.innerHTML, /黑名单|抽奖资格|data-toggle-exclusion|checkinEligibility/);
});

test('lottery settings place the global blacklist beside each preset editor', () => {
  const ui = browser('/admin');
  ui.run(`state.accessRole = 'admin'; activeAdminTab = 'prizes'; state.attendees[1].lotteryExcluded = true;`);
  ui.context.renderAdmin();
  assert.equal((ui.app.innerHTML.match(/class="prize-people-editors"/g) || []).length, 3);
  for (const id of ['first', 'second', 'third']) {
    assert.match(ui.app.innerHTML, new RegExp(`data-fixed-editor="${id}"`));
    assert.match(ui.app.innerHTML, new RegExp(`data-blacklist-editor="${id}"`));
  }
  const editor = ui.context.renderBlacklistEditor('a');
  assert.match(editor, /黑名单（1）/);
  assert.match(editor, /value="a" selected/);
  assert.match(editor, /data-remove-exclusion="b"/);
  assert.match(editor, /将 嘉宾乙 移出黑名单/);
  assert.doesNotMatch(editor, /<option value="b"/);
  const noSelection = ui.context.renderBlacklistEditor('b');
  assert.match(noSelection, /value="" disabled selected/);
  assert.match(noSelection, /type="submit" class="secondary" disabled/);
  ui.run(`pendingExcludedAttendees.add('a');`);
  assert.match(ui.context.renderBlacklistEditor('a'), /required disabled/);
  assert.match(ui.context.renderBlacklistEditor('a'), /aria-label="将 嘉宾乙 移出黑名单" disabled/);
  ui.run(`state.attendees.forEach(attendee => { attendee.lotteryExcluded = true; });`);
  assert.match(ui.context.renderBlacklistEditor(), /暂无可添加人员/);
});

test('blacklist add and removal use delegated events inside lottery settings', () => {
  const ui = browser('/admin');
  const handlers = new Map();
  const calls = [];
  ui.selectors.set('#adminPanel', { addEventListener: (event, handler) => handlers.set(event, handler) });
  ui.context.changeLotteryExclusion = (id, excluded) => calls.push({ id, excluded });
  ui.context.bindAdminEvents();
  let prevented = false;
  handlers.get('submit')({
    preventDefault() { prevented = true; },
    target: { matches: (selector) => selector === '.blacklist-add', querySelector: () => ({ value:'a' }) }
  });
  handlers.get('click')({ target: { closest: (selector) => selector === '[data-remove-exclusion]' ? { dataset:{ removeExclusion:'b' } } : null } });
  assert.equal(prevented, true);
  assert.deepEqual(calls, [{ id:'a', excluded:true }, { id:'b', excluded:false }]);
});

test('live blacklist changes refresh both editors without replacing unsaved prize fields', () => {
  const ui = browser('/admin');
  ui.run(`state.accessRole = 'admin'; activeAdminTab = 'prizes'; state.prizes[0].fixedWinnerIds = ['a'];`);
  const fixed = { dataset:{ fixedEditor:'first' }, innerHTML:'', querySelector:() => ({ value:'c' }) };
  const excluded = { innerHTML:'', querySelector:() => ({ value:'a' }) };
  const draft = { value:'未保存的奖项名称' };
  ui.selectors.set('#newPrizeForm', {});
  ui.selectors.set('.prize-name', draft);
  ui.context.document.querySelectorAll = (selector) => selector === '[data-fixed-editor]' ? [fixed] : selector === '[data-blacklist-editor]' ? [excluded] : [];
  ui.context.connectSocket();
  ui.events.get('state')(ui.run(`({...state, attendees:state.attendees.map(attendee => ({...attendee, lotteryExcluded:attendee.id === 'a'}))})`));
  assert.equal(draft.value, '未保存的奖项名称');
  assert.equal(ui.app.innerHTML, '');
  assert.match(fixed.innerHTML, /内定人员（0）/);
  assert.match(fixed.innerHTML, /value="c" selected/);
  assert.match(excluded.innerHTML, /黑名单（1）/);
  assert.match(excluded.innerHTML, /data-remove-exclusion="a"/);
  assert.doesNotMatch(excluded.innerHTML, /<option value="a"/);
});

test('blacklist mutations retain settings drafts and unlock controls after a failed request', async () => {
  const ui = browser('/admin');
  ui.run(`activeAdminTab = 'prizes'; toast = () => {};`);
  ui.context.confirm = () => false;
  let requests = 0;
  let refreshes = 0;
  ui.context.api = async () => { requests += 1; throw new Error('Network unavailable'); };
  ui.context.refreshPrizePeopleEditors = () => { refreshes += 1; };
  await ui.context.changeLotteryExclusion('a', true);
  assert.equal(requests, 0);
  ui.context.confirm = () => true;
  await ui.context.changeLotteryExclusion('a', true);
  assert.equal(requests, 1);
  assert.equal(refreshes, 2);
  assert.equal(ui.run('pendingExcludedAttendees.size'), 0);
  assert.notEqual(ui.run('state.attendees[0].lotteryExcluded'), true);
  assert.equal(ui.app.innerHTML, '');
});

test('excluded attendees stay on the sign-in wall but never enter draw or preset candidates', () => {
  const ui = browser();
  ui.run(`state.attendees[0].lotteryExcluded = true; state.prizes[0].fixedWinnerIds = ['a'];`);
  assert.deepEqual(Array.from(ui.context.availableCandidates(), (attendee) => attendee.id), ['b', 'c']);
  ui.run('state.config.allowRepeatWinners = true;');
  assert.deepEqual(Array.from(ui.context.availableCandidates(), (attendee) => attendee.id), ['b', 'c']);
  assert.doesNotMatch(ui.context.renderFixedWinnerEditor(ui.run('state.prizes[0]')), /value="a"|data-remove-fixed="a"/);
  ui.context.startDraw();
  assert.equal(ui.run('drawState.candidates.some(attendee => attendee.id === "a")'), false);
  assert.equal(ui.run('state.attendees.length'), 3);
});

test('live blacklist updates prune the running draw even when everyone becomes excluded', () => {
  const ui = browser();
  ui.context.startDraw();
  ui.context.connectSocket();
  ui.events.get('state')(ui.run('({...state, attendees:state.attendees.map(attendee => ({...attendee, lotteryExcluded:true}))})'));
  assert.equal(ui.run('drawState.candidates.length'), 0);
  assert.equal(ui.run('state.attendees.length'), 3);
  assert.doesNotThrow(() => ui.timers[0]());
});

test('rotating the QR updates only its image, preserving the running check-in scene', () => {
  const ui = browser('/screen/checkin');
  const page = { style:{ setProperty() {} } };
  const card = { style:{ left:'168px', setProperty() {} }, closest:() => page };
  const image = { src:'/old.svg', getAttribute() { return this.src; } };
  ui.selectors.set('.checkin-display-page', page);
  ui.selectors.set('.qr-card', card);
  ui.context.document.querySelectorAll = (selector) => selector === '[data-checkin-qr]' ? [image] : [];
  ui.run('spatialRotationFrame = 42;');
  ui.context.connectSocket();
  ui.events.get('state')(ui.run(`({...state, checkinUrl:'http://example.test/checkin?code=new', checkinQrVersion:1})`));
  assert.equal(ui.run('spatialRotationFrame'), 42);
  assert.equal(ui.app.innerHTML, '');
  assert.equal(image.src, '/api/qrcode.svg?target=' + encodeURIComponent('http://example.test/checkin?code=new'));
  assert.equal(card.style.left, '168px');
  ui.selectors.delete('.qr-card');
  ui.events.get('state')(ui.run(`({...state, checkinUrl:'http://example.test/checkin?code=hidden', checkinQrVersion:2})`));
  assert.equal(ui.run('spatialRotationFrame'), 42);
});

test('a QR-only socket update never resets lottery controls', () => {
  const ui = browser('/screen/lottery');
  let renders = 0;
  ui.context.render = () => { renders += 1; };
  ui.selectors.get('#screenCount').value = '5';
  ui.context.connectSocket();
  ui.events.get('state')(ui.run(`({...state, checkinUrl:'/checkin?code=new', checkinQrVersion:1})`));
  assert.equal(renders, 0);
  assert.equal(ui.selectors.get('#screenCount').value, '5');
});

test('QR refresh cannot roll back a newer socket update and unlocks after failures', async () => {
  const ui = browser('/admin');
  const button = { disabled:false };
  ui.selectors.set('#refreshCheckinQrButton', button);
  ui.context.confirm = () => true;
  ui.context.toast = () => {};
  let complete;
  let calls = 0;
  ui.context.api = () => { calls += 1; return new Promise((resolve) => { complete = resolve; }); };
  const refreshing = ui.context.refreshCheckinQr();
  await ui.context.refreshCheckinQr();
  assert.equal(calls, 1);
  assert.equal(button.disabled, true);
  ui.run(`state.checkinQrVersion = 2; state.checkinUrl = '/checkin?code=newer';`);
  complete({ checkinQrVersion:1, checkinUrl:'/checkin?code=older' });
  await refreshing;
  assert.equal(ui.run('state.checkinUrl'), '/checkin?code=newer');
  assert.equal(button.disabled, false);
  ui.context.api = async () => { throw new Error('Network unavailable'); };
  await ui.context.refreshCheckinQr();
  assert.equal(button.disabled, false);
  assert.equal(ui.run('pendingQrRefresh'), false);
  assert.equal(ui.run('state.checkinUrl'), '/checkin?code=newer');
});
