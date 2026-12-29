// Core del agente: toda la lógica de un turno, sin transporte.
//
// Nunca envía nada ni llama a WhatsApp: devuelve lo que habría que enviar
// (messages) y los efectos a ejecutar (actions). El adapter de WhatsApp
// (agent.js) los ejecuta; el de test (test-adapter.js) solo los registra.
//
//   ingest(input)                     guarda el origen y el mensaje (antes de responder)
//   processPending(conversationId)    responde lo pendiente de ese número
//   handleMessage(input)              = ingest + processPending (lo que usa el QA)
//   tick(conversationId, now)         seguimientos programados (todavía no hay)
//
// AgentInput  = { conversationId, from, text, now?, messageId?, type?,
//                 attachments?: [{ type, mediaId }],
//                 metadata?: { source, adId, referral?, profileName? } }
// AgentAction = { type: 'handoff' | 'notify_advisor' | 'forward_document', payload }
// AgentOutput = { messages, actions, state, meta }
//
// conversationId es el wa_id del lead. deps = { store, llm, resolveAd, onLlmError }.
const crypto = require('crypto');
const config = require('../config/kw-py');
const repo = require('./repo');
const claude = require('./claude');
const campanas = require('./campanas');
const catalogo = require('./catalogo');
const clock = require('./clock');
const { calificacion } = require('./calificacion');
const ruteo = require('./ruteo');
const { pendiente } = require('../prompts/kw-py');

const MAX_VUELTAS_TURNO = 3;
const MSG_VACIO = 'Disculpe, no logré entender su mensaje. ¿Me lo podría escribir de otra forma?';

// ─── Tags del LLM (piden el cierre; la derivación la decide derivar()) ───────
const TAG_RE = /\[(HANDOFF_[A-Z_]+|AGENDA_ENTREVISTA|FLUJO_[A-Z_]+|CONSENT_GRANTED)\]/g;

function extractTags(texto) {
  return [...new Set([...texto.matchAll(TAG_RE)].map((m) => m[1]))];
}

function cleanTags(texto) {
  return texto.replace(TAG_RE, '').replace(/\n{3,}/g, '\n\n').trim();
}

// Tags con los que el LLM cierra un flujo y pide pasar el lead a una persona.
const esTagDeDerivacion = (tag) => tag.startsWith('HANDOFF_') || tag === 'AGENDA_ENTREVISTA';

// ─── guardar_datos ───────────────────────────────────────────────────────────

// Valida el input de la herramienta contra el esquema (tipos y enums).
function sanitizeDatos(datos) {
  const limpio = {};
  if (!datos || typeof datos !== 'object') return limpio;
  for (const [campo, def] of Object.entries(claude.CAMPOS_DATOS)) {
    const v = datos[campo];
    if (v === undefined || v === null || v === '') continue;
    if (def.type === 'number') {
      // Formato paraguayo: punto para miles y coma para decimales ("120.000", "1.500,50").
      const n = typeof v === 'number' ? v : Number(String(v).replace(/[^\d,]/g, '').replace(',', '.'));
      if (Number.isFinite(n) && n > 0) limpio[campo] = n;
    } else if (def.type === 'boolean') {
      if (typeof v === 'boolean') limpio[campo] = v;
    } else if (typeof v === 'string' || typeof v === 'number') {
      const s = String(v).trim();
      if (!s) continue;
      if (def.enum && !def.enum.includes(s)) continue;
      limpio[campo] = s;
    }
  }
  return limpio;
}

// Anuncio que corresponde a un mensaje prellenado, cuando Meta no mandó el dato.
const PRELLENADOS = Object.entries(config.campanas.textosPrellenados || {});
function referralPorTexto(texto) {
  const t = normalizarEcho(texto);
  const hallado = t && PRELLENADOS.find(([prellenado]) => t.includes(normalizarEcho(prellenado)));
  return hallado ? { source_id: hallado[1], source_type: 'ad', inferido: true } : null;
}

