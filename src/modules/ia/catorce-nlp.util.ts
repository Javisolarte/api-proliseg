/**
 * Utilidades de NLP ligero para CATORCE (tolerancia a errores ortográficos, fonética española y dictado STT).
 * Sin dependencias externas (< 0.5 ms por consulta).
 */

const DOMAIN_VOCABULARY: string[] = [
  'catorce',
  'prolicontrol',
  'proliseg',
  'minuta',
  'minutas',
  'novedad',
  'novedades',
  'puerta',
  'puertas',
  'abrir',
  'abre',
  'abreme',
  'cerrar',
  'cierra',
  'cierrame',
  'reiniciar',
  'reinicia',
  'siempre',
  'abierta',
  'cerrada',
  'puesto',
  'puestos',
  'subpuesto',
  'subpuestos',
  'edificio',
  'conjunto',
  'sede',
  'sedes',
  'empleado',
  'empleados',
  'guarda',
  'guardas',
  'vigilante',
  'vigilantes',
  'supervisor',
  'supervisores',
  'turno',
  'turnos',
  'horario',
  'horarios',
  'reemplazo',
  'reemplazos',
  'relevo',
  'relevos',
  'cliente',
  'clientes',
  'contrato',
  'contratos',
  'cotizacion',
  'cotizaciones',
  'factura',
  'facturas',
  'facturacion',
  'nomina',
  'salario',
  'salarios',
  'vacaciones',
  'incidente',
  'incidentes',
  'alarma',
  'alarmas',
  'panico',
  'sirena',
  'ronda',
  'rondas',
  'ruta',
  'rutas',
  'rutina',
  'rutinas',
  'automatiza',
  'automatizar',
  'automatizacion',
  'automatizaciones',
  'funciones',
  'asistencia',
  'asistencias',
  'hikvision',
  'dahua',
  'biometrico',
  'biometricos',
  'camara',
  'camaras',
  'dispositivo',
  'dispositivos',
  'control',
  'controles',
  'acceso',
  'accesos',
  'visitante',
  'visitantes',
  'residente',
  'residentes',
  'vehiculo',
  'vehiculos',
  'memorando',
  'memorandos',
  'capacitacion',
  'capacitaciones',
  'aspirante',
  'aspirantes',
  'inventario',
  'dotacion',
  'dotaciones',
  'proveedor',
  'proveedores',
  'pqrsf',
  'encuesta',
  'encuestas',
  'calendario',
  'reporte',
  'reportes',
  'informe',
  'telefono',
  'cedula',
  'cumpleanos',
  'direccion',
  'aprende',
  'aprender',
  'ensename',
  'ensenar',
  'recuerda',
  'recordar',
  'olvida',
  'olvidar',
  'whatsapp',
  'correo',
  'calendario',
  'geocerca',
  'ubicacion',
  'auditoria',
  'estado',
  'cuantos',
  'cuantas',
  'quienes',
  'listar',
  'mostrar',
  'muestrame',
  'consultar',
  'registrar',
  'crear',
  'actualizar',
  'modificar',
  'desactivar',
  'inactivar',
];

export function stripAccentsLower(text: string): string {
  return (text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Normalización fonética para español Colombia:
 * - v -> b, k/qu -> c, z -> s, ce/ci -> se/si, ge/gi -> je/ji
 * - h muda eliminada, ll -> y, y -> i, w -> u
 * - colapsa letras duplicadas (rr->r, ss->s, etc.)
 */
export function spanishPhoneticKey(word: string): string {
  let w = stripAccentsLower(word).replace(/\s+/g, '');
  if (!w) return '';
  w = w
    .replace(/ch/g, 'X')
    .replace(/qu([ei])/g, 'c$1')
    .replace(/q/g, 'c')
    .replace(/k/g, 'c')
    .replace(/v/g, 'b')
    .replace(/z/g, 's')
    .replace(/c([ei])/g, 's$1')
    .replace(/g([ei])/g, 'j$1')
    .replace(/ll/g, 'y')
    .replace(/y/g, 'i')
    .replace(/w/g, 'u')
    .replace(/h/g, '')
    .replace(/X/g, 'ch')
    .replace(/(.)\1+/g, '$1');
  return w;
}

/**
 * Distancia Damerau-Levenshtein (cuenta transposiciones adyacentes como 1 edición: "pueta"<->"puerta", "truno"<->"turno").
 */
export function damerauLevenshtein(a: string, b: string): number {
  const n = a.length;
  const m = b.length;
  if (n === 0) return m;
  if (m === 0) return n;

  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = 0; i <= n; i++) dp[i][0] = i;
  for (let j = 0; j <= m; j++) dp[0][j] = j;

  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let val = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        val = Math.min(val, dp[i - 2][j - 2] + cost);
      }
      dp[i][j] = val;
    }
  }
  return dp[n][m];
}

