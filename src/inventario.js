// Inventario de KW: planilla de Google (config.catalogo.planilla) leída como CSV
// público. KW la actualiza sola cada 6 horas; acá se lee cada hora. Si no se puede
// leer o viene rara, no se toca nada: siguen las últimas propiedades buenas, que
// quedan guardadas en la base.
const fs = require('fs');
const path = require('path');
const config = require('../config/kw-py');
const catalogo = require('./catalogo');

const TIMEOUT_MS = 30000;
const OBLIGATORIAS = ['id', 'estado', 'operacion', 'tipo', 'precio', 'moneda', 'link'];
// Fuera de estos valores el precio está mal cargado (p. ej. tres ceros de más).
const PRECIO_POSIBLE = {
  venta: { USD: [3000, 30e6], PYG: [20e6, 200e9] },
  alquiler: { USD: [50, 60000], PYG: [300e3, 400e6] },
};

const plano = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
const texto = (s) => String(s || '').trim() || null;

// CSV con comillas, comas y saltos de línea dentro de los campos.
function parseCsv(csv) {
  const filas = [];
  let fila = [];
  let campo = '';
  let comillas = false;
  const s = csv.replace(/^\uFEFF/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (comillas) {
      if (c === '"' && s[i + 1] === '"') { campo += '"'; i++; }
      else if (c === '"') comillas = false;
      else campo += c;
    } else if (c === '"') comillas = true;
    else if (c === ',') { fila.push(campo); campo = ''; }
    else if (c === '\n') { fila.push(campo.replace(/\r$/, '')); filas.push(fila); fila = []; campo = ''; }
    else campo += c;
  }
  if (campo || fila.length) { fila.push(campo.replace(/\r$/, '')); filas.push(fila); }
  const [cabecera = [], ...resto] = filas;
  const claves = cabecera.map((k) => plano(k));
  return { claves, filas: resto.filter((f) => f.some((v) => v.trim())).map((f) => Object.fromEntries(claves.map((k, i) => [k, f[i] || '']))) };
}

