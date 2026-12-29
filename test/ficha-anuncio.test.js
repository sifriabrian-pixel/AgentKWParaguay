const test = require('node:test');
const assert = require('node:assert');
const h = require('./helpers');
const core = require('../src/core');
const catalogo = require('../src/catalogo');
const config = require('../config/kw-py');
const repo = require('../src/repo');

test.before(() => { h.openDb(h.tmpDbPath()); catalogo.sync(); });

const entrar = (wa, ad, body) => {
  core.ingest({ conversationId: wa, text: 'Hola', messageId: `m.${wa}`, metadata: { referral: { source_id: ad, source_type: 'ad', headline: 'VENTA', body } } });
  return core.buildContext(repo.getCurrentLead(wa), repo);
};

test('cada anuncio vinculado apunta a una ficha activa', () => {
  for (const id of Object.values(config.campanas.propiedadPorAnuncio)) assert.ok(catalogo.get(id), id);
});

test('con ficha vinculada, el agente recibe la ficha y no el texto del anuncio', () => {
  const ctx = entrar('595981000001', '120253416366360512', 'Departamento de 1 dormitorio con balcón');
  assert.match(ctx, /monoambiente/i);
  assert.match(ctx, /propiedad_id = 2162148449212724/);
  assert.doesNotMatch(ctx, /1 dormitorio/);
});

test('sin ficha, el texto del anuncio va solo como referencia', () => {
  const ctx = entrar('595981000002', '999', 'Casa en Luque');
  assert.match(ctx, /Casa en Luque/);
  assert.match(ctx, /no como fuente de datos/);
});

const MONO = '120253416366360512';
const DOS = '120253453252900512';

test('KW A10: si Meta no manda el anuncio, se reconoce por el mensaje prellenado', () => {
  const texto = Object.keys(config.campanas.textosPrellenados).find((t) => config.campanas.textosPrellenados[t] === DOS);
  core.ingest({ conversationId: '595981000003', text: `${texto}.`, messageId: 'm.a10', metadata: {} });
  const lead = repo.getCurrentLead('595981000003');
  assert.equal(lead.source, 'ctwa');
  assert.equal(lead.ad_id, DOS);
  assert.match(core.buildContext(lead, repo), /propiedad_id = 2162631190916570/);

  core.ingest({ conversationId: '595981000004', text: 'Hola, me interesa un monoambiente', messageId: 'm.a10b', metadata: {} });
  assert.equal(repo.getCurrentLead('595981000004').ad_id, null);
});

test('KW A09: si vuelve desde otro anuncio, el agente recibe la ficha del último hasta que se guarda la propiedad', () => {
  const wa = '595981000005';
  entrar(wa, DOS, 'x');
  core.applyGuardarDatos(wa, { datos: { propiedad_id: '2162631190916570' } }, repo);
  core.ingest({ conversationId: wa, text: 'Hola', messageId: 'm.a09', metadata: { referral: { source_id: MONO, source_type: 'ad' } } });
  const ctx = core.buildContext(repo.getCurrentLead(wa), repo);
  assert.match(ctx, /OTRO anuncio/);
  assert.match(ctx, /propiedad_id = 2162148449212724/);
  core.applyGuardarDatos(wa, { datos: { propiedad_id: '2162148449212724' } }, repo);
  assert.doesNotMatch(core.buildContext(repo.getCurrentLead(wa), repo), /OTRO anuncio/);
});
