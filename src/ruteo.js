// Ruteo de leads: a quién se deriva cada lead y qué dice el aviso.
//
// Reglas (planilla de derivación de KW; gana la primera que encuentre a alguien):
//   1. reclutamiento → responsable de reclutamiento
//   2. cliente que escribió directo (no vino de un anuncio) → responsable de orgánicos
//   3. lead de pauta de un equipo (Living, Innovarte) → asesores de ese equipo,
//      por turnos (rotativo simple)
//   4. lead de pauta cuyo equipo no se identifica → responsable de orgánicos
//   5. nadie disponible → oficina
// El equipo sale, en este orden: de la cuenta publicitaria del anuncio
// (config.equipos.*.cuentas), del nombre de la campaña, del conjunto o del
// anuncio (config.equipos.*.palabras) o de config.campanas.equipoPorAnuncio.
const config = require('../config/kw-py');
const catalogo = require('./catalogo');
const { pendiente } = require('../prompts/kw-py');

const digitos = (s) => String(s || '').replace(/\D/g, '');

function fijo(rol) {
  const p = config[rol];
  if (!p || pendiente(p.whatsapp)) return null;
  return { id: rol, nombre: pendiente(p.nombre) ? rol : p.nombre, whatsapp: digitos(p.whatsapp), rol };
}

function asesoresDe(flujo, equipo) {
  return (config.asesores || []).filter((a) => a.activa !== false && !pendiente(a.whatsapp)
    && (a.flujos || []).includes(flujo) && (!equipo || a.equipo === equipo));
}

const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

// Equipo de un lead de pauta, o null si no se puede saber.
function equipoDe(anuncio) {
  if (!anuncio) return null;
  const cuenta = String(anuncio.ad_account_id || '').replace(/^act_/, '');
  if (cuenta) {
    for (const [id, eq] of Object.entries(config.equipos || {})) {
      if ((eq.cuentas || []).some((c) => String(c).replace(/^act_/, '') === cuenta)) return id;
    }
  }
  const nombres = norm([anuncio.campaign_name, anuncio.adset_name, anuncio.ad_name].filter(Boolean).join(' '));
  for (const [id, eq] of Object.entries(config.equipos || {})) {
    if ((eq.palabras || []).some((p) => nombres.includes(norm(p)))) return id;
  }
  const manual = (config.campanas?.equipoPorAnuncio || {})[String(anuncio.ad_id || '')];
  return manual && (config.equipos || {})[manual] ? manual : null;
}

// Devuelve { persona, regla } o null si no hay nadie configurado.
// store.nextTurn(poolKey) lleva el turno de cada grupo (tabla asesor_rr).
function elegirDestino(lead, store) {
  if (lead.flujo === 'reclutamiento') {
    const responsable = fijo('reclutamiento');
    if (responsable) return { persona: responsable, regla: 'reclutamiento' };
  }
  const deAnuncio = lead.source === 'ctwa' || (store.vinoDeAnuncio ? store.vinoDeAnuncio(lead.wa_id) : false);
  if (lead.flujo !== 'reclutamiento' && !deAnuncio) {
    const organico = fijo('organico');
    if (organico) return { persona: organico, regla: 'organico' };
  }
  // Vino de un anuncio y se deriva antes de saber si compra o alquila: va igual al
  // equipo del anuncio. (derivar_oficina sin flujo es para la oficina.)
  const flujo = lead.flujo || (deAnuncio && !lead.datos?.derivar_oficina ? 'compra' : null);
  if (flujo && flujo !== 'reclutamiento') {
    const tieneEquipos = Object.keys(config.equipos || {}).length > 0;
    const anuncio = store.anuncioDe ? store.anuncioDe(lead.wa_id) : lead;
    const equipo = tieneEquipos ? equipoDe(anuncio || lead) : null;
    if (tieneEquipos && !equipo) {
      const respaldo = fijo('organico');
      if (respaldo) return { persona: respaldo, regla: 'origen_no_identificado' };
    }
    const grupo = asesoresDe(flujo, equipo);
    if (grupo.length) {
      const pool = equipo ? `equipo:${equipo}` : flujo;
      const a = grupo[store.nextTurn(pool) % grupo.length];
      return { persona: { id: a.id, nombre: a.nombre, whatsapp: digitos(a.whatsapp), rol: 'asesor', equipo }, regla: equipo ? 'equipo' : 'flujo' };
    }
  }
  const oficina = fijo('oficina');
  return oficina ? { persona: oficina, regla: 'oficina' } : null;
}

