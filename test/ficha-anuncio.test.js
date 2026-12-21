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
