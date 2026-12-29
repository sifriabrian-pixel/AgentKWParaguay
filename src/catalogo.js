// Catálogo de propiedades: lo carga src/inventario.js desde la planilla de KW (o,
// si no hay planilla, sync() desde config.catalogo.archivo), y el agente lo
// consulta con la herramienta buscar_propiedades.
const fs = require('fs');
const path = require('path');
const db = require('./db');
const config = require('../config/kw-py');

const T = config.tenant_id;
const MAX_RESULTADOS = 3;
const MAX_DESCRIPCION = 2500; // en los resultados; con propiedad_id el contexto trae la completa
const TOLERANCIA_PRECIO = 1.1; // se muestran opciones hasta 10% arriba del presupuesto

const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();

// Tipos equivalentes al buscar ("departamento" incluye monoambientes, etc.).
const TIPOS = {
  depto: ['departamento', 'monoambiente', 'duplex', 'penthouse'],
  departamento: ['departamento', 'monoambiente', 'duplex', 'penthouse'],
  monoambiente: ['monoambiente'],
  casa: ['casa', 'duplex'],
  terreno: ['terreno', 'lote'],
  oficina: ['oficina'],
  local: ['local comercial'],
  'local comercial': ['local comercial'],
};

// Carga el archivo JSON. Idempotente: se puede correr en cada arranque.
function sync(archivo = config.catalogo?.archivo) {
  if (!archivo) return 0;
  const ruta = path.isAbsolute(archivo) ? archivo : path.join(__dirname, '..', archivo);
  if (!fs.existsSync(ruta)) {
    console.warn(`[catalogo] No existe ${archivo}`);
    return 0;
  }
  const total = cargar(JSON.parse(fs.readFileSync(ruta, 'utf8')));
  console.log(`[catalogo] ${total} propiedad(es) activas desde ${archivo}`);
  return total;
}

// Inserta/actualiza las propiedades recibidas y desactiva las que ya no figuran.
function cargar(items) {
  const conn = db.get();
  const ts = new Date().toISOString();
  const upsert = conn.prepare(`
    INSERT INTO propiedades (id, tenant_id, operacion, tipo, barrio, ciudad, direccion, dormitorios, banos,
      superficie_m2, terreno_m2, precio, moneda, asesor_nombre, url, resumen, descripcion, activo, updated_at)
    VALUES (@id, @tenant_id, @operacion, @tipo, @barrio, @ciudad, @direccion, @dormitorios, @banos,
      @superficie_m2, @terreno_m2, @precio, @moneda, @asesor_nombre, @url, @resumen, @descripcion, 1, @updated_at)
    ON CONFLICT (tenant_id, id) DO UPDATE SET
      operacion = excluded.operacion, tipo = excluded.tipo, barrio = excluded.barrio, ciudad = excluded.ciudad,
      direccion = excluded.direccion, dormitorios = excluded.dormitorios, banos = excluded.banos,
      superficie_m2 = excluded.superficie_m2, terreno_m2 = excluded.terreno_m2, precio = excluded.precio,
      moneda = excluded.moneda, asesor_nombre = excluded.asesor_nombre, url = excluded.url,
      resumen = excluded.resumen, descripcion = excluded.descripcion, activo = 1, updated_at = excluded.updated_at
  `);
  conn.transaction(() => {
    conn.prepare('UPDATE propiedades SET activo = 0 WHERE tenant_id = ?').run(T);
    for (const p of items) {
      upsert.run({
        barrio: null, ciudad: null, direccion: null, dormitorios: null, banos: null, superficie_m2: null,
        terreno_m2: null, precio: null, moneda: null, asesor_nombre: null, url: null, resumen: null, descripcion: null,
        ...p, id: String(p.id), tenant_id: T, updated_at: ts,
      });
    }
  })();
  return items.length;
}

function activas() {
  return db.get().prepare('SELECT COUNT(*) n FROM propiedades WHERE tenant_id = ? AND activo = 1').get(T).n;
}

// ─── Búsqueda por zona ───────────────────────────────────────────────────────

// Texto comparable: sin tildes, puntuación ni letras repetidas ("Charles the
// Gaulle", "Charlles de Gaulle" y "Charles de Gaule" quedan iguales).
const comparable = (s) => norm(s).replace(/([a-z])\1+/g, '$1').replace(/[^a-z0-9]+/g, ' ').replace(/\bthe\b/g, 'de').trim();
const VACIAS = new Set(['de', 'del', 'la', 'el', 'los', 'las', 'y', 'e', 'c', 'casi', 'cerca', 'esq', 'esquina', 'entre', 'en', 'con', 'por',
  'cale', 'av', 'avda', 'avenida', 'dr', 'doctor', 'edificio', 'barrio', 'zona', 'ciudad']); // "cale" = "calle" ya comparable