const PHONETIC_VOCAB_MAP = new Map<string, string[]>();
for (const word of DOMAIN_VOCABULARY) {
  const pk = spanishPhoneticKey(word);
  if (!PHONETIC_VOCAB_MAP.has(pk)) PHONETIC_VOCAB_MAP.set(pk, []);
  PHONETIC_VOCAB_MAP.get(pk)!.push(word);
}

/**
 * Corrige palabras operativas mal escritas o mal transcritas por voz, preservando nombres propios o palabras desconocidas.
 */
export function correctOperationalQuery(rawQuery: string): {
  correctedText: string;
  normalizedText: string;
  corrections: Array<{ from: string; to: string }>;
} {
  const original = (rawQuery || '').trim();
  if (!original) return { correctedText: '', normalizedText: '', corrections: [] };

  const rawTokens = original.split(/\s+/);
  const outTokens: string[] = [];
  const corrections: Array<{ from: string; to: string }> = [];

  for (let i = 0; i < rawTokens.length; i++) {
    const rawTok = rawTokens[i];
    const cleanTok = stripAccentsLower(rawTok);

    // Conservar IPs, números, emails o tokens vacíos
    if (!cleanTok || /^\d+$/.test(cleanTok) || rawTok.includes('@') || /\d+\.\d+/.test(rawTok)) {
      outTokens.push(rawTok);
      continue;
    }

    // Intentar unir tokens separados por STT ANTES de descartar sílabas cortas (ej: "mi nuta" -> "minuta", "ca torce" -> "catorce")
    if (i + 1 < rawTokens.length && !DOMAIN_VOCABULARY.includes(cleanTok)) {
      const nextClean = stripAccentsLower(rawTokens[i + 1]);
      if (nextClean && !/^\d+$/.test(nextClean) && cleanTok.length <= 5 && nextClean.length <= 6) {
        const joined = `${cleanTok}${nextClean}`;
        const joinedPk = spanishPhoneticKey(joined);
        if (DOMAIN_VOCABULARY.includes(joined)) {
          outTokens.push(joined);
          corrections.push({ from: `${rawTok} ${rawTokens[i + 1]}`, to: joined });
          i++;
          continue;
        }
        const phonCandidates = PHONETIC_VOCAB_MAP.get(joinedPk);
        if (phonCandidates && phonCandidates.length > 0 && joined.length >= 6 && damerauLevenshtein(joined, phonCandidates[0]) <= 2) {
          outTokens.push(phonCandidates[0]);
          corrections.push({ from: `${rawTok} ${rawTokens[i + 1]}`, to: phonCandidates[0] });
          i++;
          continue;
        }
      }
    }

    // Conservar palabras muy cortas o que ya estén en el vocabulario
    if (cleanTok.length <= 2 || DOMAIN_VOCABULARY.includes(cleanTok)) {
      outTokens.push(rawTok);
      continue;
    }

    // Coincidencia fonética directa (ej. "avrir"->"abrir", "serrar"->"cerrar", "katorse"->"catorce")
    const tokPk = spanishPhoneticKey(cleanTok);
    const exactPhon = PHONETIC_VOCAB_MAP.get(tokPk);
    if (exactPhon && exactPhon.length > 0 && cleanTok.length >= 4) {
      // Preferir el candidato con menor distancia Damerau-Levenshtein
      let bestWord = exactPhon[0];
      let bestDist = damerauLevenshtein(cleanTok, bestWord);
      for (const cand of exactPhon.slice(1)) {
        const d = damerauLevenshtein(cleanTok, cand);
        if (d < bestDist) {
          bestDist = d;
          bestWord = cand;
        }
      }
      if (bestDist <= 2) {
        outTokens.push(bestWord);
        if (cleanTok !== bestWord) corrections.push({ from: rawTok, to: bestWord });
        continue;
      }
    }

    // Búsqueda por distancia Damerau-Levenshtein acotada (solo errores claros sobre vocabulario operativo)
    if (cleanTok.length >= 4) {
      const maxAllowedDist = cleanTok.length >= 7 ? 2 : 1;
      let bestCandidate = '';
      let bestScore = -1;

      for (const vocab of DOMAIN_VOCABULARY) {
        if (Math.abs(vocab.length - cleanTok.length) > maxAllowedDist) continue;
        const dist = damerauLevenshtein(cleanTok, vocab);
        if (dist <= maxAllowedDist) {
          const phonBonus = spanishPhoneticKey(vocab) === tokPk ? 0.5 : 0;
          const prefixBonus = vocab[0] === cleanTok[0] ? 0.25 : 0;
          const score = (maxAllowedDist + 1 - dist) + phonBonus + prefixBonus;
          if (score > bestScore) {
            bestScore = score;
            bestCandidate = vocab;
          }
        }
      }

      if (bestCandidate) {
        outTokens.push(bestCandidate);
        corrections.push({ from: rawTok, to: bestCandidate });
        continue;
      }
    }

    outTokens.push(rawTok);
  }

  const correctedText = outTokens.join(' ');
  const normalizedText = stripAccentsLower(correctedText);
  return { correctedText, normalizedText, corrections };
}

