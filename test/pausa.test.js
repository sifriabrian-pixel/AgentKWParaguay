const test = require('node:test');
const assert = require('node:assert');
const h = require('./helpers');
const repo = require('../src/repo');
const core = require('../src/core');
const agent = require('../src/agent');
const webhook = require('../src/webhook');
const config = require('../config/kw-py');
const db = require('../src/db');

const KW = '595974943000';
let n = 0;
const nuevo = () => `5959820${String(++n).padStart(5, '0')}`;
const sobre = (field, value) => ({ entry: [{ changes: [{ field, value }] }] });
const entra = (wa, body) => webhook.handlePayload(sobre('messages', { contacts: [], messages: [{ from: wa, id: `in.${++n}`, type: 'text', text: { body } }] }));
const equipo = (wa, body, extra = {}) => webhook.handlePayload(sobre('smb_message_echoes', { message_echoes: [{ from: KW, to: wa, id: `echo.${++n}`, type: 'text', text: { body }, ...extra }] }));
const envejecer = (wa, s = 60) => repo.updateLead(repo.getCurrentLead(wa).id, { last_inbound_at: new Date(Date.now() - s * 1000).toISOString() });
const salientes = (wa) => repo.history(wa).filter((m) => m.direction === 'out' && m.type === 'text');

async function charla(wa) {
  h.fakeClaude(h.toolThenText({}, 'Hola, soy el asistente.'));
  entra(wa, 'Hola');
  await agent.idle();
  envejecer(wa);
}

test.before(() => h.openDb(h.tmpDbPath()));

test('cuando responde una persona, el agente se calla y guarda los mensajes', async () => {
  const wa = nuevo();
  await charla(wa);
  equipo(wa, 'Hola, soy Luis, te ayudo yo');
  h.fakeClaude(() => { throw new Error('no debe llamar a Claude'); });
  entra(wa, 'Gracias Luis');
  await agent.idle();
  assert.equal(salientes(wa).length, 1);
  assert.equal(repo.pendingInbound(wa).length, 0);
  assert.ok(repo.history(wa).some((m) => m.body === 'Gracias Luis'));
  assert.ok(repo.events(repo.getCurrentLead(wa).id).some((e) => e.type === 'human_takeover'));
});

test('la pausa vence a las 24 hs del último mensaje de la persona y el agente retoma con contexto', async () => {
  const wa = nuevo();
  await charla(wa);
  equipo(wa, 'Te atiendo yo');
  const lead = repo.getCurrentLead(wa);
  const horas = (Date.parse(lead.paused_until) - Date.now()) / 3600000;
  assert.ok(horas > 23.9 && horas <= config.pausaHumana.horas);
  repo.updateLead(lead.id, { paused_until: new Date(Date.now() - 1000).toISOString() });
  h.fakeClaude(h.toolThenText({}, 'Acá estoy de nuevo.'));
  entra(wa, 'Hola?');
  await agent.idle();
  assert.equal(salientes(wa).length, 2);
  assert.match(JSON.stringify(core.toApiMessages(repo.history(wa))), /persona del equipo de KW.*Te atiendo yo/);
});

test('si la persona responde mientras el agente piensa, la respuesta del agente no sale', async () => {
  const wa = nuevo();
  await charla(wa);
  const llm = { chat: async () => { equipo(wa, 'Ya te contesto yo'); return { texto: 'Respuesta tardía' }; } };
  core.ingest({ conversationId: wa, text: '¿Precio?', messageId: `in.${++n}` });
  envejecer(wa);
  const out = await core.processPending(wa, undefined, { llm });
  assert.deepEqual(out.messages, []);
  assert.deepEqual(out.actions, []);
});

test('la respuesta automática de la app no pausa; tampoco una reacción', async () => {
  const wa = nuevo();
  await charla(wa);
  repo.updateLead(repo.getCurrentLead(wa).id, { last_inbound_at: new Date().toISOString() });
  equipo(wa, 'Gracias por comunicarte con KW');
  assert.equal(repo.isPaused(repo.getCurrentLead(wa)), false);
  envejecer(wa);
  equipo(wa, '', { type: 'reaction' });
  assert.equal(repo.isPaused(repo.getCurrentLead(wa)), false);
});

test('el mensaje de ausencia conocido no pausa aunque llegue horas después, y el agente sigue atendiendo', async () => {
  const wa = nuevo();
  await charla(wa);
  envejecer(wa, 5 * 3600);
  equipo(wa, 'En este momento no podemos responder, pero lo haremos lo antes posible en el horario habitual ✨\nMuchas gracias!');
  assert.equal(repo.isPaused(repo.getCurrentLead(wa)), false);
  h.fakeClaude(h.toolThenText({}, 'Claro, te cuento.'));
  entra(wa, 'Me interesa el monoambiente');
  await agent.idle();
  assert.equal(salientes(wa).at(-1).body, 'Claro, te cuento.');
  envejecer(wa);
  equipo(wa, 'En este momento no podemos responder, te llamo a las 15');
  assert.equal(repo.isPaused(repo.getCurrentLead(wa)), true);
});

test('un saludo rápido de una persona no vuelve automáticos los saludos iguales en otros chats', async () => {
  const a = nuevo(); const b = nuevo();
  await charla(a); await charla(b);
  repo.updateLead(repo.getCurrentLead(a).id, { last_inbound_at: new Date().toISOString() });
  equipo(a, 'Buenas');
  equipo(b, 'Buenas');
  assert.equal(repo.isPaused(repo.getCurrentLead(b)), true);
});

test('Argentina: el mensaje del equipo encuentra el chat aunque venga sin el 9', async () => {
  const wa = '5493415000001';
  await charla(wa);
  equipo('543415000001', 'Hola');
  assert.equal(repo.isPaused(repo.getCurrentLead(wa)), true);
});

test('lo que el equipo le escribe a un número interno no crea un lead, y el reenvío no duplica', async () => {
  equipo(config.internos[0].whatsapp, 'Hola Natalia');
  assert.equal(repo.getCurrentLead(config.internos[0].whatsapp), null);
  const wa = nuevo();
  equipo(wa, 'Hola', { id: 'echo.fijo' });
  equipo(wa, 'Hola', { id: 'echo.fijo' });
  assert.equal(db.get().prepare('SELECT COUNT(*) AS n FROM messages WHERE wa_id = ?').get(wa).n, 1);
});