const empieza = (texto, frase) => ` ${texto}`.includes(` ${frase}`);

// Cuánto coincide una zona pedida con un texto: 1 si está tal cual; si no, según
// cuántas palabras aparecen ("Charles de Gaulle Eulogio Estigarribia", dos calles
// escritas juntas), con un mínimo del 60%.
function coincide(texto, parte) {
  if (empieza(texto, parte)) return 1;
  const palabras = [...new Set(parte.split(' '))].filter((w) => w.length >= 3 && !VACIAS.has(w));
  if (palabras.length < 2) return palabras.length && empieza(texto, palabras[0]) ? 0.9 : 0;
  const halladas = palabras.filter((w) => empieza(texto, w)).length;
  return halladas >= 2 && halladas / palabras.length >= 0.6 ? 0.9 * (halladas / palabras.length) : 0;
}

// Se queda con las propiedades que mejor coinciden. Un barrio o ciudad que existe
// en el catálogo se busca solo en la ubicación: "cerca de Recoleta" en una
// descripción no cuenta.
function filtrarZona(props, zona) {
  const partes = norm(zona).split(/[,/]| - /).map(comparable).filter((z) => z.length >= 3);
  const lugares = new Set(props.flatMap((p) => [comparable(p.barrio), comparable(p.ciudad)]).filter(Boolean));
  const puntuadas = props.map((p) => {
    const ubicacion = comparable([p.barrio, p.ciudad, p.direccion].join(' '));
    const todo = `${ubicacion} ${comparable([p.resumen, p.descripcion].join(' '))}`;
    return { p, puntos: partes.reduce((n, z) => n + coincide(lugares.has(z) ? ubicacion : todo, z), 0) };
  });
  const max = Math.max(0, ...puntuadas.map((x) => x.puntos));
  return max > 0 ? puntuadas.filter((x) => x.puntos === max).map((x) => x.p) : [];
}

function get(id) {
  return db.get().prepare('SELECT * FROM propiedades WHERE tenant_id = ? AND id = ? AND activo = 1').get(T, String(id)) || null;
}

// Filtros: { operacion, tipo, zona, dormitorios_min, presupuesto_max, moneda }
// Devuelve { total, propiedades: [...hasta 3], nota }
function buscar(filtros = {}) {
  let props = db.get().prepare('SELECT * FROM propiedades WHERE tenant_id = ? AND activo = 1').all(T);
  const notas = [];

  if (filtros.operacion) props = props.filter((p) => p.operacion === filtros.operacion);

  if (filtros.tipo) {
    const buscados = TIPOS[norm(filtros.tipo)] || [norm(filtros.tipo)];
    props = props.filter((p) => buscados.includes(norm(p.tipo)));
  }

  // "Cruz del Chaco, Asunción": gana lo que coincide con más partes, así la
  // calle o el edificio pesan más que la ciudad.
  if (filtros.zona) props = filtrarZona(props, filtros.zona);

  if (filtros.dormitorios_min) {
    props = props.filter((p) => p.dormitorios == null || p.dormitorios >= filtros.dormitorios_min);
  }

  if (filtros.presupuesto_max) {
    if (filtros.moneda) {
      const otraMoneda = props.filter((p) => p.moneda && p.moneda !== filtros.moneda).length;
      props = props.filter((p) => p.moneda !== filtros.moneda || p.precio == null || p.precio <= filtros.presupuesto_max * TOLERANCIA_PRECIO);
      if (otraMoneda) notas.push(`Hay ${otraMoneda} opción(es) con precio en otra moneda: no se convierte, se muestran sin filtrar por precio.`);
    } else {
      notas.push('No se indicó la moneda del presupuesto: no se filtró por precio.');
    }
  }

  props.sort((a, b) => (a.precio ?? Infinity) - (b.precio ?? Infinity) || 0);
  return {
    total: props.length,
    propiedades: props.slice(0, MAX_RESULTADOS).map((p) => ({
      id: p.id,
      operacion: p.operacion,
      tipo: p.tipo,
      ubicacion: [p.barrio, p.ciudad].filter(Boolean).join(', '),
      direccion: p.direccion,
      dormitorios: p.dormitorios,
      banos: p.banos,
      superficie_m2: p.superficie_m2,
      terreno_m2: p.terreno_m2,
      precio: p.precio,
      moneda: p.moneda,
      resumen: p.resumen,
      descripcion: p.descripcion && p.descripcion.slice(0, MAX_DESCRIPCION),
      url: p.url,
    })),
    nota: notas.join(' ') || undefined,
  };
}

module.exports = { sync, cargar, activas, buscar, get };