// El último anuncio distinto del original desde el que volvió a escribir, mientras
// no haya quedado claro por qué propiedad consulta después de eso.
function anuncioNuevo(lead, store) {
  const eventos = store.events ? store.events(lead.id) : [];
  const i = eventos.map((e) => e.type).lastIndexOf('referral_repeat');
  if (i < 0 || eventos.slice(i).some((e) => e.type === 'propiedad_consultada')) return null;
  return eventos[i].payload;
}

const fichaDeAnuncio = (adId) => catalogo.get(config.campanas.propiedadPorAnuncio?.[String(adId || '')] || '');
const precioDe = (p) => (p.precio ? `${p.moneda} ${p.precio}` : 'precio a confirmar por el asesor');

// ¿El mensaje le asegura al cliente que un asesor lo va a contactar? KW: toda
// promesa de asesor es una derivación. No cuentan las preguntas ("¿te paso con un
// asesor?"), lo condicionado a un dato ("decime tu nombre y te paso...") ni la
// frase de las fichas ("el asesor te confirma la disponibilidad").
const QUIEN = '(?:asesor(?:a|es)?|persona del equipo|responsable|equipo)';
const PROMESAS = [
  new RegExp(`${QUIEN}\\b[^.!?\\n]*\\b(?:va|van) a (?:contactar|escribir|llamar|comunicar|pasar|mandar|enviar|buscar|asesorar|ayudar|responder|explicar|contar)`, 'i'),
  new RegExp(`${QUIEN}\\b[^.!?\\n]*\\b(?:se (?:va|van) a comunicar|(?:te|le|lo|la) (?:contactar[áa]|escribir[áa]|llamar[áa]))`, 'i'),
  /\b(?:te|le|ya le|ya) (?:paso|pas[ée]) (?:(?:tu|su) (?:consulta|contacto|pregunta)|con (?:un|una|el|la) (?:asesor|persona))/i,
  new RegExp(`\\ble (?:pido|voy a pedir|ped[íi]|aviso|avis[ée])\\b[^.!?\\n]*\\ba(?:l| un| una) ${QUIEN}|\\ble (?:pido|voy a pedir|ped[íi]|aviso|avis[ée]) a(?:l| un| una) ${QUIEN}`, 'i'),
  // "El asesor te explica las formas de pago", "la visita la coordina un asesor"
  new RegExp(`${QUIEN}\\b[^.!?\\n]*\\b(?:te|le) (?:lo |la |las |los )?(?:explica|responde|coordina)\\b|\\b(?:explica|responde|coordina)\\b[^.!?\\n]*\\b(?:un|una|el|la) ${QUIEN}\\b`, 'i'),
];
const CONDICION = /\b(?:dec[ií]me|d[ií]game|pas[áa]me|contame|cu[ée]nteme|cuando|apenas|si me|si quer[ée]s|si quiere|una vez que|antes de|necesito)\b/i;
function prometeAsesor(texto) {
  return String(texto || '').split(/(?<=[.!?\n])\s*/).some((f) => !/\?\s*$/.test(f) && !CONDICION.test(f) && PROMESAS.some((re) => re.test(f)));
}