// "97000", "38.2", "1.180.000.000", "1.500,50"
function numero(v) {
  let s = String(v || '').replace(/[^\d.,]/g, '');
  if (!s) return null;
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  else if (/^\d{1,3}(\.\d{3}){2,}$/.test(s)) s = s.replace(/\./g, '');
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

// La planilla carga varios monoambientes como "departamento, 1 dormitorio". Se
// corrige solo si la descripción habla de un monoambiente y de ninguna otra
// tipología (un edificio con varias unidades queda como está).
function esMonoambiente(tipo, dormitorios, descripcion) {
  if (tipo === 'monoambiente') return true;
  if (tipo !== 'departamento') return false;
  if (dormitorios === 0) return true;
  const d = plano(descripcion);
  return (dormitorios == null || dormitorios === 1) && /monoambiente/.test(d) && !/(\d|un|dos|tres)\s*(dorm|habitac)/.test(d);
}

// "Hassler c/ X c/ X c/ X" → "Hassler c/ X"
const limpiarDireccion = (d) => texto([...new Set(String(d || '').split(/\s+c\/\s*/).map((p) => p.trim()).filter(Boolean))].join(' c/ '));

// Los teléfonos de la ficha no se muestran: el contacto lo hace el asesor asignado.
const sinTelefonos = (d) => String(d || '').replace(/(\+?\s?595[\s.-]?9\d{2}|\b09\d{2})[\s.-]?\d{3}[\s.-]?\d{3}\b/g, '').trim();

// Una fila de la planilla → propiedad del catálogo, o null si no se puede usar.
function normalizar(f, avisos = []) {
  const id = String(f.id || '').trim();
  const operacion = plano(f.operacion);
  if (!/^\d{6,}$/.test(id) || !PRECIO_POSIBLE[operacion] || !texto(f.tipo) || !texto(f.link)) {
    avisos.push(`${id || 'fila sin id'}: descartada (faltan datos básicos)`);
    return null;
  }
  const moneda = { usd: 'USD', pyg: 'PYG', gs: 'PYG', 'gs.': 'PYG' }[plano(f.moneda)] || null;
  let precio = moneda ? numero(f.precio) : null;
  const [min, max] = moneda ? PRECIO_POSIBLE[operacion][moneda] : [0, 0];
  if (precio == null || precio < min || precio > max) {
    avisos.push(`${id}: precio "${f.precio} ${f.moneda}" no es posible, se carga sin precio`);
    precio = null;
  }
  const dorm = numero(f.dormitorios);
  let tipo = plano(f.tipo);
  let dormitorios = dorm == null ? null : Math.round(dorm);
  if (esMonoambiente(tipo, dormitorios, f.descripcion)) { tipo = 'monoambiente'; dormitorios = 0; }
  const cocheras = numero(f.cocheras);
  return {
    id, operacion, tipo, dormitorios, precio, moneda,
    barrio: texto(f.barrio), ciudad: texto(f.ciudad), direccion: limpiarDireccion(f.direccion),
    banos: numero(f.banos), superficie_m2: numero(f.m2), terreno_m2: numero(f.m2_terreno),
    asesor_nombre: texto(f.asesor), url: texto(f.link),
    descripcion: texto([sinTelefonos(f.descripcion), cocheras ? `Cocheras: ${cocheras}` : ''].filter(Boolean).join('\n')),
  };
}

// Fichas que un anuncio activo necesita y todavía no están en la planilla. Si la
// planilla las trae (activas o no), manda la planilla.
function fijas(enPlanilla) {
  const ids = (config.catalogo.fijas || []).filter((id) => !enPlanilla.has(id));
  if (!ids.length) return [];
  const archivo = path.join(__dirname, '..', config.catalogo.archivo);
  return JSON.parse(fs.readFileSync(archivo, 'utf8')).filter((p) => ids.includes(String(p.id)));
}

// Valida el CSV completo y lo carga. Lanza si no es confiable (no cambia nada).
function cargarCsv(csv) {
  const { claves, filas } = parseCsv(csv);
  const faltan = OBLIGATORIAS.filter((k) => !claves.includes(k));
  if (faltan.length) throw new Error(`faltan columnas: ${faltan.join(', ')}`);
  const avisos = [];
  const porId = new Map();
  for (const f of filas) {
    if (plano(f.estado) !== 'activa') continue;
    const p = normalizar(f, avisos);
    if (p) porId.set(p.id, p);
  }
  const antes = catalogo.activas();
  if (!porId.size || porId.size < antes / 2) throw new Error(`trae ${porId.size} propiedades activas y antes había ${antes}`);
  const extra = fijas(new Set(filas.map((f) => String(f.id).trim())));
  catalogo.cargar([...porId.values(), ...extra]);
  return { total: porId.size + extra.length, fijas: extra.map((p) => p.id), avisos };
}

let ultimosAvisos = '';

// Nunca lanza: si algo falla, el agente sigue con lo último que cargó bien.
async function actualizar(url = urlPlanilla()) {
  if (!url) return null;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (!/text\/csv/.test(res.headers.get('content-type') || '')) throw new Error('la planilla no se puede leer (¿dejó de ser pública?)');
    const r = cargarCsv(await res.text());
    console.log(`[inventario] ${r.total} propiedades activas desde la planilla de KW`);
    const avisos = [...r.avisos, ...r.fijas.map((id) => `${id}: no está en la planilla, se mantiene la ficha anterior`)].join('\n');
    if (avisos && avisos !== ultimosAvisos) console.warn(`[inventario] Para revisar:\n${avisos}`);
    ultimosAvisos = avisos;
    return r;
  } catch (e) {
    console.error(`[inventario] No se actualizó, siguen las ${catalogo.activas()} propiedades anteriores: ${e.message}`);
    return null;
  }
}

// INVENTARIO_URL cambia la planilla; vacía, la apaga y queda el archivo de config.
const urlPlanilla = () => process.env.INVENTARIO_URL ?? config.catalogo.planilla;

function iniciar() {
  if (!urlPlanilla()) { catalogo.sync(); return; }
  if (!catalogo.activas()) catalogo.sync();
  actualizar();
  setInterval(actualizar, config.catalogo.cadaMinutos * 60 * 1000).unref();
}

module.exports = { iniciar, actualizar, cargarCsv, parseCsv, normalizar, numero };
