const test = require('node:test');
const assert = require('node:assert');
const h = require('./helpers');

const config = require('../config/kw-py');
const repo = require('../src/repo');
const agent = require('../src/agent');
const webhook = require('../src/webhook');
const whatsapp = require('../src/whatsapp');
const { prometeAsesor } = require('../src/core');
const { createTestAdapter } = require('../src/test-adapter');

const ANA = { id: 'ana', nombre: 'Ana', whatsapp: '595981000201', activa: true, flujos: ['compra', 'alquiler'], zonas: [], proyectos: [] };
const BETO = { id: 'beto', nombre: 'Beto', whatsapp: '595981000202', activa: true, flujos: ['compra'], zonas: [], proyectos: [] };
const INACTIVA = { id: 'ines', nombre: 'Inés', whatsapp: '595981000203', activa: false, flujos: ['compra'], zonas: [], proyectos: [] };
const OFICINA = { nombre: 'Oficina', whatsapp: '595981000300' };
const RECLUTAMIENTO = { nombre: 'Rocío', whatsapp: '595981000400' };

function equipo({ asesores = [ANA, BETO, INACTIVA], oficina = OFICINA, reclutamiento = RECLUTAMIENTO } = {}) {
  config.asesores = asesores;
  config.oficina = oficina;
  config.reclutamiento = reclutamiento;
}

const COMPRA = { nombre: 'Luz', tipo: 'casa', zona: 'Luque', presupuesto: 90000, moneda: 'USD' };
let n = 0;
const lead = () => `59598200${String(n += 1).padStart(4, '0')}`;
const msg = (wa, text) => ({ conversationId: wa, from: wa, text });
const avisos = (out) => out.actions.filter((a) => a.type === 'notify_advisor');

test('lead calificado que cierra el flujo: se deriva al asesor del flujo con sus datos', async () => {
  equipo();
  const adapter = createTestAdapter();
  h.fakeClaude(h.toolThenText({ flujo: 'compra', datos: COMPRA }, 'Le paso su consulta a un asesor. [HANDOFF_COMPRADOR]'));
  const wa = lead();
  const out = await adapter.handleMessage(msg(wa, 'busco casa en Luque'));

  assert.equal(avisos(out).length, 1);
  const p = avisos(out)[0].payload;
  assert.equal(p.to, ANA.whatsapp);
  assert.equal(p.regla, 'flujo');
  assert.equal(p.template, 'nuevo_lead_asesor');
  assert.deepEqual(p.params, {
    motivo: 'Lead calificado',
    nombre: 'Luz',
    telefono: `+${wa}`,
    flujo: 'Compra',
    datos: 'casa, Luque, hasta USD 90.000',
    resumen: '-',
  });
  assert.match(p.texto, /Nombre: Luz/);
  assert.equal(out.state.derived, true);
  const guardado = repo.getCurrentLead(wa);
  assert.equal(guardado.status, 'derivado');
  assert.equal(guardado.asesor_id, 'ana');
  assert.ok(guardado.derived_at);
});

test('los leads de un flujo se reparten por turnos entre los asesores activos', async () => {
  equipo();
  const adapter = createTestAdapter();
  const destinos = [];
  for (let i = 0; i < 4; i++) {
    h.fakeClaude(h.toolThenText({ flujo: 'compra', datos: COMPRA }, 'Listo. [HANDOFF_COMPRADOR]'));
    destinos.push(avisos(await adapter.handleMessage(msg(lead(), 'hola')))[0].payload.to);
  }
  assert.deepEqual(destinos, [ANA.whatsapp, BETO.whatsapp, ANA.whatsapp, BETO.whatsapp]);

  // Alquiler tiene su propio turno y solo lo atiende Ana.
  h.fakeClaude(h.toolThenText({ flujo: 'alquiler', datos: COMPRA }, 'Listo. [HANDOFF_ARRENDATARIO]'));
  assert.equal(avisos(await adapter.handleMessage(msg(lead(), 'hola')))[0].payload.to, ANA.whatsapp);
});