function applyGuardarDatos(waId, input, store = repo) {
  const cambios = [];

  if (input.abrir_flujo_adicional && claude.FLUJOS.includes(input.abrir_flujo_adicional)) {
    const actual = store.getCurrentLead(waId);
    if (actual.flujo && actual.flujo !== input.abrir_flujo_adicional) {
      const nuevo = store.createLead(waId, {
        nombrePerfil: actual.nombre_perfil,
        flujo: input.abrir_flujo_adicional,
        datos: actual.datos.nombre ? { nombre: actual.datos.nombre } : {},
      });
      store.addEvent(nuevo.id, 'flow_opened', { desde_lead: actual.id, desde_flujo: actual.flujo });
      cambios.push(`nuevo registro para el flujo ${input.abrir_flujo_adicional}`);
    }
  }

  const lead = store.getCurrentLead(waId);
  const campos = {};

  if (input.flujo && claude.FLUJOS.includes(input.flujo) && input.flujo !== lead.flujo) {
    if (lead.derived_at) {
      cambios.push('el flujo no se cambió porque el lead ya fue derivado (use abrir_flujo_adicional)');
    } else {
      campos.flujo = input.flujo;
      campos.lead_type = config.flujos[input.flujo].lead_type;
      if (lead.flujo) store.addEvent(lead.id, 'flow_changed', { from: lead.flujo, to: input.flujo });
      cambios.push(`flujo = ${input.flujo}`);
    }
  }

  const nuevos = sanitizeDatos(input.datos);

  // Consulta por una propiedad puntual (típico de pauta): se valida contra el
  // catálogo y se completan tipo, zona y flujo con los datos reales de la ficha.
  if (nuevos.propiedad_id && nuevos.propiedad_id !== lead.datos.propiedad_id) {
    const prop = catalogo.get(nuevos.propiedad_id);
    if (!prop) {
      delete nuevos.propiedad_id;
      cambios.push('propiedad_id ignorado: no existe en el catálogo');
    } else {
      if (!lead.datos.tipo && !nuevos.tipo) nuevos.tipo = prop.tipo;
      if (!lead.datos.zona && !nuevos.zona) nuevos.zona = [prop.barrio, prop.ciudad].filter(Boolean).join(', ');
      const flujoProp = prop.operacion === 'alquiler' ? 'alquiler' : 'compra';
      if (!lead.flujo && !campos.flujo) {
        campos.flujo = flujoProp;
        campos.lead_type = config.flujos[flujoProp].lead_type;
      }
      store.addEvent(lead.id, 'propiedad_consultada', { propiedad_id: prop.id, url: prop.url, asesor_nombre: prop.asesor_nombre });
    }
  }

  if (Object.keys(nuevos).length) {
    campos.datos = { ...lead.datos, ...nuevos };
    cambios.push(`datos: ${Object.keys(nuevos).join(', ')}`);
  }

  // Captación es solo venta: la operación queda fija sin depender del LLM.
  const flujoFinal = campos.flujo || lead.flujo;
  const datosFinal = campos.datos || lead.datos;
  if (flujoFinal === 'captacion' && datosFinal.operacion !== 'venta') {
    campos.datos = { ...datosFinal, operacion: 'venta' };
  }

  store.updateLead(lead.id, campos);
  const final = store.getLead(lead.id);
  return `Guardado (${cambios.join('; ') || 'sin cambios'}). Ficha actual: flujo=${final.flujo || 'sin definir'}, datos=${JSON.stringify(final.datos)}`;
}

// ─── buscar_propiedades ──────────────────────────────────────────────────────

function applyBuscarPropiedades(waId, input, store = repo) {
  const filtros = {
    operacion: ['venta', 'alquiler'].includes(input.operacion) ? input.operacion : undefined,
    tipo: typeof input.tipo === 'string' ? input.tipo : undefined,
    zona: typeof input.zona === 'string' ? input.zona : undefined,
    dormitorios_min: Number.isInteger(input.dormitorios_min) ? input.dormitorios_min : undefined,
    presupuesto_max: typeof input.presupuesto_max === 'number' && input.presupuesto_max > 0 ? input.presupuesto_max : undefined,
    moneda: ['USD', 'PYG'].includes(input.moneda) ? input.moneda : undefined,
  };
  const res = catalogo.buscar(filtros);
  const lead = store.getCurrentLead(waId);
  store.addEvent(lead.id, 'propiedades_buscadas', { filtros, total: res.total, ids: res.propiedades.map((p) => p.id) });
  if (res.total === 0) {
    return `Sin resultados en el catálogo para ${JSON.stringify(filtros)}. No invente opciones: diga que ahora no tiene una publicada así y siga con el flujo (si ya tiene todos los datos, cierre y cuéntele que un asesor le va a buscar opciones).${res.nota ? ` Nota: ${res.nota}` : ''}`;
  }
  return JSON.stringify(res);
}

