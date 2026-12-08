import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createCheckinEntry, entryGracePeriod } from '../src/checkin-entry.js';
import { startTestServer } from './helpers/test-server.js';

test('entry grants get ten minutes after rotation, without extension by later rotations', () => {
  let time = 1000;
  const entry = createCheckinEntry({ secure:true, now:() => time });
  const start = (revision) => {
    let cookie;
    entry.start({ headers:{} }, { cookie:(name, value, options) => {
      cookie = `${name}=${value}`;
      assert.equal(options.secure, true);
      assert.equal(options.httpOnly, true);
      assert.equal(options.sameSite, 'lax');
    } }, revision);
    return { headers:{ cookie } };
  };
  const legacy = start('');
  time += 60 * 60 * 1000;
  entry.rotate('');
  const deadline = time + entryGracePeriod;
  assert.equal(entry.session(legacy).expiresAt, deadline);
  const fresh = start('first');
  time += entryGracePeriod - 1;
  entry.rotate('first');
  assert.ok(entry.session(legacy));
  assert.ok(entry.session(fresh));
  time += 1;
  assert.equal(entry.session(legacy), null);
  assert.ok(entry.session(fresh));
  time += entryGracePeriod;
  assert.equal(entry.session(fresh), null);
});

function client(server, origin, wechat = false) {
  const cookies = new Map();
  return async (route, body, method = 'GET') => {
    const url = new URL(route, server.url);
    const response = await fetch(server.url + url.pathname + url.search, {
      method, redirect:'manual', headers:{ Origin:origin || server.url,
        Cookie:Array.from(cookies, ([name, value]) => `${name}=${value}`).join('; '),
        ...(wechat ? { 'User-Agent':'MicroMessenger/8.0' } : {}),
        ...(body === undefined ? {} : { 'Content-Type':'application/json' }) },
      ...(body === undefined ? {} : { body:JSON.stringify(body) })
    });
    for (const cookie of response.headers.getSetCookie()) {
      const pair = cookie.split(';')[0];
      const separator = pair.indexOf('=');
      cookies.set(pair.slice(0, separator), pair.slice(separator + 1));
    }
    return response;
  };
}

test('LAN rotation invalidates old entries, preserves admitted guests and leaves event data intact', async () => {
  const server = await startTestServer();
  let restarted;
  try {
    const admin = client(server);
    const screen = client(server);
    const waiting = client(server);
    const fresh = client(server);
    await admin('/api/login', { role:'admin', password:'admin123' }, 'POST');
    await screen('/api/login', { role:'screen', password:'screen123' }, 'POST');
    await admin('/api/demo/seed', { count:4 }, 'POST');
    const before = await (await admin('/api/state')).json();
    assert.equal(before.checkinUrl.endsWith('/checkin'), true);
    await waiting('/checkin');
    assert.equal((await fresh('/api/checkin/qr/refresh', {}, 'POST')).status, 401);
    assert.equal((await screen('/api/checkin/qr/refresh', {}, 'POST')).status, 403);
    const first = await (await admin('/api/checkin/qr/refresh', {}, 'POST')).json();
    assert.match(new URL(first.checkinUrl).searchParams.get('code'), /^[a-f0-9]{64}$/);
    assert.equal(first.checkinQrVersion, 1);
    const after = await (await admin('/api/state')).json();
    assert.deepEqual(after.config, before.config);
    for (const field of ['attendees', 'prizes', 'winners']) assert.deepEqual(after[field], before[field]);
    const anonymous = await (await fresh('/api/state')).json();
    assert.equal(anonymous.checkinUrl, '');
    assert.equal(anonymous.config.checkinEntryToken, undefined);
    assert.equal(after.config.checkinEntryToken, undefined);
    assert.equal((await fresh('/checkin')).headers.get('location'), '/checkin?entry=expired');
    assert.equal((await fresh('/api/qrcode.svg')).status, 401);
    const denied = await fresh('/api/checkin', { name:'绕过入口', phone:'13700137000', code:new URL(first.checkinUrl).searchParams.get('code') }, 'POST');
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).code, 'CHECKIN_ENTRY_EXPIRED');
    assert.equal((await fresh('/api/checkin/avatar', {}, 'POST')).status, 403);
    const stillAllowed = await waiting('/api/checkin', { name:'刷新前填写的来宾', phone:'13700137001' }, 'POST');
    assert.equal(stillAllowed.status, 200);
    assert.equal((await fresh(first.checkinUrl)).headers.get('location'), '/checkin');
    await fresh('/checkin');
    const oldSvg = await (await screen('/api/qrcode.svg')).text();
    const second = await (await admin('/api/checkin/qr/refresh', {}, 'POST')).json();
    assert.notEqual(second.checkinUrl, first.checkinUrl);
    assert.equal(second.checkinQrVersion, 2);
    assert.equal((await fresh(first.checkinUrl)).headers.get('location'), '/checkin?entry=expired');
    assert.equal((await fresh('/api/checkin', { name:'旧码已入场来宾', phone:'13700137002' }, 'POST')).status, 200);
    const newSvg = await screen('/api/qrcode.svg?target=' + encodeURIComponent(first.checkinUrl));
    assert.match(newSvg.headers.get('cache-control'), /no-store/);
    assert.notEqual(await newSvg.text(), oldSvg);
    const newcomer = client(server);
    assert.equal((await newcomer(first.checkinUrl)).headers.get('location'), '/checkin?entry=expired');
    assert.equal((await newcomer('/wechat/oauth/start')).headers.get('location'), '/checkin?entry=expired');
    assert.equal((await newcomer('/checkin?code=x&code=y')).headers.get('location'), '/checkin?entry=expired');
    await newcomer(second.checkinUrl);
    await newcomer('/checkin');
    assert.equal((await newcomer('/api/checkin', { name:'新码来宾', phone:'13700137003' }, 'POST')).status, 200);
    assert.equal((await (await admin('/api/state')).json()).attendees.length, 7);
    restarted = await startTestServer();
    fs.copyFileSync(path.join(server.directory, 'data/store.json'), path.join(restarted.directory, 'data/store.json'));
    const restartedGuest = client(restarted);
    assert.equal((await restartedGuest(first.checkinUrl)).headers.get('location'), '/checkin?entry=expired');
    assert.equal((await restartedGuest(second.checkinUrl)).headers.get('location'), '/checkin');
    await restartedGuest('/checkin');
    assert.equal((await (await restartedGuest('/api/state')).json()).checkinEntry.allowed, true);
  } finally { await server.stop(); await restarted?.stop(); }
});

