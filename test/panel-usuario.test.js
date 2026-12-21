const test = require('node:test');
const assert = require('node:assert');
const { Readable } = require('stream');
const panel = require('../src/panel');

async function estado(credencial) {
  const req = Readable.from([]);
  req.method = 'GET';
  req.headers = { authorization: `Basic ${Buffer.from(credencial).toString('base64')}` };
  let status;
  const res = { writeHead: (s) => { status = s; }, end: () => {} };
  await panel.handle(req, res, new URL('http://x/kw'));
  return status;
}

test('con DASHBOARD_USER el panel pide ese usuario, sin distinguir mayúsculas', async (t) => {
  const antes = { u: process.env.DASHBOARD_USER, p: process.env.DASHBOARD_PASSWORD };
  t.after(() => {
    for (const [k, v] of [['DASHBOARD_USER', antes.u], ['DASHBOARD_PASSWORD', antes.p]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });
  process.env.DASHBOARD_PASSWORD = 'clave-test';
  process.env.DASHBOARD_USER = 'KWParaguay';
  assert.equal(await estado('kwparaguay:clave-test'), 302);
  assert.equal(await estado('otro:clave-test'), 401);
  assert.equal(await estado('KWParaguay:mala'), 401);
  delete process.env.DASHBOARD_USER;
  assert.equal(await estado('otro:clave-test'), 302);
});