test('se deriva una sola vez aunque el LLM repita el tag', async () => {
  equipo();
  const adapter = createTestAdapter();
  const wa = lead();
  h.fakeClaude(h.toolThenText({ flujo: 'compra', datos: COMPRA }, 'Listo. [HANDOFF_COMPRADOR]'));
  assert.equal(avisos(await adapter.handleMessage(msg(wa, 'hola'))).length, 1);
  const calls = h.fakeClaude(h.toolThenText({ datos: { pide_humano: true } }, 'Ya le avisé al asesor. [HANDOFF_COMPRADOR]'));
  const otra = await adapter.handleMessage(msg(wa, '¿y el asesor?'));
  assert.equal(avisos(otra).length, 0);
  assert.match(calls[0].system[1].text, /YA fue derivado/);
  assert.equal(adapter.actions.filter((a) => a.type === 'notify_advisor').length, 1);
});

test('KW A03: si el agente cierra o promete un asesor, se deriva aunque falten datos y el aviso dice cuáles', async () => {
  equipo();
  const adapter = createTestAdapter();
  h.fakeClaude(h.toolThenText({ flujo: 'compra', datos: { tipo: 'casa', zona: 'Luque' } }, 'Le paso con un asesor. [HANDOFF_COMPRADOR]'));
  const conTag = await adapter.handleMessage(msg(lead(), 'casa en Luque'));
  assert.equal(avisos(conTag).length, 1);
  assert.equal(avisos(conTag)[0].payload.motivo, 'Lead sin calificar (falta: presupuesto)');
  assert.equal(conTag.state.derived, true);

  h.fakeClaude(h.toolThenText({ flujo: 'compra', datos: { tipo: 'casa' } }, 'Un asesor te va a escribir por acá. ¿Me decís tu nombre?'));
  assert.equal(avisos(await adapter.handleMessage(msg(lead(), 'quiero verla'))).length, 1);
});

test('KW A03: qué cuenta como promesa de asesor', () => {
  for (const t of [
    'Un asesor de Keller Williams te va a contactar por este medio.', 'Le paso tu consulta a un asesor de Keller Williams que tiene la info.',
    'Te paso tu consulta a un asesor.', 'Ya le avisé al asesor que te interesa.', 'La ficha te la va a pasar un asesor. Un asesor te va a pasar todo.',
    'Le voy a pedir la info a un asesor para que te la pase.', 'Le pido al asesor la ficha completa.', 'Un asesor se va a comunicar con vos.',
    'El asesor te explica bien las formas de pago, ya lo dejé anotado.', 'La ficha no dice nada, así que eso te lo responde el asesor.', 'La visita la coordina con vos un asesor de Keller Williams. ¿Me decís tu nombre?',
  ]) assert.equal(prometeAsesor(t), true, t);
  for (const t of [
    'El asesor te confirma la disponibilidad y los demás detalles.', 'Un asesor te va a confirmar la disponibilidad.', '¿Querés que le pase tu consulta a un asesor?',
    'Para pasarle tu consulta a un asesor, ¿me decís tu nombre?', 'Decime tu nombre y te paso con un asesor.', '¿Me decís tu nombre así le paso tu consulta?',
    'Para que el asesor te acerque opciones que se ajusten, ¿con qué presupuesto contás?', '😊 Claro, te paso la info 👇', '⭐ Quiero ser asesor',
    'Ofrece capacitación para que cada asesor crezca en su carrera.',
  ]) assert.equal(prometeAsesor(t), false, t);
});

test('KW A03: un postulante descalificado no se deriva aunque el agente lo prometa', async () => {
  equipo();
  const adapter = createTestAdapter();
  h.fakeClaude(h.toolThenText({ flujo: 'reclutamiento', datos: { ciudad: 'Luque', descalificado: true } }, 'El equipo te va a contactar. [AGENDA_ENTREVISTA]'));
  assert.equal(avisos(await adapter.handleMessage(msg(lead(), 'hola'))).length, 0);
});

test('KW A06: un colega se deriva en el momento, etiquetado; desde un anuncio va al equipo de ese anuncio', async () => {
  equipo({ asesores: [...LIVING, ...INNOVARTE] });
  const adapter = createTestAdapter({ ads: { 'AD-COL': { campaign_name: 'x', ad_account_id: config.equipos.living.cuentas[0] } } });
  h.fakeClaude(h.toolThenText({ datos: { colega: true } }, 'Perfecto 🙌'));
  const p = avisos(await adapter.handleMessage({ ...msg(lead(), 'Es para un cliente'), metadata: { referral: { source_id: 'AD-COL', source_type: 'ad' } } }))[0].payload;
  assert.equal(p.params.motivo, 'Colega: consulta por un cliente suyo');
  assert.match(p.params.resumen, /colega/);
  assert.equal(p.to, LIVING[0].whatsapp);
});