// ─── Contexto del turno ──────────────────────────────────────────────────────

function fechaParaguay() {
  return clock.date().toLocaleString('es-PY', {
    timeZone: config.zonaHoraria, weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit',
  });
}

function buildContext(lead, store = repo) {
  const lineas = [
    'CONTEXTO DE ESTA CONVERSACIÓN (información del sistema; no la cite textual):',
    `- Fecha y hora en Paraguay: ${fechaParaguay()}`,
  ];
  if (lead.nombre_perfil) lineas.push(`- Nombre del perfil de WhatsApp: ${lead.nombre_perfil} (puede no ser el nombre real; pida el nombre igual)`);
  lineas.push(`- Flujo actual: ${lead.flujo || 'sin definir'}`);

  if (lead.source === 'ctwa') {
    const otro = anuncioNuevo(lead, store);
    const r = otro || lead.referral || {};
    if (otro) lineas.push('- El cliente volvió a escribir desde OTRO anuncio, distinto del primero: atienda la consulta por este último.');
    const textoAnuncio = [r.headline, r.body].filter(Boolean).join(' — ');
    if (lead.campaign_status === 'ok' && lead.campaign_flujo) {
      const zona = lead.campaign_zona ? `, zona/proyecto: ${lead.campaign_zona}` : '';
      lineas.push(`- Llegó desde un anuncio de Meta. La pauta define flujo: ${lead.campaign_flujo}${zona}. No pregunte qué necesita: confirme y arranque ese flujo.`);
    } else {
      lineas.push('- Llegó desde un anuncio de Meta. Detecte el flujo conversando.');
    }
    const propiaDelAnuncio = fichaDeAnuncio(otro ? otro.source_id : lead.ad_id);
    const ficha = lead.datos.propiedad_id && (!otro || propiaDelAnuncio?.id === lead.datos.propiedad_id) ? null : propiaDelAnuncio;
    if (ficha) {
      lineas.push(`- El anuncio promociona esta propiedad del catálogo (trátelo como CONSULTA POR UNA PROPIEDAD PUNTUAL, salvo que el cliente pregunte por otra cosa; si es esta, guarde propiedad_id = ${ficha.id}). Ficha oficial:`);
      lineas.push(`  ${JSON.stringify({ operacion: ficha.operacion, tipo: ficha.tipo, barrio: ficha.barrio, ciudad: ficha.ciudad, direccion: ficha.direccion, dormitorios: ficha.dormitorios || undefined, banos: ficha.banos, superficie_m2: ficha.superficie_m2, precio: ficha.precio || 'a confirmar por el asesor', moneda: ficha.moneda, url: ficha.url, resumen: ficha.resumen, descripcion: ficha.descripcion })}`);
    } else if (textoAnuncio && (otro || !lead.datos.propiedad_id)) {
      lineas.push(`- Texto del anuncio: "${textoAnuncio.slice(0, 300)}" (si habla de una propiedad puntual, trátelo como CONSULTA POR UNA PROPIEDAD PUNTUAL; sirve solo para saber de qué propiedad habla el cliente, no como fuente de datos)`);
    }
  } else {
    lineas.push('- Llegó de forma orgánica (no desde un anuncio).');
  }

  if (lead.datos.propiedad_id) {
    const prop = catalogo.get(lead.datos.propiedad_id);
    if (prop) {
      lineas.push(`- Consulta por esta propiedad: ${prop.tipo} en ${[prop.barrio, prop.ciudad].filter(Boolean).join(', ')}, ${precioDe(prop)} (${prop.url}).`);
      if (prop.descripcion) lineas.push(`  Descripción completa de la ficha (use esto para responder dudas):\n  ${prop.descripcion.replace(/\n/g, '\n  ')}`);
    }
  }
  lineas.push(`- Datos ya capturados (no los vuelva a preguntar): ${JSON.stringify(lead.datos)}`);
  const regreso = store.events ? store.events(lead.id).filter((e) => e.type === 'regreso').pop() : null;
  const tieneConsulta = lead.flujo || Object.keys(lead.datos || {}).some((k) => k !== 'nombre');
  if (regreso && tieneConsulta && (!lead.last_outbound_at || lead.last_outbound_at < regreso.created_at)) {
    lineas.push(`- El cliente vuelve a escribir después de ${regreso.payload.dias} días. En este mensaje, antes de seguir, salúdelo de nuevo ("¡Hola de nuevo!") y pregúntele en una frase si sigue con esa consulta (resúmala en pocas palabras, ej. "¿Seguís buscando depto de 1 dormitorio en Recoleta?") o si es por otra cosa. Si sigue, continúe con los datos que ya tiene. Si es otra cosa, arranque la consulta nueva (si ya había un flujo, use abrir_flujo_adicional). No repita la ficha ni el resumen de lo anterior.`);
  }
  if (lead.derived_at) {
    lineas.push('- Este lead YA fue derivado a un asesor.');
  } else if (lead.flujo && !lead.datos.colega) {
    const { faltantes } = calificacion(lead.flujo, lead.datos);
    if (faltantes.length) lineas.push(`- Datos que faltan para pasar la consulta a un asesor: ${faltantes.join(', ')}. No cierre ni diga que le pasa la consulta hasta tenerlos (salvo que pida hablar con una persona).`);
  }
  return lineas.join('\n');
}

