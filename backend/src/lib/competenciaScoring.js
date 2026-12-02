const pool = require('../db/pool');

// CTEs compartidos para calcular puntos por persona dentro de una competencia:
// - acts_calc: puntos por actividad = minutos * ponderador_deporte_competencia * (1 + extra_semana_si_aplica)
//   deporte_semana_ponderador_extra es un delta aditivo ("+0.2" = 20% extra), no un multiplicador
//   total — por eso se suma 1 antes de multiplicar, igual que lo muestra el formulario de registrar
//   actividad ("1.10 +0.30").
//   Cuenta cualquier actividad del usuario cuya fecha caiga en el rango de la competencia (si tiene
//   fechas definidas) — no depende de que exista una fila en actividad_competencias. Esa tabla se usa
//   solo como un índice auxiliar (vincularCompetencias la puebla al crear la actividad), pero
//   quedarse solo con eso dejaba fuera actividades cargadas ANTES de que la competencia existiera, o
//   antes de que el usuario se uniera al grupo — el criterio real es "la fecha cae en el rango", así
//   que se evalúa directo acá en vez de confiar en ese vínculo pre-calculado.
// - bonus_companeros: por cada actividad, suma el monto del tramo de la competencia que corresponda a
//   actividades.cantidad_companeros (1, 2, o 3+), independientes entre sí (no hay fórmula, son 3 valores libres).
// - challenge_pts: puntos fijos por cada challenge semanal completado (no filtra por mes: un challenge
//   completado cuenta para el total general, no solo para el mes en que se completó).
//
// $1 = competencia_id (usado en todos los CTEs). El filtro de mes solo aplica a acts_calc (mesFilter/mesParam).
function buildScoringCtes(mesFilter = '') {
  return `
  comp_pond AS (
    SELECT deporte_nombre, ponderador FROM competencia_deportes WHERE competencia_id = $1
  ),
  semanas AS (
    SELECT numero_semana, fecha_inicio, fecha_fin, deporte_semana_nombre, deporte_semana_nombre_2, deporte_semana_ponderador_extra
    FROM competencia_semanas WHERE competencia_id = $1
  ),
  comp_rango AS (
    SELECT grupo_id, fecha_inicio, fecha_fin FROM competencias WHERE id = $1
  ),
  participantes_rango AS (
    SELECT gp.user_id
    FROM grupo_participantes gp
    JOIN comp_rango cr ON cr.grupo_id = gp.grupo_id
  ),
  acts_calc AS (
    SELECT
      a.user_id,
      a.minutos * COALESCE(
        (SELECT ponderador FROM comp_pond WHERE deporte_nombre = a.deporte_nombre),
        a.ponderador
      ) * (1 + COALESCE(
        (SELECT s.deporte_semana_ponderador_extra FROM semanas s
         WHERE a.fecha BETWEEN s.fecha_inicio AND s.fecha_fin
           AND (s.deporte_semana_nombre = a.deporte_nombre OR s.deporte_semana_nombre_2 = a.deporte_nombre)),
        0
      )) AS puntos_actividad,
      a.minutos AS minutos,
      a.id AS actividad_id
    FROM actividades a
    WHERE EXISTS (SELECT 1 FROM participantes_rango pr WHERE pr.user_id = a.user_id)
      AND EXISTS (
        SELECT 1 FROM comp_rango cr
        WHERE (cr.fecha_inicio IS NULL OR cr.fecha_fin IS NULL OR a.fecha BETWEEN cr.fecha_inicio AND cr.fecha_fin)
      ) ${mesFilter}
  ),
  bonus_companeros AS (
    SELECT a.user_id,
      SUM(CASE
        WHEN a.cantidad_companeros = 1 THEN c.bonus_1_companero_pts
        WHEN a.cantidad_companeros = 2 THEN c.bonus_2_companeros_pts
        WHEN a.cantidad_companeros >= 3 THEN c.bonus_3mas_companeros_pts
        ELSE 0
      END) AS pts_bonus
    FROM actividades a
    JOIN competencias c ON c.id = $1
    WHERE EXISTS (SELECT 1 FROM participantes_rango pr WHERE pr.user_id = a.user_id)
      AND (c.fecha_inicio IS NULL OR c.fecha_fin IS NULL OR a.fecha BETWEEN c.fecha_inicio AND c.fecha_fin) ${mesFilter}
    GROUP BY a.user_id
  ),
  challenge_pts AS (
    SELECT cc.user_id, SUM(ch.puntos) AS pts_challenge
    FROM challenge_completados cc
    JOIN challenges ch ON ch.id = cc.challenge_id
    WHERE ch.competencia_id = $1
    GROUP BY cc.user_id
  )
`;
}

// Devuelve Map<user_id, {actividades, minutos, puntos, puntos_deporte, puntos_bonus, puntos_challenge}>.
// `puntos` es el total (deporte + bonus + challenge); los otros tres lo desglosan por origen.
// mesFilter/mesParam opcionales para acotar por mes (YYYY-MM), igual que el resto de la app.
async function getPuntosPorPersona(competenciaId, mes = null) {
  const mesFilter = mes ? `AND TO_CHAR(a.fecha, 'YYYY-MM') = $2` : '';
  const params = mes ? [competenciaId, mes] : [competenciaId];
  const ctes = buildScoringCtes(mesFilter);

  const { rows } = await pool.query(
    `WITH ${ctes}
     SELECT
       ac.user_id,
       COUNT(ac.actividad_id)::int AS actividades,
       COALESCE(SUM(ac.minutos), 0) AS minutos,
       COALESCE(SUM(ac.puntos_actividad), 0) AS puntos_actividades
     FROM acts_calc ac
     GROUP BY ac.user_id`,
    params
  );
  const { rows: bonusRows } = await pool.query(
    `WITH ${ctes} SELECT user_id, pts_bonus FROM bonus_companeros`,
    params
  );
  const { rows: challengeRows } = await pool.query(
    `WITH ${ctes} SELECT user_id, pts_challenge FROM challenge_pts`,
    // challenge_pts no usa mesFilter (no depende de acts_calc), pero comparte los mismos params posicionales
    params
  );

  const empty = () => ({ actividades: 0, minutos: 0, puntos: 0, puntos_deporte: 0, puntos_bonus: 0, puntos_challenge: 0 });

  const map = new Map();
  for (const r of rows) {
    const puntos_deporte = parseFloat(r.puntos_actividades);
    map.set(r.user_id, { ...empty(), actividades: r.actividades, minutos: parseFloat(r.minutos), puntos: puntos_deporte, puntos_deporte });
  }
  for (const r of bonusRows) {
    const cur = map.get(r.user_id) ?? empty();
    const puntos_bonus = parseFloat(r.pts_bonus);
    cur.puntos += puntos_bonus;
    cur.puntos_bonus = puntos_bonus;
    map.set(r.user_id, cur);
  }
  for (const r of challengeRows) {
    const cur = map.get(r.user_id) ?? empty();
    const puntos_challenge = parseFloat(r.pts_challenge);
    cur.puntos += puntos_challenge;
    cur.puntos_challenge = puntos_challenge;
    map.set(r.user_id, cur);
  }
  return map;
}

module.exports = { getPuntosPorPersona };