test('datos completos sin tag de cierre: todavía no deriva', async () => {
  equipo();
  const adapter = createTestAdapter();
  h.fakeClaude(h.toolThenText({ flujo: 'compra', datos: COMPRA }, '¿Lo pagaría al contado o financiado?'));
  assert.equal(avisos(await adapter.handleMessage(msg(lead(), 'hola'))).length, 0);
});

test('pide hablar con una persona: deriva en el momento aunque falten datos', async () => {
  equipo();
  const adapter = createTestAdapter();
  h.fakeClaude(h.toolThenText({ flujo: 'alquiler', datos: { pide_humano: true } }, 'Le paso con una persona del equipo.'));
  const out = await adapter.handleMessage(msg(lead(), 'quiero hablar con alguien', ));
  assert.equal(avisos(out).length, 1);
  assert.equal(avisos(out)[0].payload.to, ANA.whatsapp);
  assert.equal(avisos(out)[0].payload.motivo, 'Pidió hablar con una persona (sin calificar)');

  // Sin flujo todavía → oficina.
  h.fakeClaude(h.toolThenText({ datos: { pide_humano: true } }, 'Le paso con una persona del equipo.'));
  const sinFlujo = await adapter.handleMessage(msg(lead(), 'pasame con una persona'));
  assert.equal(avisos(sinFlujo)[0].payload.to, OFICINA.whatsapp);
  assert.equal(avisos(sinFlujo)[0].payload.regla, 'oficina');
});

test('reclutamiento va al responsable; sin asesores para el flujo, a la oficina', async () => {
  equipo();
  const adapter = createTestAdapter();
  h.fakeClaude(h.toolThenText({ flujo: 'reclutamiento', datos: { nombre: 'Leo', ciudad: 'Luque', disponibilidad: 'parcial', entrevistaConfirmada: true } }, 'Listo. [AGENDA_ENTREVISTA]'));
  const rec = avisos(await adapter.handleMessage(msg(lead(), 'quiero ser asesor')))[0].payload;
  assert.equal(rec.to, RECLUTAMIENTO.whatsapp);
  assert.equal(rec.regla, 'reclutamiento');
  assert.equal(rec.params.flujo, 'Quiere ser asesor');

  // Nadie atiende captación → oficina.
  h.fakeClaude(h.toolThenText({ flujo: 'captacion', datos: { tipo: 'casa', zona: 'Luque' } }, 'Listo. [HANDOFF_PROPIETARIO]'));
  const cap = avisos(await adapter.handleMessage(msg(lead(), 'quiero vender mi casa')))[0].payload;
  assert.equal(cap.to, OFICINA.whatsapp);
  assert.equal(cap.regla, 'oficina');
  assert.match(cap.params.datos, /casa, Luque/);
});

test('propietario que quiere alquilar su propiedad: va a la oficina', async () => {
  equipo();
  const adapter = createTestAdapter();
  h.fakeClaude(h.toolThenText({ datos: { nombre: 'Rosa', tipo: 'casa', zona: 'Luque', derivar_oficina: true, observacion: 'Propietario quiere alquilar su propiedad' } }, 'Le paso su consulta a la oficina.'));
  const p = avisos(await adapter.handleMessage(msg(lead(), 'quiero poner en alquiler mi casa')))[0].payload;
  assert.equal(p.to, OFICINA.whatsapp);
  assert.equal(p.params.motivo, 'Consulta para la oficina');
  assert.equal(p.params.resumen, 'Propietario quiere alquilar su propiedad');
});

test('consulta por una propiedad del catálogo: compra califica con el nombre, sin presupuesto', async () => {
  equipo();
  const adapter = createTestAdapter();
  const prop = h.db.get().prepare('SELECT * FROM propiedades LIMIT 1').get();
  h.fakeClaude(h.toolThenText({ datos: { nombre: 'Luz', propiedad_id: prop.id } }, 'Le paso con un asesor. [HANDOFF_COMPRADOR]'));
  const out = await adapter.handleMessage(msg(lead(), 'me interesa esa propiedad'));
  assert.equal(out.state.qualified, true);
  const p = avisos(out)[0].payload;
  assert.match(p.params.resumen, new RegExp(`Consulta por ${prop.tipo}`));
  assert.ok(!/\n/.test(Object.values(p.params).join('')), 'las variables de la plantilla van en una sola línea');
});