// Convierte el historial de la base al formato de la API: alterna roles,
// une mensajes seguidos del mismo rol y arranca siempre con el usuario.
function toApiMessages(rows) {
  const out = [];
  for (const r of rows) {
    const role = r.direction === 'in' ? 'user' : 'assistant';
    const last = out[out.length - 1];
    const body = r.type === 'echo' ? `[Mensaje escrito por una persona del equipo de KW, no por usted] ${r.body}`
      : r.type === 'auto' ? `[Respuesta automática de la app de WhatsApp, no la escribió nadie] ${r.body}` : r.body;
    if (last && last.role === role) last.content += `\n${body}`;
    else out.push({ role, content: body });
  }
  while (out.length && out[0].role !== 'user') out.shift();
  return out;
}

// ─── Estado y acciones ───────────────────────────────────────────────────────

// Foto del lead para quien llama.
function buildState(lead, tags = []) {
  if (!lead) return { leadId: null, flujo: null, datos: {}, nombre: null, qualified: false, faltantes: [], derived: false, tags };
  const { qualified, faltantes } = calificacion(lead.flujo, lead.datos);
  return {
    leadId: lead.id,
    flujo: lead.flujo,
    datos: lead.datos,
    // Si el lead no dio su nombre, queda el del perfil de WhatsApp como respaldo.
    nombre: lead.datos.nombre || lead.nombre_perfil || null,
    qualified,
    faltantes,
    derived: Boolean(lead.derived_at),
    status: lead.status,
    source: lead.source,
    tags,
  };
}

// CV del postulante → responsable de reclutamiento. Devuelve las acciones de
// reenvío; si no hay número configurado deja el evento y no reenvía nada.
function documentActions(lead, pendientes, store) {
  if (lead.flujo !== 'reclutamiento') return [];
  const docs = pendientes.filter((m) => (m.type === 'document' || m.type === 'image') && m.media_id);
  const destino = config.reclutamiento.whatsapp;
  const acciones = [];
  for (const doc of docs) {
    if (pendiente(destino)) {
      store.addEvent(lead.id, 'document_not_forwarded', { motivo: 'reclutamiento sin número configurado', media_id: doc.media_id });
      continue;
    }
    const nombre = lead.datos.nombre ? ` — ${lead.datos.nombre}` : '';
    acciones.push({
      type: 'forward_document',
      payload: { leadId: lead.id, waId: lead.wa_id, to: destino, mediaType: doc.type, mediaId: doc.media_id, caption: `📎 Documentación de postulante${nombre} (${lead.wa_id})` },
    });
  }
  return acciones;
}

