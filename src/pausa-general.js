// Pausa general: apaga o prende al agente ENTERO desde la página de pausa
// (proyecto pausa-agentes). En pausa los mensajes se guardan, pero no se le
// contesta a ningún cliente ni salen seguimientos. Los avisos al equipo siguen.
// Es distinta de la pausa de un solo chat, que se activa cuando escribe una persona.
//
// Este archivo es igual en todos los agentes. El estado vive en pausa.json, al
// lado de la base (en el volumen), así sobrevive a los reinicios.
//   GET  /pausa                          → { pausado, desde, por, historial }
//   POST /pausa { "pausado": true, "por": "Ana" }
// Las dos piden "Authorization: Bearer <PAUSA_TOKEN>". Sin PAUSA_TOKEN no existen.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ARCHIVO = 'pausa.json';
const MAX_HISTORIAL = 20;
const MAX_CUERPO = 2000;
const inicial = () => ({ pausado: false, desde: null, por: null, historial: [] });

let ruta = null; // null = solo en memoria (tests)
let estado = inicial();
let alReanudar = () => {};

// carpeta: donde vive la base. reanudar: qué limpiar al volver a prenderlo.
function iniciar({ carpeta = null, reanudar = () => {} } = {}) {
  ruta = carpeta ? path.join(carpeta, ARCHIVO) : null;
  alReanudar = reanudar;
  estado = inicial();
  if (!ruta || !fs.existsSync(ruta)) return estado;
  try {
    const leido = JSON.parse(fs.readFileSync(ruta, 'utf8'));
    if (typeof leido.pausado !== 'boolean') throw new Error('sin estado');
    estado = { ...inicial(), ...leido };
  } catch (e) {
    // Ante la duda, callado: se reactiva desde la página.
    console.error(`[pausa-general] ${ARCHIVO} ilegible (${e.message}): el agente arranca EN PAUSA`);
    estado = { ...inicial(), pausado: true, desde: new Date().toISOString(), por: 'sistema' };
  }
  if (estado.pausado) console.warn(`[pausa-general] El agente está EN PAUSA desde ${estado.desde} (${estado.por})`);
  return estado;
}

const pausado = () => estado.pausado;

function cambiar({ pausado: nuevo, por }) {
  if (nuevo === estado.pausado) return estado;
  const desde = new Date().toISOString();
  const siguiente = { pausado: nuevo, desde, por, historial: [{ pausado: nuevo, desde, por }, ...estado.historial].slice(0, MAX_HISTORIAL) };
  if (!nuevo) alReanudar(); // mientras todavía está en pausa: nada vencido llega a salir
  if (ruta) {
    fs.writeFileSync(`${ruta}.tmp`, JSON.stringify(siguiente, null, 2));
    fs.renameSync(`${ruta}.tmp`, ruta);
  }
  estado = siguiente;
  console.warn(`[pausa-general] ${por} ${nuevo ? 'PAUSÓ' : 'REACTIVÓ'} al agente`);
  return estado;
}

function autorizado(req) {
  const hash = (s) => crypto.createHash('sha256').update(s).digest();
  return crypto.timingSafeEqual(hash(String(req.headers.authorization || '')), hash(`Bearer ${process.env.PAUSA_TOKEN}`));
}

async function leerCuerpo(req) {
  let texto = '';
  for await (const parte of req) {
    texto += parte;
    if (texto.length > MAX_CUERPO) throw new Error('cuerpo demasiado largo');
  }
  return JSON.parse(texto);
}

// Devuelve true si atendió el pedido.
async function manejar(req, res, url) {
  if (url.pathname !== '/pausa' || !process.env.PAUSA_TOKEN) return false;
  const responder = (codigo, datos) => {
    res.writeHead(codigo, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(datos));
    return true;
  };
  if (!autorizado(req)) return responder(401, { error: 'no autorizado' });
  if (req.method === 'GET') return responder(200, estado);
  if (req.method !== 'POST') return responder(405, { error: 'método no permitido' });
  let cuerpo;
  try {
    cuerpo = await leerCuerpo(req);
  } catch (e) {
    return responder(400, { error: 'pedido inválido' });
  }
  if (typeof cuerpo?.pausado !== 'boolean') return responder(400, { error: 'falta pausado (true o false)' });
  try {
    return responder(200, cambiar({ pausado: cuerpo.pausado, por: String(cuerpo.por || 'sin nombre').slice(0, 60) }));
  } catch (e) {
    console.error('[pausa-general] No se pudo guardar:', e.message);
    return responder(500, { error: 'no se pudo guardar' });
  }
}

module.exports = { iniciar, pausado, cambiar, manejar, estado: () => estado };
