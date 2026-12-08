import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { startTestServer } from './helpers/test-server.js';

async function setup(publicMode) {
  const origin = 'https://event.example.test';
  const passwords = publicMode ? { admin: 'test-admin-password-1234', screen: 'test-screen-password-1234' }
    : { admin: 'admin123', screen: 'screen123' };
  const server = await startTestServer({ env: publicMode ? {
    PUBLIC_DEPLOYMENT: '1', PUBLIC_URL: origin, ADMIN_PASSWORD: passwords.admin, SCREEN_PASSWORD: passwords.screen
  } : {} });
  const call = async (route, body, cookie, method = 'POST') => {
    const response = await fetch(server.url + route, {
      method, headers: { Origin: publicMode ? origin : server.url, 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    return { status: response.status, body: await response.json(), cookie: response.headers.getSetCookie()[0]?.split(';')[0] };
  };
  const admin = (await call('/api/login', { role:'admin', password:passwords.admin })).cookie;
  const screen = (await call('/api/login', { role:'screen', password:passwords.screen })).cookie;
  return { server, call, admin, screen, state: async () => (await call('/api/state', undefined, admin, 'GET')).body };
}

for (const publicMode of [false, true]) {
  const mode = publicMode ? 'public' : 'LAN';
  test(`${mode}: only admins can add a validated manual check-in, including while scanning is paused`, async () => {
    const { server, call, admin, screen, state } = await setup(publicMode);
    try {
      const person = { name:'手动来宾', phone:'13800138000', company:'技术部' };
      assert.equal((await call('/api/attendees', person)).status, 401);
      assert.equal((await call('/api/attendees', person, screen)).status, 403);
      for (const invalid of [{ name:' ' }, { phone:null }, { phone:'abc' }, { company:[] }, { company:'不存在的单位' }]) {
        assert.equal((await call('/api/attendees', { ...person, ...invalid }, admin)).status, 400);
      }
      assert.equal((await state()).attendees.length, 0);
      await call('/api/checkin/status', { checkinEnabled:false }, admin, 'PUT');
      const saved = await call('/api/attendees', { ...person, id:'forged', openid:'forged', avatar:'https://external.test/a.svg', lotteryExcluded:true }, admin);
      assert.equal(saved.status, 201);
      assert.equal(saved.body.attendee.name, person.name);
      assert.equal(saved.body.attendee.company, person.company);
      assert.equal(saved.body.attendee.source, 'admin-manual');
      assert.notEqual(saved.body.attendee.id, 'forged');
      assert.match(saved.body.attendee.openid, /^manual-/);
      assert.match(saved.body.attendee.avatar, /^data:image\/svg\+xml/);
      assert.notEqual(saved.body.attendee.lotteryExcluded, true);
      assert.equal((await call('/api/attendees', { ...person, phone:'+86 13800138000' }, admin)).status, 409);
      assert.equal((await call('/api/attendees', { ...person, phone:'13900139000' }, admin)).status, 201);
      if (!publicMode) {
        await call('/api/checkin/status', { checkinEnabled:true }, admin, 'PUT');
        assert.equal((await call('/api/checkin', person)).status, 409);
      }
      assert.equal((await state()).attendees.length, 2);
      const display = (await call('/api/state', undefined, screen, 'GET')).body;
      assert.equal(display.attendees.length, 2);
      assert.equal(display.attendees[0].phone, undefined);
      assert.equal(display.attendees[0].openid, undefined);
      assert.equal((await fetch(server.url + '/api/export/checkins.xlsx', { headers:{ Cookie:admin } })).status, 200);
    } finally { await server.stop(); }
  });

  test(`${mode}: blacklist overrides random draws, presets and repeat winners without deleting history`, async () => {
    const { server, call, admin, screen, state } = await setup(publicMode);
    try {
      const people = [];
      for (let i = 0; i < 3; i += 1) people.push((await call('/api/attendees', { name:`来宾${i}`, phone:`1380013800${i}` }, admin)).body.attendee);
      const blocked = people[0].id;
      const route = `/api/attendees/${blocked}/lottery-exclusion`;
      assert.equal((await call(route, { lotteryExcluded:true }, undefined, 'PUT')).status, 401);
      assert.equal((await call(route, { lotteryExcluded:true }, screen, 'PUT')).status, 403);
      assert.equal((await call(route, { lotteryExcluded:'true' }, admin, 'PUT')).status, 400);
      assert.equal((await call('/api/attendees/missing/lottery-exclusion', { lotteryExcluded:true }, admin, 'PUT')).status, 404);
      const prize = (await state()).prizes[0];
      await call(`/api/prizes/${prize.id}`, { quantity:100 }, admin, 'PUT');
      assert.equal((await call(`/api/prizes/${prize.id}/fixed-winners`, { attendeeId:blocked }, admin)).status, 200);
      await call(route, { lotteryExcluded:true }, admin, 'PUT');
      assert.deepEqual((await state()).prizes[0].fixedWinnerIds, []);
      assert.equal((await call(`/api/prizes/${prize.id}/fixed-winners`, { attendeeId:blocked }, admin)).status, 409);
      // Older stores can still contain a preset for an excluded attendee.
      const file = path.join(server.directory, 'data/store.json');
      const legacy = JSON.parse(fs.readFileSync(file, 'utf8'));
      legacy.prizes[0].fixedWinnerIds = [blocked];
      fs.writeFileSync(file, JSON.stringify(legacy));
      const draw = await call('/api/draw', { prizeId:prize.id, count:20 }, screen);
      assert.equal(draw.status, 200);
      assert.equal(draw.body.winners.length, 2);
      assert.ok(draw.body.winners.every((winner) => winner.attendeeId !== blocked));
      assert.equal((await call('/api/draw', { prizeId:prize.id, count:1 }, screen)).status, 400);
      await call('/api/config', { allowRepeatWinners:true }, admin, 'PUT');
      for (let i = 0; i < 4; i += 1) {
        const repeated = await call('/api/draw', { prizeId:prize.id, count:8 }, screen);
        assert.equal(repeated.status, 200);
        assert.equal(repeated.body.winners.length, 2);
        assert.ok(repeated.body.winners.every((winner) => winner.attendeeId !== blocked));
      }
      const history = (await state()).winners;
      for (const person of people.slice(1)) await call(`/api/attendees/${person.id}/lottery-exclusion`, { lotteryExcluded:true }, admin, 'PUT');
      assert.equal((await call('/api/draw', { prizeId:prize.id, count:8 }, screen)).status, 400);
      assert.deepEqual((await state()).winners, history);
      await call(route, { lotteryExcluded:false }, admin, 'PUT');
      const restored = await call('/api/draw', { prizeId:prize.id, count:8 }, screen);
      assert.equal(restored.body.winners.length, 1);
      assert.equal(restored.body.winners[0].attendeeId, blocked);
      assert.equal((await state()).attendees.length, 3);
    } finally { await server.stop(); }
  });

  test(`${mode}: QR visibility requires settings permission and preserves scan status and layout`, async () => {
    const { server, call, admin, screen, state } = await setup(publicMode);
    try {
      const before = await state();
      assert.equal(before.config.qrVisible, true);
      assert.equal((await call('/api/config', { qrVisible:false }, undefined, 'PUT')).status, 401);
      assert.equal((await call('/api/config', { qrVisible:false }, screen, 'PUT')).status, 403);
      assert.equal((await call('/api/config', { qrVisible:'false' }, admin, 'PUT')).status, 400);
      await call('/api/config', { qrVisible:false }, admin, 'PUT');
      await call('/api/screen/qr-layout', { qrVisible:true }, screen, 'PUT');
      assert.equal((await state()).config.qrVisible, false);
      await call('/api/config', { qrVisible:true }, admin, 'PUT');
      const after = await state();
      assert.equal(after.config.qrVisible, true);
      assert.equal(after.config.checkinEnabled, before.config.checkinEnabled);
      assert.equal(after.config.qrSize, before.config.qrSize);
      assert.deepEqual(after.config.qrPosition, before.config.qrPosition);
      assert.deepEqual(after.attendees, before.attendees);
      assert.deepEqual(after.winners, before.winners);
    } finally { await server.stop(); }
  });
}

test('a guest profile update cannot remove its blacklist flag', async () => {
  const { server, call, admin, screen } = await setup(false);
  try {
    const guest = await call('/api/checkin', { name:'来宾', phone:'13800138000' });
    await call(`/api/attendees/${guest.body.attendee.id}/lottery-exclusion`, { lotteryExcluded:true }, admin, 'PUT');
    await call('/api/checkin', { name:'修改姓名', phone:'13800138000', lotteryExcluded:false }, guest.cookie);
    const display = (await call('/api/state', undefined, screen, 'GET')).body;
    assert.equal(display.attendees[0].lotteryExcluded, true);
    const own = (await call('/api/state', undefined, guest.cookie, 'GET')).body;
    assert.equal(own.selfAttendee.lotteryExcluded, undefined);
  } finally { await server.stop(); }
});
