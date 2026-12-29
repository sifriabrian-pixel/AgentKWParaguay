// Configuración de Keller Williams Paraguay.
// Toda la lógica específica del cliente vive acá. Los valores '[PENDIENTE]'
// se completan cuando KW los defina; el código los trata como "no configurado".

module.exports = {
  tenant_id: 'kw-py',
  cliente: 'Keller Williams Paraguay',
  // KW (2026-12-01): se presenta como "Asistente IA de KW" hasta que le pongan nombre; trata de vos.
  agente: { nombre: 'Asistente IA de KW', tratamiento: 'vos' },
  zonaHoraria: 'America/Asuncion',
  franjaSeguimientos: { desde: '08:00', hasta: '21:00' },
  // Horario de la oficina (minutos desde medianoche, [apertura, cierre); 0 = domingo).
  // Se usa en el panel para "Fuera de horario". KW: lunes a viernes de 8:30 a 18:00.
  horarioOficina: { 1: [510, 1080], 2: [510, 1080], 3: [510, 1080], 4: [510, 1080], 5: [510, 1080] },

  // Etapa de pruebas: quien escriba exactamente este mensaje arranca de cero
  // (ficha nueva, sin historial). APAGAR antes de abrir el número al público.
  // Si el cliente vuelve a escribir después de estos días sin actividad, el
  // agente lo saluda de nuevo y le pregunta si sigue con la misma consulta o es
  // por otra cosa, en vez de retomar como si nada.
  conversacion: { retomarPreguntandoTrasDias: 7 },

  // Cuando una persona del equipo contesta desde el celular (WhatsApp Business),
  // el agente se calla en esa conversación. La pausa se cuenta desde el último
  // mensaje de la persona: cada mensaje nuevo la renueva.
  // textosAutomaticos: mensajes que manda sola la app (ausencia, bienvenida). No
  // pausan nunca, aunque lleguen tarde. Si KW cambia el texto en la app, sumarlo acá.
  pausaHumana: {
    horas: 24,
    textosAutomaticos: [
      'En este momento no podemos responder, pero lo haremos lo antes posible en el horario habitual ✨\nMuchas gracias!',
    ],
  },

  pruebas: { reiniciar: '#reiniciar' },

  // Menú: Alquiler (alquiler) · Venta (compra) · Quiero vender mi propiedad
  // (captacion, solo venta) · Quiero ser asesor (reclutamiento). Los propietarios que
  // quieren alquilar su propiedad no tienen flujo: datos.derivar_oficina = true.
  flujos: {
    // requeridos: lo que hace falta para derivar. requeridosPuntual: lo mismo
    // cuando el lead consulta por una propiedad del catálogo (datos.propiedad_id).
    // KW (2026-10-15): el agente deriva, no agenda. Sin día de contacto, forma
    // de pago ni visita de tasación; el asesor coordina todo.
    compra:       { requeridos: ['tipo', 'zona', 'presupuesto'], requeridosPuntual: ['propiedad_id', 'nombre'],                excluye: [], lead_type: 'commercial',  tag: 'HANDOFF_COMPRADOR' },
    alquiler:     { requeridos: ['tipo', 'zona', 'presupuesto'], requeridosPuntual: ['propiedad_id', 'nombre', 'presupuesto'], excluye: [], lead_type: 'commercial',  tag: 'HANDOFF_ARRENDATARIO' },
    captacion:    { requeridos: ['operacion', 'tipo', 'zona'], excluye: [], lead_type: 'commercial',  tag: 'HANDOFF_PROPIETARIO' },
    reclutamiento:{ requeridos: ['ciudad', 'disponibilidad', 'entrevistaConfirmada'], excluye: ['descalificado'], lead_type: 'recruitment', tag: 'AGENDA_ENTREVISTA' },
  },

  campanas: {
    prefijo: 'KWPY', separador: '|', flujos: { COMPRA: 'compra', ALQUILER: 'alquiler', CAPTACION: 'captacion', RECLUTAMIENTO: 'reclutamiento' },
    // Equipo de un lead de pauta: se busca primero por el nombre de la campaña,
    // del conjunto o del anuncio (config.equipos.*.palabras). Respaldo manual por
    // ID de anuncio, para anuncios cuyo nombre no lo dice: { '1202...': 'living' }.
    equipoPorAnuncio: {},
    // Ficha del catálogo que promociona cada anuncio (ID de anuncio → id de la
    // propiedad). Los datos que da el agente salen de la ficha, no del anuncio.
    propiedadPorAnuncio: {
      '120253416366360512': '2162148449212724', // Charles de Gaulle Monoambiente
      '120253453252900512': '2162631190916570', // 2 dorm Charles de Gaulle
    },
    // Mensaje prellenado de cada anuncio (texto → ID de anuncio). A veces Meta no
    // manda el dato del anuncio: si el mensaje es este, el lead vino de ahí.
    // Cada anuncio nuevo necesita un texto distinto, y sumarlo acá.
    textosPrellenados: {
      'Hola! Me interesa el monoambiente en Charles de Gaulle c/ Eulogio Estigarribia': '120253416366360512',
      'Hola! Me interesa el depto 2 dorm en Charles de Gaulle y Eulogio Estigarribia': '120253453252900512',
    },
  },

  // A quién se derivan los leads (ver src/ruteo.js). Planilla "Plantilla de
  // derivación de leads" de KW (2026-12-11):
  //   - Pauta Living    → asesores del equipo Living, rotativo simple.
  //   - Pauta Innovarte → asesores del equipo Innovarte, rotativo simple.
  //   - Escribe directo, u origen no identificado → Luis Acosta (respaldo).
  //   - Si no se puede asignar → Luis Acosta.
  //   - Reclutamiento (después del filtro del agente) → Dorisdeis Cantero.
  // El orden de cada equipo es el "Turno en la rotación" de la planilla.
  // Los números del equipo quedan como "internos": el agente no les responde.
  equipos: {
    // cuentas: IDs de la cuenta publicitaria de Meta de cada equipo (con o sin "act_").
    // Es la forma principal de saber el equipo; las palabras son respaldo.
    living: { nombre: 'Equipo 1 - Living', cuentas: ['1718504582941044'] /* Living Solutions */, palabras: ['living'] },
    innovarte: { nombre: 'Equipo 2 - Innovarte', cuentas: ['179877187668690'] /* Innovarte_KW */, palabras: ['innovarte'] },
  },
  asesores: [
    { id: 'enrique-vega', nombre: 'Enrique Vega', whatsapp: '595991655859', equipo: 'living', activa: true, flujos: ['compra', 'alquiler', 'captacion'] },
    { id: 'grecia-goncalves', nombre: 'Grecia Goncalves', whatsapp: '595994977555', equipo: 'living', activa: true, flujos: ['compra', 'alquiler', 'captacion'] },
    { id: 'fiorella-flecha', nombre: 'Fiorella Flecha', whatsapp: '595992801922', equipo: 'living', activa: true, flujos: ['compra', 'alquiler', 'captacion'] },
    { id: 'mauricio-bogarin', nombre: 'Mauricio Bogarin', whatsapp: '595981424240', equipo: 'innovarte', activa: true, flujos: ['compra', 'alquiler', 'captacion'] },
    { id: 'carlos-duarte', nombre: 'Carlos Duarte', whatsapp: '595992281037', equipo: 'innovarte', activa: true, flujos: ['compra', 'alquiler', 'captacion'] },
    { id: 'carlos-maggi', nombre: 'Carlos Maggi', whatsapp: '595982244875', equipo: 'innovarte', activa: true, flujos: ['compra', 'alquiler', 'captacion'] },
    { id: 'nathali-ketterer', nombre: 'Nathali Ketterer', whatsapp: '595974855333', equipo: 'innovarte', activa: true, flujos: ['compra', 'alquiler', 'captacion'] },
    { id: 'cynthia-cristaldo', nombre: 'Cynthia Cristaldo', whatsapp: '595993282255', equipo: 'innovarte', activa: true, flujos: ['compra', 'alquiler', 'captacion'] },
    { id: 'daniela-alba', nombre: 'Daniela Alba', whatsapp: '595994464697', equipo: 'innovarte', activa: true, flujos: ['compra', 'alquiler', 'captacion'] },
    { id: 'anna-vera', nombre: 'Anna Vera', whatsapp: '595991345763', equipo: 'innovarte', activa: true, flujos: ['compra', 'alquiler', 'captacion'] },
    { id: 'anahi-farina', nombre: 'Anahi Fariña', whatsapp: '595982108568', equipo: 'innovarte', activa: true, flujos: ['compra', 'alquiler', 'captacion'] },
    { id: 'vanessa-da-ponte', nombre: 'Vanessa Da Ponte', whatsapp: '595992822545', equipo: 'innovarte', activa: true, flujos: ['compra', 'alquiler', 'captacion'] },
    { id: 'rosmary-ramirez', nombre: 'Rosmary Ramirez', whatsapp: '595985887070', equipo: 'innovarte', activa: true, flujos: ['compra', 'alquiler', 'captacion'] },
  ],
  // Cliente que escribe directo (no vino de un anuncio) y origen no identificado.
  organico: { nombre: 'Luis Acosta', whatsapp: '595994778591' },
  // Si no se puede asignar a nadie del equipo.
  oficina: { nombre: 'Luis Acosta', whatsapp: '595994778591' },
  reclutamiento: { nombre: 'Dorisdeis Cantero', whatsapp: '595973230000' },
  // Gente de KW que no recibe leads pero no es cliente (el agente no les responde).
  internos: [{ nombre: 'Natalia (KW)', whatsapp: '595994359511' }],

  templates: {
    avisoAsesor: 'nuevo_lead_asesor',
    seguimiento48h: { compra: '[PENDIENTE]', alquiler: '[PENDIENTE]', captacion: '[PENDIENTE]', reclutamiento: '[PENDIENTE]' },
    idioma: 'es',
  },

  // Aviso de protección de datos (se conserva de Impacta). URL de la política pendiente de KW.
  privacidad: { url: '[PENDIENTE]' },

  // Catálogo de propiedades que el agente puede ofrecer: planilla "Inventario KW
  // Paraguay" (de Miguel Meza, se actualiza sola cada 6 horas; ver src/inventario.js).
  // archivo: fichas cargadas a mano, solo para tests, el primer arranque y las fijas.
  // fijas: ids de propiedades con anuncio activo que faltan en la planilla. SACAR
  // cuando KW confirme si el 2 dormitorios de Charles de Gaulle sigue disponible.
  catalogo: {
    planilla: 'https://docs.google.com/spreadsheets/d/1Fd89S2apV-OziNaHD69HYzIou7opjpjMhJV0F4yu8Pk/export?format=csv',
    cadaMinutos: 60,
    archivo: 'catalogo/kw-py-prueba.json',
    fijas: ['2162631190916570'],
  },

  // Preguntas frecuentes: KW todavía no pasó el contenido.
  // Formato: { pregunta, respuesta }
  faq: [],
};