/**
 * Calcula similitud difusa + fonética española entre una consulta (ej. "kabrachy", "cabra chi") y un nombre objetivo ("Edificio Cabrachi").
 */
export function fuzzyScoreText(cleanQuery: string, targetName: string): number {
  const qNorm = stripAccentsLower(cleanQuery);
  const tNorm = stripAccentsLower(targetName);
  if (!qNorm || !tNorm) return 0;
  if (tNorm === qNorm) return 100;
  if (tNorm.includes(qNorm)) return 80;

  const qCompact = qNorm.replace(/\s+/g, '');
  const tCompact = tNorm.replace(/\s+/g, '');
  if (qCompact.length >= 4 && tCompact.includes(qCompact)) return 78;

  const qPhon = spanishPhoneticKey(qCompact);
  const tPhon = spanishPhoneticKey(tCompact);
  if (qPhon.length >= 4 && tPhon.includes(qPhon)) return 74;

  const qTokens = qNorm.split(' ').filter((t) => t.length >= 3);
  const tTokens = tNorm.split(' ').filter((t) => t.length >= 3);
  if (qTokens.length === 0 || tTokens.length === 0) return 0;

  let totalScore = 0;
  for (const q of qTokens) {
    const qPk = spanishPhoneticKey(q);
    let bestTokenScore = 0;
    for (const t of tTokens) {
      const tPk = spanishPhoneticKey(t);
      if (t === q) {
        bestTokenScore = Math.max(bestTokenScore, 10);
      } else if (qPk.length >= 4 && tPk === qPk) {
        bestTokenScore = Math.max(bestTokenScore, 9.5);
      } else if (t.includes(q) || q.includes(t) || (qPk.length >= 4 && (tPk.includes(qPk) || qPk.includes(tPk)))) {
        bestTokenScore = Math.max(bestTokenScore, 8);
      } else {
        const dist = damerauLevenshtein(q, t);
        const maxLen = Math.max(q.length, t.length);
        const sim = (maxLen - dist) / maxLen;
        const phonDist = damerauLevenshtein(qPk, tPk);
        const phonMax = Math.max(qPk.length, tPk.length, 1);
        const phonSim = (phonMax - phonDist) / phonMax;
        const bestSim = Math.max(sim, phonSim);
        if (bestSim >= 0.52) {
          bestTokenScore = Math.max(bestTokenScore, bestSim * 8.5);
        }
      }
    }
    totalScore += bestTokenScore;
  }

  // Bonus si pares de tokens unidos coinciden con un token objetivo (ej. "cabra chi" -> "cabrachi")
  for (let i = 0; i + 1 < qTokens.length; i++) {
    const joinedPk = spanishPhoneticKey(`${qTokens[i]}${qTokens[i + 1]}`);
    if (joinedPk.length >= 5) {
      for (const t of tTokens) {
        if (spanishPhoneticKey(t).includes(joinedPk)) {
          totalScore = Math.max(totalScore, 12);
        }
      }
    }
  }

  return totalScore;
}
