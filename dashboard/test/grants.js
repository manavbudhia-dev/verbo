// Admin "Give Pro" by email: at once for an account, on sign-up for an email without one.
// Run: node dashboard/test/grants.js (starts its own server, with sign-up closed).
'use strict';
const http = require('node:http');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PORT = 8180;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verbo-grants-'));
const start = (env) => spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
  env: { ...process.env, PORT, DATA_DIR: dir, SECRET_KEY: 'x'.repeat(40), INSECURE_COOKIES: '1', NODE_NO_WARNINGS: '1', ADMIN_EMAILS: 'owner@example.com', ...env },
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
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const results = [];
  const check = (name, ok) => { results.push(ok); console.log(ok ? 'PASS' : 'FAIL', name); };
  const pw = 'a-long-password-1';
  // First run with sign-up open, to make the owner and one user; then restart with sign-up closed.
  let server = start({});
  try {
    await wait(800);
    await request('POST', '/api/signup', { email: 'owner@example.com', password: pw });
    const bob = (await request('POST', '/api/signup', { email: 'bob@example.com', password: pw })).cookie;
    server.kill(); await wait(300);
    server = start({ ALLOW_SIGNUP: 'false' });
    await wait(800);

    const O = { Cookie: (await request('POST', '/api/login', { email: 'owner@example.com', password: pw })).cookie };
    const give = (body, h = O) => request('POST', '/api/admin/give', body, h);

    check('a normal user cannot give Pro', (await give({ email: 'x@example.com', plan: 'lifetime' }, { Cookie: bob })).status === 404);
    check('bad email is refused', (await give({ email: 'not-an-email', plan: 'lifetime' })).status === 400);
    check('bad days are refused', (await give({ email: 'x@example.com', plan: 'days', days: 0 })).status === 400);
    check('admins are left alone', (await give({ email: 'OWNER@example.com', plan: 'lifetime' })).status === 400);

    const g1 = await give({ email: ' Bob@Example.com ', plan: 'lifetime' });
    check('an existing account gets it at once', g1.status === 200 && g1.body.status === 'applied' && g1.body.plan.plan === 'lifetime');
    check('...and sees Pro', (await request('GET', '/api/me', null, { Cookie: bob })).body.plan.pro === true);

    check('sign-up is closed for strangers', (await request('POST', '/api/signup', { email: 'stranger@example.com', password: pw })).status === 403);
    const g2 = await give({ email: 'new@example.com', plan: 'days', days: 15 });
    check('an email without an account is kept for later', g2.body.status === 'pending');
    const list = (await request('GET', '/api/admin/grants', null, O)).body.grants;
    check('...and listed as waiting', list.length === 1 && list[0].email === 'new@example.com' && list[0].days === 15);
    check('stats count it', (await request('GET', '/api/admin/stats', null, O)).body.pendingGrants === 1);
    await give({ email: 'new@example.com', plan: 'month' });
    const again = (await request('GET', '/api/admin/grants', null, O)).body.grants;
    check('giving again replaces the waiting plan', again.length === 1 && again[0].plan === 'month');

    const n = await request('POST', '/api/signup', { email: 'NEW@example.com', password: pw });
    check('the invited email can sign up while sign-up is closed', n.status === 200);
    const me = (await request('GET', '/api/me', null, { Cookie: n.cookie })).body.plan;
    const days = (me.until - Date.now()) / 86400000;
    check('...and has Pro for a month from sign-up', me.pro === true && me.plan === 'month' && days > 29.9 && days <= 30.01);
    check('the waiting entry is gone', (await request('GET', '/api/admin/grants', null, O)).body.grants.length === 0);

    await give({ email: 'later@example.com', plan: 'lifetime' });
    const c = await request('POST', '/api/admin/grants/cancel', { email: 'later@example.com' }, O);
    check('a waiting grant can be cancelled', c.status === 200 && c.body.grants.length === 0);
    check('...and then that email cannot sign up', (await request('POST', '/api/signup', { email: 'later@example.com', password: pw })).status === 403);
    check('cancelling nothing is a 404', (await request('POST', '/api/admin/grants/cancel', { email: 'later@example.com' }, O)).status === 404);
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