function handoffActions(lead, tags) {
  const state = buildState(lead);
  return tags.filter(esTagDeDerivacion).map((tag) => ({
    type: 'handoff',
    payload: { leadId: lead.id, waId: lead.wa_id, tag, flujo: state.flujo, nombre: state.nombre, qualified: state.qualified, faltantes: state.faltantes, datos: state.datos },
  }));
}

// ─── Derivación ──────────────────────────────────────────────────────────────

const NOMBRE_DATO = { propiedad_id: 'propiedad', operacion: 'operación', entrevistaConfirmada: 'confirmar entrevista' };

// Decide si el lead se deriva en este turno y a quién. Se deriva una sola vez:
//   - el agente cerró el flujo (tag) o le prometió un asesor en el mensaje: aunque
//     falten datos (KW, A03). Un postulante descalificado no se deriva nunca.
//   - es un colega que consulta por un cliente: en el momento (KW, A06)
//   - pidió hablar con una persona: se deriva en el momento, aunque falten datos
//   - consulta sin flujo marcada para la oficina (derivar_oficina)
// Devuelve la acción notify_advisor, o nada. Enviar el aviso es del adapter.
function derivar(lead, tags, store, texto = '') {
  if (lead.derived_at) return [];
  const eventos = store.events(lead.id);
  const { qualified, faltantes } = calificacion(lead.flujo, lead.datos);
  const pideHumano = lead.datos.pide_humano === true;
  const paraOficina = lead.datos.derivar_oficina === true && !lead.flujo;
  const colega = lead.datos.colega === true && lead.flujo !== 'reclutamiento';
  const descalificado = lead.flujo === 'reclutamiento' && lead.datos.descalificado === true;
  const cerro = prometeAsesor(texto) || eventos.some((e) => e.type === 'llm_tag' && esTagDeDerivacion(e.payload.tag));

  if (!pideHumano && !paraOficina && !colega && !(cerro && !descalificado)) {
    if (tags.some(esTagDeDerivacion)) store.addEvent(lead.id, 'handoff_blocked', { faltantes });
    return [];
  }

  const destino = ruteo.elegirDestino(lead, store);
  if (!destino) {
    if (!eventos.some((e) => e.type === 'derivation_failed')) store.addEvent(lead.id, 'derivation_failed', { motivo: 'sin_destino' });
    return [];
  }

  let motivo = 'Lead calificado';
  if (!qualified) motivo = faltantes.length ? `Lead sin calificar (falta: ${faltantes.map((f) => NOMBRE_DATO[f] || f).join(', ')})` : 'Lead sin calificar';
  if (colega) motivo = 'Colega: consulta por un cliente suyo';
  else if (pideHumano) motivo = qualified ? 'Pidió hablar con una persona' : 'Pidió hablar con una persona (sin calificar)';
  else if (paraOficina) motivo = 'Consulta para la oficina';

  const { persona, regla } = destino;
  store.markDerived(lead.id, persona.id);
  store.addEvent(lead.id, 'derived', { asesor_id: persona.id, to: persona.whatsapp, regla, motivo, qualified });
  return [{ type: 'notify_advisor', payload: avisoPayload(lead, { to: persona.whatsapp, asesorId: persona.id, regla, motivo, qualified }) }];
}

// Payload del aviso al asesor. También lo usa el adapter para reintentar un aviso que no salió.
function avisoPayload(lead, destino) {
  const { params, texto } = ruteo.buildAviso(lead, destino.motivo);
  return { leadId: lead.id, waId: lead.wa_id, ...destino, template: config.templates.avisoAsesor, idioma: config.templates.idioma, params, texto };
}

// ─── Entrada ─────────────────────────────────────────────────────────────────

function referralOf(metadata = {}) {
  if (metadata.referral) return metadata.referral;
  if (metadata.adId) return { source_id: metadata.adId, source_type: 'ad' };
  return null;
}