// Números del equipo (asesores, oficina, reclutamiento): si escriben al
// agente no son leads.
function esNumeroInterno(waId) {
  const n = digitos(waId);
  const internos = [...(config.asesores || []), ...(config.internos || []), config.organico, config.oficina, config.reclutamiento]
    .filter((p) => p && !pendiente(p.whatsapp))
    .map((p) => digitos(p.whatsapp));
  return internos.includes(n);
}

// ─── Aviso al asesor ─────────────────────────────────────────────────────────

const FLUJOS = {
  compra: 'Compra',
  alquiler: 'Alquiler',
  captacion: 'Quiere vender su propiedad',
  reclutamiento: 'Quiere ser asesor',
};

// Meta no acepta variables vacías ni con saltos de línea.
const unaLinea = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 300) || '-';

function datosClave(d) {
  const partes = [
    d.tipo,
    d.zona,
    d.dormitorios && `${d.dormitorios} dorm.`,
    d.presupuesto && `hasta ${d.moneda || ''} ${Number(d.presupuesto).toLocaleString('es-PY')}`.replace(/\s+/g, ' '),
    d.formaPago,
    d.fechaMudanza && `mudanza: ${d.fechaMudanza}`,
    d.dia && `visita: ${[d.dia, d.franja].filter(Boolean).join(', ')}`,
    d.ciudad,
    d.disponibilidad && `disponibilidad: ${d.disponibilidad}`,
    d.experiencia && `experiencia: ${d.experiencia}`,
    d.diaContacto && `contactar: ${d.diaContacto}`,
  ];
  return unaLinea(partes.filter(Boolean).join(', '));
}

function resumen(d) {
  const prop = d.propiedad_id ? catalogo.get(d.propiedad_id) : null;
  const partes = [
    prop && `Consulta por ${prop.tipo} en ${[prop.barrio, prop.ciudad].filter(Boolean).join(', ')} (${prop.url})`,
    d.colega && 'Es un colega que consulta por un cliente',
    d.proposito && `Busca para ${d.proposito === 'inversion' ? 'inversión' : 'vivir'}`,
    d.observacion,
  ];
  return unaLinea(partes.filter(Boolean).join('. '));
}

// Arma el aviso desde los datos guardados, nunca desde texto libre del LLM.
// params = variables de la plantilla nuevo_lead_asesor; texto = el mismo aviso
// como mensaje común, por si la plantilla no está disponible.
function buildAviso(lead, motivo) {
  const params = {
    motivo,
    nombre: unaLinea(lead.datos.nombre || lead.nombre_perfil),
    telefono: `+${digitos(lead.wa_id)}`,
    flujo: FLUJOS[lead.flujo] || 'Consulta general',
    datos: datosClave(lead.datos),
    resumen: resumen(lead.datos),
  };
  const texto = [
    'Nuevo lead de WhatsApp para atender.',
    '',
    `Motivo: ${params.motivo}`,
    `Nombre: ${params.nombre}`,
    `Teléfono: ${params.telefono}`,
    `Consulta: ${params.flujo}`,
    `Datos: ${params.datos}`,
    `Resumen: ${params.resumen}`,
    '',
    'Favor contactar al lead a la brevedad por este medio.',
  ].join('\n');
  return { params, texto };
}

module.exports = { elegirDestino, esNumeroInterno, buildAviso, equipoDe };
