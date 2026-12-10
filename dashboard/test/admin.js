// Admin page: only ADMIN_EMAILS can see it; counts, the user list and changing a plan.
// Run: node dashboard/test/admin.js (starts its own server).
'use strict';
const http = require('node:http');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PORT = 8140;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verbo-admin-'));
const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
  env: { ...process.env, PORT, DATA_DIR: dir, SECRET_KEY: 'x'.repeat(40), INSECURE_COOKIES: '1', NODE_NO_WARNINGS: '1', ADMIN_EMAILS: 'owner@example.com' },
  stdio: 'ignore',
});

function request(method, url, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : '';
    const req = http.request({ port: PORT, method, path: url, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), ...headers } }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text || '{}'), cookie: (res.headers['set-cookie'] || [''])[0].split(';')[0] }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

(async () => {
  await new Promise((r) => setTimeout(r, 800));
  const results = [];
  const check = (name, ok) => { results.push(ok); console.log(ok ? 'PASS' : 'FAIL', name); };
  try {
    const signup = async (email) => (await request('POST', '/api/signup', { email, password: 'a-long-password-1' })).cookie;
    const owner = await signup('owner@example.com');
    const a = await signup('alice@example.com');
    await signup('bob@example.com');
    await signup('carol@example.com');
    const O = { Cookie: owner };

    check('/api/me marks the owner as admin', (await request('GET', '/api/me', null, O)).body.admin === true);
    check('...and nobody else', (await request('GET', '/api/me', null, { Cookie: a })).body.admin === false);
    check('a normal account cannot read the stats', (await request('GET', '/api/admin/stats', null, { Cookie: a })).status === 404);
    check('...or the users', (await request('GET', '/api/admin/users', null, { Cookie: a })).status === 404);
    check('signed out gets nothing', (await request('GET', '/api/admin/stats')).status === 401);

    let s = (await request('GET', '/api/admin/stats', null, O)).body;
    check('four users, three free, one admin, none paid', s.users === 4 && s.plans.free === 3 && s.plans.admin === 1 && s.paid === 0);
    check('signups today are counted', s.signups.length === 30 && s.signups[29].n === 4 && s.newUsers.week === 4);

    const list = (q = '') => request('GET', '/api/admin/users' + q, null, O);
    const all = (await list()).body;
    check('the list has every account', all.total === 4 && all.users.every((u) => u.email && u.plan));
    const alice = all.users.find((u) => u.email === 'alice@example.com');
    const bob = all.users.find((u) => u.email === 'bob@example.com');
    const carol = all.users.find((u) => u.email === 'carol@example.com');

    const grant = (userId, plan, days) => request('POST', '/api/admin/grant', { userId, plan, days }, O);
    check('a normal account cannot change plans', (await request('POST', '/api/admin/grant', { userId: alice.id, plan: 'lifetime' }, { Cookie: a })).status === 404);
    const g1 = await grant(alice.id, 'lifetime');
    check('the owner gives lifetime', g1.status === 200 && g1.body.plan.plan === 'lifetime');
    check('...and the account sees it', (await request('GET', '/api/me', null, { Cookie: a })).body.plan.pro === true);
    const g2 = await grant(bob.id, 'month');
    const days = (g2.body.plan.until - Date.now()) / 86400000;
    check('a month is 30 days', g2.body.plan.plan === 'month' && days > 29.9 && days <= 30.01);
    check('a gift of 5 days', (await grant(carol.id, 'days', 5)).body.plan.plan === 'gift');
    check('bad days are refused', (await grant(carol.id, 'days', 0)).status === 400);
    check('unknown plans are refused', (await grant(carol.id, 'forever')).status === 400);
    check('admin accounts are left alone', (await grant(all.users.find((u) => u.plan === 'admin').id, 'free')).status === 400);

    s = (await request('GET', '/api/admin/stats', null, O)).body;
    check('Pro given here without a payment counts as gift, not paid', s.paid === 0 && s.plans.gift === 3 && s.plans.free === 0);
    check('the gift ends this week', s.expiring.length === 1 && s.expiring[0].email === 'carol@example.com');

    // Alice pays (as the Razorpay webhook would record it): now she counts as a paid lifetime user.
    const { DatabaseSync } = require('node:sqlite');
    const raw = new DatabaseSync(path.join(dir, 'verbo.db'));
    raw.prepare("INSERT INTO payments (payment_id, user_id, plan, amount, created) VALUES ('pay_test', ?, 'lifetime', 99900, ?)").run(alice.id, Date.now());
    raw.close();
    s = (await request('GET', '/api/admin/stats', null, O)).body;
    check('a paying user counts as paid', s.paid === 1 && s.plans.lifetime === 1 && s.plans.gift === 2 && s.revenue.total.paise === 99900);
    check('filter paid', (await list('?plan=paid')).body.total === 1);
    check('filter gift', (await list('?plan=gift')).body.total === 2);
    check('search by email', (await list('?q=BOB')).body.users.map((u) => u.email).join() === 'bob@example.com');

    await grant(bob.id, 'free');
    s = (await request('GET', '/api/admin/stats', null, O)).body;
    check('moving back to free takes them off the Pro counts', s.plans.free === 1 && s.plans.gift === 1 && s.paid === 1);
  } catch (e) {
    console.error(e);
    results.push(false);
  } finally {
    server.kill();
    const failed = results.filter((r) => !r).length;
    console.log(failed ? `${failed} failed` : `all ${results.length} passed`);
    process.exit(failed ? 1 : 0);
  }
})();