test('public rotation preserves in-flight WeChat authorization while blocking old and direct entries', async () => {
  const origin = 'https://event.example.test';
  const server = await startTestServer({ env:{ PUBLIC_DEPLOYMENT:'1', PUBLIC_URL:origin,
    ADMIN_PASSWORD:'test-admin-password-1234', SCREEN_PASSWORD:'test-screen-password-1234',
    WECHAT_APP_ID:'test-app-id', WECHAT_APP_SECRET:'test-app-secret' },
    preload:new URL('./helpers/mock-wechat.js', import.meta.url).href });
  try {
    const admin = client(server, origin);
    await admin('/api/login', { role:'admin', password:'test-admin-password-1234' }, 'POST');
    const pending = client(server, origin, true);
    const auth = new URL((await pending('/wechat/oauth/start')).headers.get('location'));
    const first = await (await admin('/api/checkin/qr/refresh', {}, 'POST')).json();
    const callback = await pending('/wechat/oauth/callback?' + new URLSearchParams({ code:'accepted', state:auth.searchParams.get('state') }));
    assert.equal(callback.headers.get('location'), '/checkin?wechat=authorized');
    assert.equal((await pending('/api/checkin', { name:'授权中刷新来宾', phone:'13700137004' }, 'POST')).status, 200);
    const guest = client(server, origin, true);
    const admission = await guest(first.checkinUrl);
    const entryCookie = admission.headers.getSetCookie().find((value) => value.startsWith('__Host-checkin-entry='));
    assert.match(entryCookie, /HttpOnly/);
    assert.match(entryCookie, /Secure/);
    assert.match(entryCookie, /SameSite=Lax/);
    assert.equal((await guest('/checkin')).headers.get('location'), '/wechat/oauth/start');
    const nextAuth = new URL((await guest('/wechat/oauth/start')).headers.get('location'));
    assert.equal(nextAuth.searchParams.get('redirect_uri'), origin + '/wechat/oauth/callback');
    const second = await (await admin('/api/checkin/qr/refresh', {}, 'POST')).json();
    const completed = await guest('/wechat/oauth/callback?' + new URLSearchParams({ code:'second', state:nextAuth.searchParams.get('state') }));
    assert.equal(completed.headers.get('location'), '/checkin?wechat=authorized');
    assert.equal((await guest('/api/checkin', { name:'第二位授权来宾', phone:'13700137005' }, 'POST')).status, 200);
    const blocked = client(server, origin, true);
    assert.equal((await blocked(first.checkinUrl)).headers.get('location'), '/checkin?entry=expired');
    assert.equal((await blocked('/wechat/oauth/start')).headers.get('location'), '/checkin?entry=expired');
    assert.equal((await blocked('/wechat/oauth/callback?code=accepted&state=forged')).headers.get('location'), '/checkin?entry=expired');
    assert.equal((await blocked('/api/qrcode.svg')).status, 401);
    assert.equal((await (await blocked('/api/state')).json()).checkinUrl, '');
    assert.equal((await blocked(second.checkinUrl)).headers.get('location'), '/checkin');
    const records = (await (await admin('/api/state')).json()).attendees;
    assert.equal(records.length, 2);
    assert.ok(records.every((person) => person.avatar.startsWith('https://thirdwx.qlogo.cn/')));
  } finally { await server.stop(); }
});