test('el adapter de WhatsApp avisa por plantilla y, si falla, por mensaje común', async () => {
  equipo();
  const originalTemplate = whatsapp.sendTemplate;
  try {
    // Plantilla aprobada.
    h.openDb(h.tmpDbPath());
    let sent = h.captureSends();
    const plantillas = [];
    whatsapp.sendTemplate = async (to, nombre, idioma, params) => { plantillas.push({ to, nombre, idioma, params }); return { messages: [{ id: 'wamid.t' }] }; };
    h.fakeClaude(h.toolThenText({ flujo: 'compra', datos: COMPRA }, 'Listo. [HANDOFF_COMPRADOR]'));
    let wa = lead();
    webhook.handlePayload(h.waPayload(wa, h.text('hola')));
    await agent.idle();
    assert.equal(plantillas.length, 1);
    assert.equal(plantillas[0].nombre, 'nuevo_lead_asesor');
    assert.equal(plantillas[0].params.telefono, `+${wa}`);
    assert.deepEqual(sent.map((s) => s.to), [wa]);
    assert.ok(repo.events(repo.getCurrentLead(wa).id).some((e) => e.type === 'advisor_notified' && e.payload.via === 'plantilla'));

    // Plantilla todavía sin aprobar: el aviso sale como texto.
    whatsapp.sendTemplate = async () => { throw new Error('WhatsApp API 404: template not found'); };
    sent = h.captureSends();
    h.fakeClaude(h.toolThenText({ flujo: 'compra', datos: COMPRA }, 'Listo. [HANDOFF_COMPRADOR]'));
    wa = lead();
    webhook.handlePayload(h.waPayload(wa, h.text('hola')));
    await agent.idle();
    assert.equal(sent.length, 2);
    const aviso = sent.find((s) => s.to !== wa);
    assert.match(aviso.text, /Nuevo lead de WhatsApp para atender\./);
    assert.match(aviso.text, new RegExp(`Teléfono: \\+${wa}`));
    assert.ok(repo.events(repo.getCurrentLead(wa).id).some((e) => e.type === 'advisor_notified' && e.payload.via === 'texto'));
  } finally {
    whatsapp.sendTemplate = originalTemplate;
  }
});

test('un número del equipo que le escribe al agente no es un lead', async () => {
  equipo();
  h.openDb(h.tmpDbPath());
  const calls = h.fakeClaude(h.toolThenText(null, 'Hola'));
  const sent = h.captureSends();
  webhook.handlePayload(h.waPayload(ANA.whatsapp, h.text('hola')));
  webhook.handlePayload(h.waPayload(OFICINA.whatsapp, h.text('hola')));
  await agent.idle();
  assert.equal(calls.length, 0);
  assert.equal(sent.length, 0);
  assert.equal(h.db.get().prepare('SELECT COUNT(*) n FROM leads').get().n, 0);
});

// ── KW (2026-12-01): pauta → asesores, orgánico → Luis, reclutamiento → Dorisdeis ──
const LUIS = { nombre: 'Luis Acosta', whatsapp: '595981000500' };
const ANUNCIO = { source_id: 'AD9', source_type: 'ad', headline: 'Casas en Luque' };

test('KW: el cliente que escribe directo va a orgánicos; la pauta sin equipo identificado, al respaldo', async () => {
  equipo();
  config.organico = LUIS;
  try {
    const adapter = createTestAdapter();
    h.fakeClaude(h.toolThenText({ flujo: 'compra', datos: COMPRA }, 'Te paso con un asesor. [HANDOFF_COMPRADOR]'));
    const organico = avisos(await adapter.handleMessage(msg(lead(), 'quiero comprar una casa')))[0].payload;
    assert.equal(organico.to, LUIS.whatsapp);
    assert.equal(organico.regla, 'organico');

    h.fakeClaude(h.toolThenText({ flujo: 'compra', datos: COMPRA }, 'Te paso con un asesor. [HANDOFF_COMPRADOR]'));
    const wa = lead();
    const pauta = avisos(await adapter.handleMessage({ ...msg(wa, 'Hola, quiero info'), metadata: { referral: ANUNCIO } }))[0].payload;
    // Planilla de KW: pauta sin equipo identificado → respaldo (orgánicos).
    assert.equal(pauta.to, LUIS.whatsapp);
    assert.equal(pauta.regla, 'origen_no_identificado');
  } finally {
    config.organico = { nombre: 'Orgánicos', whatsapp: '[PENDIENTE]' };
  }
});

