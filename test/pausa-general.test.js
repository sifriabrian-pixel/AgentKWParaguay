// Pausa general: el agente entero se calla desde la página de pausa.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openDb, fakeClaude, captureSends, waPayload, text } = require('./helpers');
const webhook = require('../src/webhook');
const agent = require('../src/agent');
const repo = require('../src/repo');
const pausa = require('../src/pausa-general');

const LEAD = '5493415551234';
const idle = async () => { await new Promise((r) => setImmediate(r)); await agent.idle(); };
const entra = async (body) => { webhook.handlePayload(waPayload(LEAD, text(body))); await idle(); };
const pausar = () => pausa.cambiar({ pausado: true, por: 'Ana' });
const reactivar = () => pausa.cambiar({ pausado: false, por: 'Ana' });

let sent; let calls;
beforeEach(async () => {
  openDb(':memory:');
  pausa.iniciar();
  sent = captureSends();
  calls = fakeClaude(() => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'Te cuento.' }] }));
});

test('en pausa guarda los mensajes y no contesta; al reactivar contesta solo lo nuevo', async () => {
  pausar();
  await entra('hola, sigue disponible?');
  assert.equal(sent.length, 0);
  assert.equal(calls.length, 0);
  assert.equal(repo.pendingInbound(LEAD).length, 0);
  reactivar();
  await idle();
  assert.equal(sent.length, 0, 'lo viejo no se contesta');
  await entra('hola de nuevo');
  assert.equal(sent.length, 1);
  assert.match(JSON.stringify(calls[0].messages), /sigue disponible/, 'pero lo viejo queda en el historial');
});

test('si lo pausan mientras arma la respuesta, esa respuesta no sale', async () => {
  calls = fakeClaude(() => { pausar(); return { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Te cuento.' }] }; });
  await entra('hola');
  assert.equal(calls.length, 1);
  assert.equal(sent.length, 0);
});

test('la pausa sobrevive a un reinicio, y un archivo roto arranca en pausa', () => {
  const carpeta = fs.mkdtempSync(path.join(os.tmpdir(), 'pausa-'));
  pausa.iniciar({ carpeta });
  pausar();
  pausa.iniciar({ carpeta });
  assert.equal(pausa.pausado(), true);
  assert.equal(pausa.estado().por, 'Ana');
  reactivar();
  pausa.iniciar({ carpeta });
  assert.equal(pausa.pausado(), false);
  assert.equal(pausa.estado().historial.length, 2);
  fs.writeFileSync(path.join(carpeta, 'pausa.json'), '{rot');
  pausa.iniciar({ carpeta });
  assert.equal(pausa.pausado(), true);
});

test('la dirección /pausa exige la clave', async () => {
  const { startServer } = require('../index');
  process.env.PORT = '0';
  process.env.PAUSA_TOKEN = 'clave-de-prueba';
  const server = startServer();
  await new Promise((r) => (server.listening ? r() : server.once('listening', r)));
  const url = `http://127.0.0.1:${server.address().port}/pausa`;
  const pedir = (token, body) => fetch(url, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}` }, body: body && JSON.stringify(body) });
  try {
    assert.equal((await fetch(url)).status, 401);
    assert.equal((await pedir('otra', { pausado: true })).status, 401);
    assert.equal(pausa.pausado(), false);
    assert.equal((await pedir('clave-de-prueba', { pausado: 'si' })).status, 400);
    assert.equal((await (await pedir('clave-de-prueba', { pausado: true, por: 'Ana' })).json()).pausado, true);
    assert.equal(pausa.pausado(), true);
    assert.equal((await (await pedir('clave-de-prueba')).json()).por, 'Ana');
    delete process.env.PAUSA_TOKEN;
    assert.equal((await pedir('undefined')).status, 404, 'sin clave configurada no existe');
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
