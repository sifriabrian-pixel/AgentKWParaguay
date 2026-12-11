// Origen del lead: resuelve el anuncio (ad_id) contra la Meta Marketing API y
// parsea el nombre de la campaña con la convención
//   KWPY | <FLUJO> | <ZONA o PROYECTO> | <ASESOR opcional>
const config = require('../config/kw-py');
const repo = require('./repo');

const GRAPH_VERSION = 'v21.0';
const TIMEOUT_MS = 4000;

// Devuelve { flujo, zona, asesor } o null si el nombre no respeta la convención.
function parseCampaignName(nombre) {
  if (!nombre) return null;
  const { prefijo, separador, flujos } = config.campanas;
  const partes = nombre.split(separador).map((p) => p.trim());
  if (partes.length < 3 || partes[0].toUpperCase() !== prefijo) return null;
  const flujo = flujos[partes[1].toUpperCase()];
  if (!flujo) return null;
  const valor = (v) => (v && v !== '-' ? v : null);
  return { flujo, zona: valor(partes[2]), asesor: valor(partes[3]) };
}

// META_SYSTEM_TOKEN puede traer varios tokens separados por coma (uno por
// Business Manager, si las cuentas publicitarias están en negocios distintos):
// se prueba cada uno hasta que alguno pueda leer el anuncio.
const tokens = () => String(process.env.META_SYSTEM_TOKEN || '').split(',').map((t) => t.trim()).filter(Boolean);

async function fetchAd(adId) {
  const fields = encodeURIComponent('name,account_id,adset{name},campaign{id,name}');
  const url = `https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(adId)}?fields=${fields}`;
  let ultimoError;
  for (const token of tokens()) {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) { ultimoError = new Error(`Meta API ${res.status}: ${(await res.text()).slice(0, 300)}`); continue; }
    const json = await res.json();
    return {
      campaign_id: json.campaign?.id || null,
      campaign_name: json.campaign?.name || null,
      adset_name: json.adset?.name || null,
      ad_name: json.name || null,
      ad_account_id: json.account_id ? String(json.account_id).replace(/^act_/, '') : null,
    };
  }
  throw ultimoError || new Error('sin token');
}

// Se llama en cada turno de un lead con ad_id hasta que la campaña quede
// resuelta ('ok' o 'parse_failed'). Si faltaba el token o falló la API se
// vuelve a intentar en el turno siguiente; el evento se registra una sola vez.
// Nunca lanza: si algo falla, el lead sigue igual y queda campaign_parse_failed.
// resolveAd(adId) reemplaza la consulta a la Meta Marketing API (tests y QA).
async function resolveLeadCampaign(lead, { store = repo, resolveAd } = {}) {
  if (!lead.ad_id || ['ok', 'parse_failed'].includes(lead.campaign_status)) return lead;

  let ad = store.findResolvedAd(lead.ad_id);
  if (!ad) {
    if (!resolveAd && tokens().length === 0) {
      if (lead.campaign_status === 'sin_token') return lead;
      store.updateLead(lead.id, { campaign_status: 'sin_token' });
      store.addEvent(lead.id, 'campaign_parse_failed', { ad_id: lead.ad_id, motivo: 'sin_token' });
      return store.getLead(lead.id);
    }
    try {
      ad = await (resolveAd || fetchAd)(lead.ad_id);
      if (!ad) throw new Error('anuncio no encontrado');
    } catch (e) {
      console.error(`[campanas] No se pudo resolver el anuncio ${lead.ad_id}:`, e.message);
      if (lead.campaign_status !== 'api_failed') {
        store.updateLead(lead.id, { campaign_status: 'api_failed' });
        store.addEvent(lead.id, 'campaign_parse_failed', { ad_id: lead.ad_id, motivo: 'api', error: e.message });
      }
      return store.getLead(lead.id);
    }
  }

  const parsed = parseCampaignName(ad.campaign_name);
  const campos = { ...ad, campaign_status: parsed ? 'ok' : 'parse_failed' };
  if (parsed) {
    campos.campaign_flujo = parsed.flujo;
    campos.campaign_zona = parsed.zona;
    campos.campaign_asesor = parsed.asesor;
    // La pauta define el flujo: el agente arranca directo y confirma.
    if (!lead.flujo) {
      campos.flujo = parsed.flujo;
      campos.lead_type = config.flujos[parsed.flujo].lead_type;
    }
  }
  store.updateLead(lead.id, campos);
  if (parsed) store.addEvent(lead.id, 'campaign_resolved', { ad_id: lead.ad_id, ...ad, ...parsed });
  else store.addEvent(lead.id, 'campaign_parse_failed', { ad_id: lead.ad_id, motivo: 'convencion', campaign_name: ad.campaign_name });
  return store.getLead(lead.id);
}

module.exports = { parseCampaignName, resolveLeadCampaign };