test('KW: si pide hablar con una persona sin venir de pauta, también va a orgánicos; reclutamiento siempre a su responsable', async () => {
  equipo();
  config.organico = LUIS;
  try {
    const adapter = createTestAdapter();
    h.fakeClaude(h.toolThenText({ datos: { nombre: 'Leo', pide_humano: true } }, 'Te paso con una persona del equipo.'));
    const humano = avisos(await adapter.handleMessage(msg(lead(), 'quiero hablar con alguien')))[0].payload;
    assert.equal(humano.to, LUIS.whatsapp);

    h.fakeClaude(h.toolThenText({ flujo: 'reclutamiento', datos: { nombre: 'Sol', ciudad: 'Asunción', disponibilidad: 'completa', entrevistaConfirmada: true } }, 'Listo. [AGENDA_ENTREVISTA]'));
    const rec = avisos(await adapter.handleMessage(msg(lead(), 'quiero ser asesor')))[0].payload;
    assert.equal(rec.to, RECLUTAMIENTO.whatsapp);
  } finally {
    config.organico = { nombre: 'Orgánicos', whatsapp: '[PENDIENTE]' };
  }
});

test('KW: el responsable de orgánicos es del equipo: si le escribe al agente, no se le responde', () => {
  config.organico = LUIS;
  try {
    assert.equal(require('../src/ruteo').esNumeroInterno(LUIS.whatsapp), true);
  } finally {
    config.organico = { nombre: 'Orgánicos', whatsapp: '[PENDIENTE]' };
  }
});

// ── KW (2026-12-11): planilla de equipos Living / Innovarte ──
const LIVING = [
  { id: 'enrique', nombre: 'Enrique', whatsapp: '595981000601', equipo: 'living', activa: true, flujos: ['compra', 'alquiler', 'captacion'] },
  { id: 'grecia', nombre: 'Grecia', whatsapp: '595981000602', equipo: 'living', activa: true, flujos: ['compra', 'alquiler', 'captacion'] },
];
const INNOVARTE = [
  { id: 'mauricio', nombre: 'Mauricio', whatsapp: '595981000701', equipo: 'innovarte', activa: true, flujos: ['compra', 'alquiler', 'captacion'] },
  { id: 'carlos', nombre: 'Carlos', whatsapp: '595981000702', equipo: 'innovarte', activa: true, flujos: ['compra', 'alquiler', 'captacion'] },
  { id: 'nathali', nombre: 'Nathali', whatsapp: '595981000703', equipo: 'innovarte', activa: false, flujos: ['compra', 'alquiler', 'captacion'] },
];

async function leadDePauta(adapter, campana, adId = 'AD-X') {
  const wa = lead();
  h.fakeClaude(h.toolThenText({ flujo: 'compra', datos: { tipo: 'casa', zona: 'Luque' } }, '¿Con qué presupuesto contás?'));
  await adapter.handleMessage({ ...msg(wa, 'Hola, quiero info'), metadata: { referral: { ...ANUNCIO, source_id: adId } } });
  if (campana) repo.updateLead(repo.getCurrentLead(wa).id, { campaign_name: campana, campaign_status: 'parse_failed' });
  h.fakeClaude(h.toolThenText({ datos: { presupuesto: 90000, moneda: 'USD' } }, 'Te paso con un asesor. [HANDOFF_COMPRADOR]'));
  return avisos(await adapter.handleMessage(msg(wa, 'hasta 90 mil dólares')))[0]?.payload;
}