// Guarda el origen del lead y el mensaje como pendiente. Es sincrónico: el
// webhook lo llama ANTES de responder 200 y antes de cualquier llamada al LLM.
// Un input sin texto ni adjuntos solo registra el origen (reacciones, etc.).
// Devuelve { lead, nuevo }; nuevo = false si el mensaje ya estaba (duplicado).
function ingest(input, { store = repo } = {}) {
  return clock.run(input.now, () => {
    const waId = input.conversationId;
    const metadata = input.metadata || {};
    const lead = store.captureInbound(waId, metadata.profileName || null, referralOf(metadata) || referralPorTexto(input.text));

    const adjunto = (input.attachments || [])[0] || null;
    if (input.text == null && !adjunto) return { lead, nuevo: false };

    const nuevo = store.insertInbound({
      waId,
      leadId: lead.id,
      waMessageId: input.messageId || `core.${crypto.randomUUID()}`,
      type: input.type || adjunto?.type || 'text',
      body: input.text,
      mediaId: adjunto?.mediaId || null,
    });
    return { lead, nuevo };
  });
}

// ─── Intervención humana ─────────────────────────────────────────────────────

// Lo que sale así de rápido después del mensaje del cliente lo mandó la app sola
// (bienvenida o ausencia de WhatsApp Business), no una persona.
const ECHO_AUTOMATICO_MS = 10 * 1000;

