// Admin page on its own address (ADMIN_HOST): hidden from the main dashboard, and the admin address serves nothing else.
// Run: node dashboard/test/adminhost.js (starts its own server).
'use strict';
const http = require('node:http');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PORT = 8160;
const MAIN = 'verbo.example.com';
const ADMIN = 'admin.verbo.example.com';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verbo-adminhost-'));
const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
  env: { ...process.env, PORT, DATA_DIR: dir, SECRET_KEY: 'x'.repeat(40), INSECURE_COOKIES: '1', NODE_NO_WARNINGS: '1', ADMIN_EMAILS: 'owner@example.com', ADMIN_HOST: ADMIN },
  stdio: 'ignore',
});

function request(host, method, url, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : '';
    const req = http.request({ port: PORT, method, path: url, headers: { Host: host, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), ...headers } }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => { let json = {}; try { json = JSON.parse(text || '{}'); } catch { json = { text }; } resolve({ status: res.statusCode, body: json, cookie: (res.headers['set-cookie'] || [''])[0].split(';')[0] }); });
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
    const pw = 'a-long-password-1';
    const ownerMain = (await request(MAIN, 'POST', '/api/signup', { email: 'owner@example.com', password: pw })).cookie;
    const userMain = (await request(MAIN, 'POST', '/api/signup', { email: 'user@example.com', password: pw })).cookie;

    // Main dashboard: no Admin for anyone, not even the owner.
    const meMain = (await request(MAIN, 'GET', '/api/me', null, { Cookie: ownerMain })).body;
    check('main dashboard: the owner is not shown Admin', meMain.admin === false && meMain.adminHost === false);
    check('main dashboard: admin stats are not found, even for the owner', (await request(MAIN, 'GET', '/api/admin/stats', null, { Cookie: ownerMain })).status === 404);
    check('main dashboard: and not for users', (await request(MAIN, 'GET', '/api/admin/users', null, { Cookie: userMain })).status === 404);
    check('main dashboard: the owner still has Pro', meMain.plan.pro === true);

    // Admin address.
    const meAdminOut = (await request(ADMIN, 'GET', '/api/me')).body;
    check('admin address: says it is the admin address, no sign-up', meAdminOut.adminHost === true && meAdminOut.allowSignup === false);
    check('admin address: the main session cookie does not count there', (await request(ADMIN, 'GET', '/api/admin/stats', null, { Cookie: ownerMain })).status === 401);
    check('admin address: sign-up is not served', (await request(ADMIN, 'POST', '/api/signup', { email: 'x@example.com', password: pw })).status === 404);
    const userLogin = await request(ADMIN, 'POST', '/api/login', { email: 'user@example.com', password: pw });
    check('admin address: a normal user cannot sign in', userLogin.status === 403 && !userLogin.cookie);
    check('admin address: a wrong password is refused', (await request(ADMIN, 'POST', '/api/login', { email: 'owner@example.com', password: 'wrong-password-1' })).status === 401);
    const owner = (await request(ADMIN, 'POST', '/api/login', { email: 'owner@example.com', password: pw })).cookie;
    const meAdmin = (await request(ADMIN, 'GET', '/api/me', null, { Cookie: owner })).body;
    check('admin address: the owner signs in and is admin', !!owner && meAdmin.admin === true);
    const stats = await request(ADMIN, 'GET', '/api/admin/stats', null, { Cookie: owner });
    check('admin address: stats work', stats.status === 200 && stats.body.users === 2);
    check('admin address: the user dashboard is not served there', (await request(ADMIN, 'GET', '/api/config', null, { Cookie: owner })).status === 404);
    check('admin address: billing is not served there', (await request(ADMIN, 'GET', '/api/billing', null, { Cookie: owner })).status === 404);
    check('an admin-address session does not work on the main dashboard', (await request(MAIN, 'GET', '/api/config', null, { Cookie: owner })).status === 401);
    check('admin address: the page itself loads', (await request(ADMIN, 'GET', '/')).status === 200);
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