test('KW: la pauta de Living rota entre los asesores de Living; la de Innovarte, entre los de Innovarte (sin inactivos)', async () => {
  equipo({ asesores: [...LIVING, ...INNOVARTE] });
  config.organico = LUIS;
  try {
    const adapter = createTestAdapter();
    const living = [];
    for (let i = 0; i < 3; i++) living.push((await leadDePauta(adapter, 'Pauta Living - Departamentos Recoleta')).to);
    assert.deepEqual(living, ['595981000601', '595981000602', '595981000601']);

    const innovarte = [];
    for (let i = 0; i < 3; i++) innovarte.push((await leadDePauta(adapter, 'INNOVARTE | Casas Luque')).to);
    assert.deepEqual(innovarte, ['595981000701', '595981000702', '595981000701']);
  } finally {
    config.organico = { nombre: 'Orgánicos', whatsapp: '[PENDIENTE]' };
  }
});

test('KW: sin nombre de campaña se usa la lista manual por anuncio; si no figura, va al respaldo', async () => {
  equipo({ asesores: [...LIVING, ...INNOVARTE] });
  config.organico = LUIS;
  const antes = config.campanas.equipoPorAnuncio;
  config.campanas.equipoPorAnuncio = { 'AD-LIV-1': 'living' };
  try {
    const adapter = createTestAdapter();
    const manual = await leadDePauta(adapter, null, 'AD-LIV-1');
    assert.equal(manual.to, LIVING[0].whatsapp);
    const desconocido = await leadDePauta(adapter, 'Promo diciembre', 'AD-OTRO');
    assert.equal(desconocido.to, LUIS.whatsapp);
    assert.equal(desconocido.regla, 'origen_no_identificado');
  } finally {
    config.campanas.equipoPorAnuncio = antes;
    config.organico = { nombre: 'Orgánicos', whatsapp: '[PENDIENTE]' };
  }
});

test('KW: si el equipo identificado no tiene asesores activos, va a la oficina (respaldo)', async () => {
  equipo({ asesores: [{ ...LIVING[0], activa: false }] });
  try {
    const adapter = createTestAdapter();
    const p = await leadDePauta(adapter, 'Pauta Living');
    assert.equal(p.to, OFICINA.whatsapp);
    assert.equal(p.regla, 'oficina');
  } finally {
    config.organico = { nombre: 'Orgánicos', whatsapp: '[PENDIENTE]' };
  }
});

test('KW: Natalia queda como número interno aunque no reciba leads', () => {
  const antes = config.internos;
  config.internos = [{ nombre: 'Natalia', whatsapp: '595994359511' }];
  try {
    assert.equal(require('../src/ruteo').esNumeroInterno('595994359511'), true);
  } finally {
    config.internos = antes;
  }
});

test('KW: la cuenta publicitaria del anuncio decide el equipo, aunque el nombre de la campaña no lo diga', async () => {
  equipo({ asesores: [...LIVING, ...INNOVARTE] });
  config.organico = LUIS;
  const antes = { l: config.equipos.living.cuentas, i: config.equipos.innovarte.cuentas };
  config.equipos.living.cuentas = ['act_111'];
  config.equipos.innovarte.cuentas = ['222'];
  try {
    const adapter = createTestAdapter();
    const conCuenta = async (cuenta, adId) => {
      const wa = lead();
      h.fakeClaude(h.toolThenText({ flujo: 'compra', datos: { tipo: 'departamento', zona: 'Asunción' } }, '¿Con qué presupuesto contás?'));
      await adapter.handleMessage({ ...msg(wa, 'Hola'), metadata: { referral: { ...ANUNCIO, source_id: adId } } });
      repo.updateLead(repo.getCurrentLead(wa).id, { campaign_name: 'Charles de Gaulle Mono - Ventas', ad_account_id: cuenta, campaign_status: 'parse_failed' });
      h.fakeClaude(h.toolThenText({ datos: { presupuesto: 120000, moneda: 'USD' } }, 'Te paso con un asesor. [HANDOFF_COMPRADOR]'));
      return avisos(await adapter.handleMessage(msg(wa, '120 mil')))[0].payload;
    };
    assert.equal((await conCuenta('111', 'AD-C1')).to, LIVING[0].whatsapp);
    assert.equal((await conCuenta('222', 'AD-C2')).to, INNOVARTE[0].whatsapp);
    const otra = await conCuenta('999', 'AD-C3');
    assert.equal(otra.to, LUIS.whatsapp);
    assert.equal(otra.regla, 'origen_no_identificado');
  } finally {
    config.equipos.living.cuentas = antes.l;
    config.equipos.innovarte.cuentas = antes.i;
    config.organico = { nombre: 'Orgánicos', whatsapp: '[PENDIENTE]' };
  }
});