// La app también puede mandarlo tarde (p. ej. cuando el cliente vuelve a abrir el
// chat): los textos cargados en config se reconocen siempre, sin mirar mayúsculas,
// tildes, emojis ni puntuación.
const normalizarEcho = (t) => String(t || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const TEXTOS_AUTOMATICOS = new Set((config.pausaHumana?.textosAutomaticos || []).map(normalizarEcho));

// Alguien escribió desde la app de WhatsApp Business con el número de KW: el
// agente se calla en esa conversación (config.pausaHumana.horas).
function registerEcho(input, { store = repo } = {}) {
  return clock.run(input.now, () => {
    const waId = store.waIdConocido(input.conversationId);
    const lead = store.getCurrentLead(waId) || store.createLead(waId);
    const ts = clock.nowISO();
    const enPausa = store.isPaused(lead);
    const texto = String(input.text || '').trim();
    const alInstante = lead.last_inbound_at && Date.parse(ts) - Date.parse(lead.last_inbound_at) < ECHO_AUTOMATICO_MS;
    // En una charla que ya lleva una persona, contestar rápido es normal.
    const automatico = Boolean(input.esTexto && texto) && ((!enPausa && alInstante) || TEXTOS_AUTOMATICOS.has(normalizarEcho(texto)) || store.esTextoAutomatico(texto));
    const nuevo = store.insertEcho({
      waId, leadId: lead.id, waMessageId: input.messageId || `echo.${crypto.randomUUID()}`,
      body: texto || '[mensaje sin texto]', type: automatico ? 'auto' : 'echo',
    });
    if (!nuevo || automatico) return { waId, pausado: false, automatico: nuevo && automatico };
    const horas = config.pausaHumana?.horas;
    if (!horas) return { waId, pausado: false, automatico: false };
    store.updateLead(lead.id, { paused_until: new Date(Date.parse(ts) + horas * 3600000).toISOString(), last_outbound_at: ts });
    if (!enPausa) store.addEvent(lead.id, 'human_takeover', { horas });
    return { waId, pausado: true, automatico: false };
  });
}

function cerrarEnSilencio(waId, lead, pendientes, store) {
  store.commitTurn({ waId, leadId: lead.id, inboundIds: pendientes.map((m) => m.id), replyText: null });
  return { messages: [], actions: [], state: buildState(lead), meta: { leadId: lead.id, outboundId: null } };
}

// ─── Turno ───────────────────────────────────────────────────────────────────

// Responde los mensajes pendientes de un número en un solo turno. Deja la
// respuesta guardada en estado 'enviando' y la devuelve en messages: enviarla
// (y marcarla como enviada) es trabajo del adapter.
//
// Si Claude falla: sin onLlmError, lanza. Con onLlmError(error, { lead,
// pendientes }), el adapter decide: devuelve un texto para cerrar el turno
// con ese mensaje, o null para dejarlo pendiente (processPending devuelve null).
async function turno(waId, deps = {}, vuelta = 1) {
  const { store = repo, llm = claude, resolveAd, onLlmError } = deps;
  const pendientes = store.pendingInbound(waId);
  let lead = store.getCurrentLead(waId);
  if (!pendientes.length) return { messages: [], actions: [], state: buildState(lead), meta: { leadId: lead?.id || null, outboundId: null } };

  // Una persona del equipo está atendiendo: los mensajes quedan en el historial
  // pero el agente no contesta ni deriva.
  if (store.isPaused(lead)) return cerrarEnSilencio(waId, lead, pendientes, store);

  lead = await campanas.resolveLeadCampaign(lead, { store, resolveAd });

  const historial = toApiMessages([...store.history(waId), ...pendientes.filter((m) => m.body)]);
  let texto;
  let tags = [];
  try {
    const res = await llm.chat(historial, buildContext(lead, store), {
      guardar_datos: (input) => applyGuardarDatos(waId, input, store),
      buscar_propiedades: (input) => applyBuscarPropiedades(waId, input, store),
    });
    tags = extractTags(res.texto);
    texto = cleanTags(res.texto);
    if (res.stopReason === 'refusal') store.addEvent(lead.id, 'llm_refusal');
    if (!texto) texto = MSG_VACIO;
  } catch (e) {
    if (!onLlmError) throw e;
    texto = await onLlmError(e, { lead, pendientes });
    if (texto == null) return null;
  }

  // Una persona contestó mientras Claude pensaba: la respuesta no sale.
  const actual = store.getCurrentLead(waId);
  if (store.isPaused(actual)) return cerrarEnSilencio(waId, actual, pendientes, store);

  // Entraron mensajes mientras Claude respondía: esa respuesta ya quedó vieja
  // (repetiría la pregunta). Se descarta y se responde todo junto.
  if (vuelta < MAX_VUELTAS_TURNO && store.pendingInbound(waId).length > pendientes.length) return turno(waId, deps, vuelta + 1);

  // El lead puede haber cambiado en el turno (abrir_flujo_adicional).
  lead = store.getCurrentLead(waId);
  const actions = documentActions(lead, pendientes, store);

  for (const tag of tags) store.addEvent(lead.id, 'llm_tag', { tag });
  actions.push(...handoffActions(lead, tags));
  actions.push(...derivar(lead, tags, store, texto));
  lead = store.getCurrentLead(waId);

  const outboundId = store.commitTurn({ waId, leadId: lead.id, inboundIds: pendientes.map((m) => m.id), replyText: texto, tags });
  return { messages: [texto], actions, state: buildState(lead, tags), meta: { leadId: lead.id, outboundId } };
}

function processPending(conversationId, now, deps = {}) {
  return clock.run(now, () => turno(conversationId, deps));
}

function handleMessage(input, deps = {}) {
  return clock.run(input.now, () => {
    ingest(input, deps);
    return turno(input.conversationId, deps);
  });
}

// Seguimientos programados (2 h / 48 h). Todavía no están construidos: no
// devuelve mensajes ni acciones, solo el estado del lead a esa hora.
async function tick(conversationId, now, { store = repo } = {}) {
  return clock.run(now, () => {
    const lead = store.getCurrentLead(conversationId);
    return { messages: [], actions: [], state: buildState(lead), meta: { leadId: lead?.id || null, outboundId: null } };
  });
}

module.exports = {
  ingest, registerEcho, processPending, handleMessage, tick, buildState, avisoPayload,
  prometeAsesor, extractTags, cleanTags, applyGuardarDatos, applyBuscarPropiedades, buildContext, toApiMessages,
};
