const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const h = require('./helpers');
const catalogo = require('../src/catalogo');
const inventario = require('../src/inventario');

const CAB = 'id,estado,operacion,tipo,ciudad,barrio,direccion,precio,moneda,descripcion,link,dormitorios,banos,cocheras,m2,m2_terreno,asesor';
const fila = (o = {}) => {
  const f = { id: '2100000000000001', estado: 'activa', operacion: 'venta', tipo: 'departamento', ciudad: 'Asunción', barrio: 'Recoleta', direccion: 'Calle Uno', precio: '90000', moneda: 'USD', descripcion: 'Lindo', link: 'https://kwparaguay.kw.com/x', dormitorios: '2', banos: '1', cocheras: '', m2: '50', m2_terreno: '', asesor: 'Ana', ...o };
  return CAB.split(',').map((k) => `"${String(f[k]).replace(/"/g, '""')}"`).join(',');
};
const csv = (...filas) => [CAB, ...filas].join('\r\n');
const abrir = () => h.openDb(h.tmpDbPath());

test('lee campos con comas, comillas y saltos de línea', () => {
  const { filas } = inventario.parseCsv(csv(fila({ descripcion: 'Línea 1, con coma\nLínea "2"' })));
  assert.equal(filas.length, 1);
  assert.equal(filas[0].descripcion, 'Línea 1, con coma\nLínea "2"');
  assert.equal(filas[0].asesor, 'Ana');
});

test('números de la planilla', () => {
  assert.deepEqual(['97000', '38.2', '1.180.000.000', '1.500,50', '', 'x'].map(inventario.numero), [97000, 38.2, 1180000000, 1500.5, null, null]);
});

test('un precio imposible no se carga; el resto de la ficha sí', () => {
  const avisos = [];
  const p = inventario.normalizar({ id: '2155101700155700', operacion: 'venta', tipo: 'casa', precio: '1180000000000', moneda: 'PYG', link: 'x', descripcion: 'd' }, avisos);
  assert.equal(p.precio, null);
  assert.equal(avisos.length, 1);
});

test('monoambiente cargado como 1 dormitorio se corrige; un edificio con varias tipologías no', () => {
  const base = { id: '2100000000000001', operacion: 'venta', tipo: 'departamento', precio: '90000', moneda: 'USD', link: 'x', dormitorios: '1' };
  const mono = inventario.normalizar({ ...base, descripcion: 'VENTA MONOAMBIENTE en More' });
  assert.deepEqual([mono.tipo, mono.dormitorios], ['monoambiente', 0]);
  const edificio = inventario.normalizar({ ...base, descripcion: 'Monoambiente 34 m2, 1 Dormitorio 38 m2' });
  assert.deepEqual([edificio.tipo, edificio.dormitorios], ['departamento', 1]);
});

test('los teléfonos de la descripción no llegan al agente', () => {
  const p = inventario.normalizar({ id: '2100000000000001', operacion: 'venta', tipo: 'casa', precio: '90000', moneda: 'USD', link: 'x', descripcion: 'Llamar 0981 123 456 o +595 981 123456. USD 90.000' });
  assert.doesNotMatch(p.descripcion, /123/);
  assert.match(p.descripcion, /USD 90\.000/);
});

test('solo entran las activas; la ficha fija queda hasta que la planilla la traiga', () => {
  abrir();
  let r = inventario.cargarCsv(csv(fila(), fila({ id: '2100000000000002', estado: 'vendida' })));
  assert.equal(r.total, 2);
  assert.ok(catalogo.get('2162631190916570'));
  assert.equal(catalogo.get('2100000000000002'), null);
  r = inventario.cargarCsv(csv(fila(), fila({ id: '2162631190916570', estado: 'vendida' })));
  assert.equal(r.total, 1);
  assert.equal(catalogo.get('2162631190916570'), null);
});

test('una planilla vacía, recortada o sin columnas no borra el catálogo', () => {
  abrir();
  inventario.cargarCsv(csv(...[1, 2, 3, 4, 5, 6].map((n) => fila({ id: `210000000000000${n}` }))));
  assert.equal(catalogo.activas(), 7);
  assert.throws(() => inventario.cargarCsv(csv()));
  assert.throws(() => inventario.cargarCsv(csv(fila())));
  assert.throws(() => inventario.cargarCsv('a,b\n1,2'), /faltan columnas/);
  assert.equal(catalogo.activas(), 7);
});

test('si la planilla falla o pide iniciar sesión, sigue lo anterior', async () => {
  abrir();
  inventario.cargarCsv(csv(fila()));
  const srv = http.createServer((req, res) => { res.writeHead(req.url === '/500' ? 500 : 200, { 'Content-Type': 'text/html' }); res.end('<html>login</html>'); });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${srv.address().port}`;
  assert.equal(await inventario.actualizar(`${url}/500`), null);
  assert.equal(await inventario.actualizar(`${url}/login`), null);
  assert.equal(catalogo.activas(), 2);
  srv.closeAllConnections();
  srv.close();
});

test('KW A09: encuentra las dos calles escritas juntas y la calle mal escrita en la ficha', () => {
  abrir();
  inventario.cargarCsv(csv(
    fila({ id: '2100000000000001', direccion: 'Charles the Gaulle c/ Dr Eulogio Estigarribia c/ Dr Eulogio Estigarribia' }),
    fila({ id: '2100000000000002', direccion: 'Hassler c/ y Charlles de Gaulle' }),
    fila({ id: '2100000000000003', barrio: 'Villa Morra', descripcion: 'Muy cerca de Recoleta' }),
  ));
  const ids = (zona) => catalogo.buscar({ zona }).propiedades.map((p) => p.id).filter((id) => id !== '2162631190916570'); // sin la ficha fija
  assert.deepEqual(ids('Charles de Gaulle Eulogio Estigarribia'), ['2100000000000001']);
  assert.deepEqual(ids('Charles de Gaulle c/ Eulogio Estigarribia'), ['2100000000000001']);
  assert.deepEqual(ids('Charles de Gaulle'), ['2100000000000001', '2100000000000002']);
  assert.ok(!ids('Recoleta').includes('2100000000000003'), 'cerca de un barrio no es ese barrio');
});
