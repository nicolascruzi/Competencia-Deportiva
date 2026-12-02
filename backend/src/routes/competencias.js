const express = require('express');
const pool    = require('../db/pool');
const { authMiddleware } = require('../middleware/auth');
const { getPuntosPorPersona } = require('../lib/competenciaScoring');
const { esAdminDeCompetencia, esParticipanteDeCompetencia } = require('../lib/permisos');
const { hoyChile } = require('../lib/fecha');

const router = express.Router();

// Calcula las semanas de CALENDARIO (lunes a domingo) que caen dentro de fecha_inicio..fecha_fin
// (inclusive). La primera y la última pueden ser parciales (menos de 7 días) si fecha_inicio no cae
// en lunes o fecha_fin no cae en domingo; las intermedias son siempre semanas completas. Así una
// semana queda identificada por sus días reales de calendario, sin importar qué fecha_inicio tenga
// la competencia — mover fecha_inicio nunca corre de posición a una semana que ya existía.
// Devuelve [{ numero_semana, fecha_inicio, fecha_fin }]. (Usada también por grupos.js al crear una
// competencia nueva.)
function calcularSemanas(fechaInicio, fechaFin) {
  const semanas = [];
  const start = new Date(fechaInicio + 'T00:00:00Z');
  const end   = new Date(fechaFin    + 'T00:00:00Z');
  let cursor = new Date(start);
  let numero = 1;
  while (cursor <= end) {
    // getUTCDay(): domingo=0 ... sábado=6. Días hasta el domingo que cierra esta semana calendario.
    const diasHastaDomingo = (7 - cursor.getUTCDay()) % 7;
    const semanaFin = new Date(cursor);
    semanaFin.setUTCDate(semanaFin.getUTCDate() + diasHastaDomingo);
    if (semanaFin > end) semanaFin.setTime(end.getTime());
    semanas.push({
      numero_semana: numero,
      fecha_inicio: cursor.toISOString().slice(0, 10),
      fecha_fin: semanaFin.toISOString().slice(0, 10),
    });
    cursor = new Date(semanaFin);
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    numero++;
  }
  return semanas;
}

// GET /competencias/:id — detalle de una competencia
router.get('/:id', authMiddleware, async (req, res) => {
  const { id } = req.params;
  try {
    const part = await esParticipanteDeCompetencia(id, req.user.id);
    if (!part) return res.status(403).json({ error: 'No eres participante de esta competencia' });

    await pool.query(
      `UPDATE competencias SET estado='finalizada' WHERE id=$1 AND estado='en_curso' AND fecha_fin IS NOT NULL AND fecha_fin < $2`,
      [id, hoyChile()]
    );

    const { rows: [comp] } = await pool.query(
      `SELECT c.id, c.nombre, c.grupo_id, c.estado, c.created_at,
              c.bonus_1_companero_pts, c.bonus_2_companeros_pts, c.bonus_3mas_companeros_pts, c.bonus_deporte_semana_extra,
              TO_CHAR(c.fecha_inicio, 'YYYY-MM-DD') AS fecha_inicio,
              TO_CHAR(c.fecha_fin, 'YYYY-MM-DD') AS fecha_fin
       FROM competencias c WHERE c.id=$1`,
      [id]
    );
    if (!comp) return res.status(404).json({ error: 'Competencia no encontrada' });

    const { rows: deportes } = await pool.query(
      `SELECT cd.deporte_nombre, cd.ponderador,
              COALESCE(
                (SELECT d.icono FROM deportes d WHERE d.nombre=cd.deporte_nombre AND d.competencia_id=cd.competencia_id),
                (SELECT d.icono FROM deportes d WHERE d.nombre=cd.deporte_nombre AND d.competencia_id IS NULL)
              ) AS icono
       FROM competencia_deportes cd WHERE cd.competencia_id=$1 ORDER BY cd.deporte_nombre`,
      [id]
    );

    const { rows: participantesRaw } = await pool.query(
      `SELECT u.id, u.nombre, COALESCE(u.apodo, u.nombre) AS nombre_display, u.foto_perfil_url, gp.equipo_id
       FROM competencias c
       JOIN grupo_participantes gp ON gp.grupo_id = c.grupo_id
       JOIN users u ON u.id = gp.user_id
       WHERE c.id=$1`,
      [id]
    );
    const participantes = participantesRaw.map(({ equipo_id, ...rest }) => rest);

    const { rows: equiposRaw } = await pool.query(
      'SELECT id, nombre, color FROM equipos WHERE grupo_id=$1 ORDER BY id',
      [comp.grupo_id]
    );
    const equipos = equiposRaw.map(e => ({
      ...e,
      miembros: participantesRaw.filter(p => p.equipo_id === e.id).map(({ equipo_id, ...rest }) => rest),
    }));

    let { rows: semanas } = await pool.query(
      `SELECT id, competencia_id, numero_semana,
              TO_CHAR(fecha_inicio, 'YYYY-MM-DD') AS fecha_inicio,
              TO_CHAR(fecha_fin, 'YYYY-MM-DD') AS fecha_fin,
              deporte_semana_nombre, deporte_semana_nombre_2, deporte_semana_ponderador_extra
       FROM competencia_semanas WHERE competencia_id=$1 ORDER BY numero_semana`,
      [id]
    );

    const hoy = hoyChile();

    // Resuelve la votación de cualquier semana (2+) cuya semana previa ya terminó: hay dos
    // categorías de votación independientes (tranquila y extrema, cada una con su propio ganador
    // por mayoría de votos dentro de esa categoría), y ambas comparten el mismo bonus configurado
    // en la competencia — no se suma el ponderador del deporte ganador, es el mismo "+X" sin
    // importar cuál de los dos ganó. La semana 1 nunca se resuelve por votación.
    let huboResolucion = false;
    for (let i = 1; i < semanas.length; i++) {
      const s = semanas[i];
      const anterior = semanas[i - 1];
      if ((s.deporte_semana_nombre && s.deporte_semana_nombre_2) || hoy <= anterior.fecha_fin) continue;

      let huboGanadorEnEstaSemana = false;
      for (const [categoria, columna] of [['tranquilo', 'deporte_semana_nombre'], ['extremo', 'deporte_semana_nombre_2']]) {
        if (s[columna]) continue; // esta categoría ya tiene ganador
        const { rows: [ganador] } = await pool.query(
          `SELECT d.id, d.nombre, COUNT(*) AS votos
           FROM votos_deporte_semana v
           JOIN deportes d ON d.id = v.deporte_id
           WHERE v.competencia_semana_id = $1 AND v.categoria = $2
           GROUP BY d.id, d.nombre
           ORDER BY COUNT(*) DESC, RANDOM() LIMIT 1`,
          [s.id, categoria]
        );
        if (!ganador) continue;

        await pool.query(
          `UPDATE competencia_semanas SET ${columna}=$1, deporte_semana_ponderador_extra=$2, updated_at=NOW() WHERE id=$3`,
          [ganador.nombre, parseFloat(comp.bonus_deporte_semana_extra), s.id]
        );
        huboGanadorEnEstaSemana = true;
      }
      if (huboGanadorEnEstaSemana) huboResolucion = true;
    }

    if (huboResolucion) {
      ({ rows: semanas } = await pool.query(
        `SELECT id, competencia_id, numero_semana,
                TO_CHAR(fecha_inicio, 'YYYY-MM-DD') AS fecha_inicio,
                TO_CHAR(fecha_fin, 'YYYY-MM-DD') AS fecha_fin,
                deporte_semana_nombre, deporte_semana_nombre_2, deporte_semana_ponderador_extra
         FROM competencia_semanas WHERE competencia_id=$1 ORDER BY numero_semana`,
        [id]
      ));
    }

    const semanaActual = semanas.find(s => s.fecha_inicio <= hoy && hoy <= s.fecha_fin);

    const { rows: challenges } = await pool.query(
      `SELECT ch.id, ch.competencia_id, ch.texto, ch.puntos,
              TO_CHAR(ch.fecha_inicio,'YYYY-MM-DD') AS fecha_inicio, TO_CHAR(ch.fecha_fin,'YYYY-MM-DD') AS fecha_fin,
              EXISTS(SELECT 1 FROM challenge_completados cc WHERE cc.challenge_id=ch.id AND cc.user_id=$2) AS completado
       FROM challenges ch WHERE ch.competencia_id=$1 ORDER BY ch.created_at`,
      [id, req.user.id]
    );

    res.json({
      ...comp, deportes, participantes, equipos, semanas, challenges,
      mi_equipo_id: part.equipo_id,
      semana_actual_id: semanaActual?.id ?? null,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al obtener competencia' });
  }
});

// PUT /competencias/:id/configuracion — editar fechas y bonus (admin del grupo)
router.put('/:id/configuracion', authMiddleware, async (req, res) => {
  const { id } = req.params;
  const { nombre, fecha_inicio, fecha_fin, bonus_1_companero_pts, bonus_2_companeros_pts, bonus_3mas_companeros_pts, bonus_deporte_semana_extra } = req.body;

  try {
    const { rows: [comp] } = await pool.query(
      `SELECT id, TO_CHAR(fecha_inicio,'YYYY-MM-DD') AS fecha_inicio, TO_CHAR(fecha_fin,'YYYY-MM-DD') AS fecha_fin
       FROM competencias WHERE id=$1`,
      [id]
    );
    if (!comp) return res.status(404).json({ error: 'Competencia no encontrada' });
    if (!(await esAdminDeCompetencia(id, req.user.id))) return res.status(403).json({ error: 'Solo un admin puede editar la configuración' });
    if (nombre !== undefined && !nombre.trim()) return res.status(400).json({ error: 'El nombre no puede estar vacío' });

    const nuevaFechaInicio = fecha_inicio !== undefined ? (fecha_inicio || null) : comp.fecha_inicio;
    const nuevaFechaFin    = fecha_fin    !== undefined ? (fecha_fin    || null) : comp.fecha_fin;

    if ((nuevaFechaInicio && !nuevaFechaFin) || (!nuevaFechaInicio && nuevaFechaFin))
      return res.status(400).json({ error: 'Definí fecha de inicio y fin, o ninguna de las dos' });
    if (nuevaFechaInicio && nuevaFechaFin && nuevaFechaFin < nuevaFechaInicio)
      return res.status(400).json({ error: 'La fecha de fin no puede ser anterior a la de inicio' });

    const sets = [];
    const params = [];
    if (nombre !== undefined) { params.push(nombre.trim()); sets.push(`nombre=$${params.length}`); }
    if (fecha_inicio !== undefined) { params.push(nuevaFechaInicio); sets.push(`fecha_inicio=$${params.length}`); }
    if (fecha_fin !== undefined)    { params.push(nuevaFechaFin);    sets.push(`fecha_fin=$${params.length}`); }
    if (bonus_1_companero_pts !== undefined)     { params.push(parseFloat(bonus_1_companero_pts) || 0);     sets.push(`bonus_1_companero_pts=$${params.length}`); }
    if (bonus_2_companeros_pts !== undefined)    { params.push(parseFloat(bonus_2_companeros_pts) || 0);    sets.push(`bonus_2_companeros_pts=$${params.length}`); }
    if (bonus_3mas_companeros_pts !== undefined) { params.push(parseFloat(bonus_3mas_companeros_pts) || 0); sets.push(`bonus_3mas_companeros_pts=$${params.length}`); }
    if (bonus_deporte_semana_extra !== undefined) { params.push(parseFloat(bonus_deporte_semana_extra) || 0); sets.push(`bonus_deporte_semana_extra=$${params.length}`); }

    if (sets.length) {
      params.push(id);
      await pool.query(`UPDATE competencias SET ${sets.join(', ')} WHERE id=$${params.length}`, params);
    }

    // Si cambió el rango de fechas, resincronizar actividad_competencias: el vínculo se crea una
    // sola vez al registrar la actividad (comparando contra las fechas vigentes en ese momento) y
    // nunca se revisa de nuevo, así que mover fecha_inicio/fecha_fin puede dejar afuera actividades
    // que ahora sí entran en rango, o adentro actividades que ahora quedaron fuera. Se reconstruye
    // desde cero a partir de las actividades de los participantes del grupo.
    if (fecha_inicio !== undefined || fecha_fin !== undefined) {
      await pool.query('DELETE FROM actividad_competencias WHERE competencia_id=$1', [id]);
      if (nuevaFechaInicio && nuevaFechaFin) {
        await pool.query(
          `INSERT INTO actividad_competencias (actividad_id, competencia_id)
           SELECT a.id, $1
           FROM actividades a
           JOIN grupo_participantes gp ON gp.user_id = a.user_id
           JOIN competencias c ON c.id = $1 AND c.grupo_id = gp.grupo_id
           WHERE a.fecha BETWEEN c.fecha_inicio AND c.fecha_fin
           ON CONFLICT DO NOTHING`,
          [id]
        );
      } else {
        // Sin rango de fechas: la competencia acepta todas las actividades de sus participantes.
        await pool.query(
          `INSERT INTO actividad_competencias (actividad_id, competencia_id)
           SELECT a.id, $1
           FROM actividades a
           JOIN grupo_participantes gp ON gp.user_id = a.user_id
           JOIN competencias c ON c.id = $1 AND c.grupo_id = gp.grupo_id
           ON CONFLICT DO NOTHING`,
          [id]
        );
      }
    }

    // Recalcular semanas para el nuevo rango. Una semana existente se identifica por su
    // fecha_inicio real (no por numero_semana, que puede correrse de posición si cambian las
    // fechas) — así conserva su deporte-de-la-semana/challenges/votos mientras sus días no cambien.
    // Las que quedan fuera del nuevo rango se borran (con lo que tenían configurado); las nuevas
    // nacen vacías.
    if (nuevaFechaInicio && nuevaFechaFin) {
      const semanasCalculadas = calcularSemanas(nuevaFechaInicio, nuevaFechaFin);
      await pool.query(
        `DELETE FROM competencia_semanas WHERE competencia_id=$1 AND fecha_inicio != ALL($2::date[])`,
        [id, semanasCalculadas.map(s => s.fecha_inicio)]
      );
      for (const s of semanasCalculadas) {
        await pool.query(
          `INSERT INTO competencia_semanas (competencia_id, numero_semana, fecha_inicio, fecha_fin)
           VALUES ($1,$2,$3,$4)
           ON CONFLICT (competencia_id, fecha_inicio) DO UPDATE SET numero_semana=EXCLUDED.numero_semana, fecha_fin=EXCLUDED.fecha_fin`,
          [id, s.numero_semana, s.fecha_inicio, s.fecha_fin]
        );
      }
    } else {
      // Sin rango de fechas: no quedan semanas vigentes.
      await pool.query('DELETE FROM competencia_semanas WHERE competencia_id=$1', [id]);
    }

    const { rows: [actualizada] } = await pool.query(
      `SELECT id, nombre, bonus_1_companero_pts, bonus_2_companeros_pts, bonus_3mas_companeros_pts, bonus_deporte_semana_extra,
              TO_CHAR(fecha_inicio,'YYYY-MM-DD') AS fecha_inicio, TO_CHAR(fecha_fin,'YYYY-MM-DD') AS fecha_fin
       FROM competencias WHERE id=$1`,
      [id]
    );
    const { rows: semanas } = await pool.query(
      `SELECT id, competencia_id, numero_semana,
              TO_CHAR(fecha_inicio, 'YYYY-MM-DD') AS fecha_inicio,
              TO_CHAR(fecha_fin, 'YYYY-MM-DD') AS fecha_fin,
              deporte_semana_nombre, deporte_semana_nombre_2, deporte_semana_ponderador_extra
       FROM competencia_semanas WHERE competencia_id=$1 ORDER BY numero_semana`,
      [id]
    );

    const hoy = hoyChile();
    const semanaActual = semanas.find(s => s.fecha_inicio <= hoy && hoy <= s.fecha_fin);

    res.json({
      ...actualizada,
      semanas,
      semana_actual_id: semanaActual?.id ?? null,
      deporte_semana_actual_nombre: semanaActual?.deporte_semana_nombre ?? null,
      deporte_semana_actual_nombre_2: semanaActual?.deporte_semana_nombre_2 ?? null,
      deporte_semana_actual_ponderador_extra: semanaActual?.deporte_semana_ponderador_extra ?? null,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al actualizar la configuración' });
  }
});

// PUT /competencias/:id/deportes — actualizar ponderadores (admin del grupo)
router.put('/:id/deportes', authMiddleware, async (req, res) => {
  const { id } = req.params;
  const { ponderadores } = req.body;

  try {
    const { rows: [comp] } = await pool.query('SELECT id FROM competencias WHERE id=$1', [id]);
    if (!comp) return res.status(404).json({ error: 'Competencia no encontrada' });
    if (!(await esAdminDeCompetencia(id, req.user.id))) return res.status(403).json({ error: 'Solo un admin puede modificar ponderadores' });

    for (const { deporte_nombre, ponderador } of ponderadores) {
      await pool.query(
        `INSERT INTO competencia_deportes (competencia_id, deporte_nombre, ponderador)
         VALUES ($1,$2,$3) ON CONFLICT (competencia_id, deporte_nombre) DO UPDATE SET ponderador=EXCLUDED.ponderador`,
        [id, deporte_nombre, ponderador]
      );
    }
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al actualizar ponderadores' });
  }
});

// GET /competencias/:id/deportes-disponibles — catálogo global + deportes privados creados
// desde esta competencia (nunca deportes privados de OTRA competencia).
router.get('/:id/deportes-disponibles', authMiddleware, async (req, res) => {
  const { id } = req.params;
  try {
    const part = await esParticipanteDeCompetencia(id, req.user.id);
    if (!part) return res.status(403).json({ error: 'No eres participante de esta competencia' });

    const { rows } = await pool.query(
      'SELECT * FROM deportes WHERE competencia_id IS NULL OR competencia_id=$1 ORDER BY nombre',
      [id]
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al obtener los deportes disponibles' });
  }
});

// POST /competencias/:id/deportes — crear un deporte PRIVADO de esta competencia: no aparece en
// el catálogo global (GET /actividades/deportes) ni en ninguna otra competencia.
router.post('/:id/deportes', authMiddleware, async (req, res) => {
  const { id } = req.params;
  const { nombre, icono, ponderador } = req.body;

  try {
    const { rows: [comp] } = await pool.query('SELECT id FROM competencias WHERE id=$1', [id]);
    if (!comp) return res.status(404).json({ error: 'Competencia no encontrada' });
    if (!(await esAdminDeCompetencia(id, req.user.id))) return res.status(403).json({ error: 'Solo un admin puede agregar deportes' });

    const nombreLimpio = nombre?.trim();
    if (!nombreLimpio) return res.status(400).json({ error: 'El nombre es obligatorio' });
    const iconoFinal = icono?.trim() || '🏅';
    const pond = parseFloat(ponderador) || 1.0;

    const { rows: [existente] } = await pool.query(
      `SELECT id FROM deportes WHERE LOWER(nombre)=LOWER($1) AND (competencia_id IS NULL OR competencia_id=$2)`,
      [nombreLimpio, id]
    );
    if (existente) return res.status(400).json({ error: 'Ya existe un deporte con ese nombre en esta competencia' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: [deporte] } = await client.query(
        `INSERT INTO deportes (nombre, icono, ponderador_default, competencia_id)
         VALUES ($1,$2,$3,$4) RETURNING *`,
        [nombreLimpio, iconoFinal, pond, id]
      );
      await client.query(
        `INSERT INTO competencia_deportes (competencia_id, deporte_nombre, ponderador)
         VALUES ($1,$2,$3) ON CONFLICT (competencia_id, deporte_nombre) DO UPDATE SET ponderador=EXCLUDED.ponderador`,
        [id, nombreLimpio, pond]
      );
      await client.query('COMMIT');
      res.status(201).json(deporte);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al crear el deporte' });
  }
});

// DELETE /competencias/:id/deportes/:nombre — quitar un deporte SOLO de esta competencia. Si el
// deporte es privado de esta competencia (fue creado desde aquí), se borra por completo; si es del
// catálogo global o privado de otra competencia, solo se quita el override en competencia_deportes
// (el deporte sigue existiendo donde corresponda).
router.delete('/:id/deportes/:nombre', authMiddleware, async (req, res) => {
  const { id, nombre } = req.params;

  try {
    const { rows: [comp] } = await pool.query('SELECT id FROM competencias WHERE id=$1', [id]);
    if (!comp) return res.status(404).json({ error: 'Competencia no encontrada' });
    if (!(await esAdminDeCompetencia(id, req.user.id))) return res.status(403).json({ error: 'Solo un admin puede modificar ponderadores' });

    await pool.query('DELETE FROM deportes WHERE nombre=$1 AND competencia_id=$2', [nombre, id]);
    await pool.query(
      'DELETE FROM competencia_deportes WHERE competencia_id=$1 AND deporte_nombre=$2',
      [id, nombre]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al quitar el deporte de la competencia' });
  }
});

// ── SEMANAS: CHALLENGES Y DEPORTE DE LA SEMANA ──────────────────────────────

// PUT /competencias/:id/semanas — editar los dos deportes de la semana 1 (admin del grupo)
router.put('/:id/semanas', authMiddleware, async (req, res) => {
  const { id } = req.params;
  const { semanas } = req.body; // [{ id, deporte_semana_nombre, deporte_semana_nombre_2, deporte_semana_ponderador_extra }]

  try {
    const { rows: [comp] } = await pool.query('SELECT id FROM competencias WHERE id=$1', [id]);
    if (!comp) return res.status(404).json({ error: 'Competencia no encontrada' });
    if (!(await esAdminDeCompetencia(id, req.user.id))) return res.status(403).json({ error: 'Solo un admin puede editar las semanas' });

    if (!Array.isArray(semanas)) return res.status(400).json({ error: 'semanas debe ser un array' });

    for (const s of semanas) {
      if (s.id == null) continue;
      // El deporte de cada semana se decide por votación (de la semana 2 en adelante), pero el
      // admin puede sobreescribirlo a mano para cualquier semana — pasada, actual o futura.
      const { rows: [semana] } = await pool.query(
        `SELECT 1 FROM competencia_semanas WHERE id=$1 AND competencia_id=$2`,
        [parseInt(s.id), id]
      );
      if (!semana) continue;
      await pool.query(
        `UPDATE competencia_semanas
         SET deporte_semana_nombre=$1, deporte_semana_nombre_2=$2, deporte_semana_ponderador_extra=$3, updated_at=NOW()
         WHERE id=$4 AND competencia_id=$5`,
        [
          s.deporte_semana_nombre || null,
          s.deporte_semana_nombre_2 || null,
          s.deporte_semana_ponderador_extra != null && s.deporte_semana_ponderador_extra !== '' ? parseFloat(s.deporte_semana_ponderador_extra) : null,
          parseInt(s.id), id,
        ]
      );
    }

    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al actualizar semanas' });
  }
});

// Ponderador vigente de un deporte en una competencia: el override de competencia_deportes si
// existe, si no el ponderador_default del catálogo general.
async function ponderadorVigente(competenciaId, deporteNombre) {
  const { rows: [r] } = await pool.query(
    `SELECT COALESCE(
       (SELECT cd.ponderador FROM competencia_deportes cd WHERE cd.competencia_id=$1 AND cd.deporte_nombre=$2),
       (SELECT d.ponderador_default FROM deportes d WHERE d.nombre=$2 AND (d.competencia_id IS NULL OR d.competencia_id=$1))
     ) AS ponderador`,
    [competenciaId, deporteNombre]
  );
  return r?.ponderador != null ? parseFloat(r.ponderador) : null;
}

// Categoría de un deporte: "extremo" (ponderador > 1) o "tranquilo" (ponderador <= 1).
function categoriaDePonderador(ponderador) {
  return ponderador > 1 ? 'extremo' : 'tranquilo';
}

// GET /competencias/:id/semanas/:semanaId/votacion?categoria=tranquilo|extremo — estado de la
// votación de una de las dos categorías de deporte de la semana.
router.get('/:id/semanas/:semanaId/votacion', authMiddleware, async (req, res) => {
  const { id, semanaId } = req.params;
  const categoria = req.query.categoria === 'extremo' ? 'extremo' : 'tranquilo';
  const columnaGanador = categoria === 'extremo' ? 'deporte_semana_nombre_2' : 'deporte_semana_nombre';
  try {
    if (!(await esParticipanteDeCompetencia(id, req.user.id))) return res.status(403).json({ error: 'No eres participante de esta competencia' });

    const { rows: [semana] } = await pool.query(
      `SELECT id, numero_semana, deporte_semana_nombre, deporte_semana_nombre_2,
              TO_CHAR(fecha_inicio,'YYYY-MM-DD') AS fecha_inicio, TO_CHAR(fecha_fin,'YYYY-MM-DD') AS fecha_fin
       FROM competencia_semanas WHERE id=$1 AND competencia_id=$2`,
      [semanaId, id]
    );
    if (!semana) return res.status(404).json({ error: 'Semana no encontrada' });
    if (semana.numero_semana === 1) return res.status(400).json({ error: 'La semana 1 la define el creador, no se vota' });

    const { rows: [anterior] } = await pool.query(
      `SELECT TO_CHAR(fecha_fin,'YYYY-MM-DD') AS fecha_fin
       FROM competencia_semanas WHERE competencia_id=$1 AND numero_semana=$2`,
      [id, semana.numero_semana - 1]
    );
    const hoy = hoyChile();
    const ganadorActual = semana[columnaGanador];
    const cerrada = !!ganadorActual || (anterior && hoy > anterior.fecha_fin);

    // Deportes ya usados como ganador en CUALQUIER semana de esta competencia, en CUALQUIER
    // categoría (un deporte no se repite de una semana a otra, sin importar en qué categoría ganó).
    const { rows: usados } = await pool.query(
      `SELECT DISTINCT nombre FROM (
         SELECT deporte_semana_nombre AS nombre FROM competencia_semanas WHERE competencia_id=$1 AND id != $2
         UNION
         SELECT deporte_semana_nombre_2 AS nombre FROM competencia_semanas WHERE competencia_id=$1 AND id != $2
       ) t WHERE nombre IS NOT NULL`,
      [id, semanaId]
    );
    const nombresUsados = new Set(usados.map(u => u.nombre));

    const { rows: deportesRaw } = await pool.query(
      `SELECT d.id, d.nombre, d.icono,
              COALESCE(
                (SELECT cd.ponderador FROM competencia_deportes cd WHERE cd.competencia_id=$2 AND cd.deporte_nombre=d.nombre),
                d.ponderador_default
              ) AS ponderador,
              (SELECT COUNT(*) FROM votos_deporte_semana v WHERE v.competencia_semana_id=$1 AND v.deporte_id=d.id AND v.categoria=$3)::int AS votos,
              COALESCE((
                SELECT json_agg(COALESCE(u.apodo, u.nombre) ORDER BY COALESCE(u.apodo, u.nombre))
                FROM votos_deporte_semana v JOIN users u ON u.id = v.user_id
                WHERE v.competencia_semana_id=$1 AND v.deporte_id=d.id AND v.categoria=$3
              ), '[]') AS votantes
       FROM deportes d
       WHERE (d.competencia_id IS NULL OR d.competencia_id=$2)
         AND (CASE WHEN COALESCE(
                (SELECT cd.ponderador FROM competencia_deportes cd WHERE cd.competencia_id=$2 AND cd.deporte_nombre=d.nombre),
                d.ponderador_default
              ) > 1 THEN 'extremo' ELSE 'tranquilo' END) = $3
       ORDER BY d.nombre`,
      [semanaId, id, categoria]
    );
    // Los deportes ya usados en otra semana se sacan de la lista — no tiene sentido volver a votar
    // por un deporte que ya fue el de la semana antes. Si ya se usaron TODOS los de esta categoría
    // (no queda ninguno nuevo), se reabre la lista completa para que la votación pueda seguir.
    const disponibles = deportesRaw.filter(d => !nombresUsados.has(d.nombre));
    let deportes = (disponibles.length ? disponibles : deportesRaw).map(d => ({ ...d, ya_usado: false }));

    const { rows: [miVoto] } = await pool.query(
      'SELECT deporte_id FROM votos_deporte_semana WHERE competencia_semana_id=$1 AND user_id=$2 AND categoria=$3',
      [semanaId, req.user.id, categoria]
    );

    let ganadorDeporteId = null;
    if (ganadorActual) {
      ganadorDeporteId = deportesRaw.find(d => d.nombre === ganadorActual)?.id ?? null;
    }

    res.json({
      categoria,
      deportes,
      mi_voto_deporte_id: miVoto?.deporte_id ?? null,
      cerrada,
      ganador_deporte_id: ganadorDeporteId,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al obtener la votación' });
  }
});

// POST /competencias/:id/semanas/:semanaId/votar — votar (o cambiar voto) por el deporte de una
// semana futura, dentro de la categoría a la que pertenece el deporte elegido (se infiere del
// ponderador del deporte, no se recibe del cliente, para que no se pueda votar "trucho").
router.post('/:id/semanas/:semanaId/votar', authMiddleware, async (req, res) => {
  const { id, semanaId } = req.params;
  const { deporte_id } = req.body;

  try {
    if (!(await esParticipanteDeCompetencia(id, req.user.id))) return res.status(403).json({ error: 'No eres participante de esta competencia' });
    if (!deporte_id) return res.status(400).json({ error: 'deporte_id es obligatorio' });

    const { rows: [semana] } = await pool.query(
      `SELECT id, numero_semana, deporte_semana_nombre, deporte_semana_nombre_2,
              TO_CHAR(fecha_inicio,'YYYY-MM-DD') AS fecha_inicio, TO_CHAR(fecha_fin,'YYYY-MM-DD') AS fecha_fin
       FROM competencia_semanas WHERE id=$1 AND competencia_id=$2`,
      [semanaId, id]
    );
    if (!semana) return res.status(404).json({ error: 'Semana no encontrada' });
    if (semana.numero_semana === 1) return res.status(400).json({ error: 'La semana 1 la define el creador, no se vota' });

    const { rows: [anterior] } = await pool.query(
      `SELECT TO_CHAR(fecha_fin,'YYYY-MM-DD') AS fecha_fin
       FROM competencia_semanas WHERE competencia_id=$1 AND numero_semana=$2`,
      [id, semana.numero_semana - 1]
    );
    const hoy = hoyChile();
    if (anterior && hoy > anterior.fecha_fin) return res.status(400).json({ error: 'La votación de esta semana ya cerró' });

    const { rows: [deporte] } = await pool.query(
      'SELECT id, nombre FROM deportes WHERE id=$1 AND (competencia_id IS NULL OR competencia_id=$2)',
      [deporte_id, id]
    );
    if (!deporte) return res.status(404).json({ error: 'Deporte no encontrado' });

    const ponderador = await ponderadorVigente(id, deporte.nombre);
    const categoria = categoriaDePonderador(ponderador ?? 1);
    const columnaGanador = categoria === 'extremo' ? 'deporte_semana_nombre_2' : 'deporte_semana_nombre';
    if (semana[columnaGanador]) return res.status(400).json({ error: 'La votación de esta categoría ya cerró' });

    // No se puede votar por un deporte ya usado como ganador en otra semana de esta competencia —
    // salvo que esa categoría ya se haya agotado por completo (ver misma lógica en GET votacion).
    const { rows: usados } = await pool.query(
      `SELECT DISTINCT nombre FROM (
         SELECT deporte_semana_nombre AS nombre FROM competencia_semanas WHERE competencia_id=$1 AND id != $2
         UNION
         SELECT deporte_semana_nombre_2 AS nombre FROM competencia_semanas WHERE competencia_id=$1 AND id != $2
       ) t WHERE nombre IS NOT NULL`,
      [id, semanaId]
    );
    const nombresUsados = new Set(usados.map(u => u.nombre));
    if (nombresUsados.has(deporte.nombre)) {
      const { rows: todosDeCategoria } = await pool.query(
        `SELECT d.nombre FROM deportes d
         WHERE (d.competencia_id IS NULL OR d.competencia_id=$1::int)
           AND (CASE WHEN COALESCE(
                  (SELECT cd.ponderador FROM competencia_deportes cd WHERE cd.competencia_id=$1::int AND cd.deporte_nombre=d.nombre),
                  d.ponderador_default
                ) > 1 THEN 'extremo' ELSE 'tranquilo' END) = $2`,
        [id, categoria]
      );
      const categoriaAgotada = todosDeCategoria.every(d => nombresUsados.has(d.nombre));
      if (!categoriaAgotada) return res.status(400).json({ error: 'Ese deporte ya fue elegido en otra semana' });
    }

    await pool.query(
      `INSERT INTO votos_deporte_semana (competencia_semana_id, user_id, deporte_id, categoria)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (competencia_semana_id, user_id, categoria) DO UPDATE SET deporte_id=$3, created_at=NOW()`,
      [semanaId, req.user.id, deporte_id, categoria]
    );

    res.json({ ok: true, categoria });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al votar' });
  }
});

// ── CHALLENGES ───────────────────────────────────────────────────────────────

// POST /competencias/:id/challenges — agregar un challenge nuevo (admin del grupo), en cualquier momento
router.post('/:id/challenges', authMiddleware, async (req, res) => {
  const { id } = req.params;
  const { texto, puntos, fecha_inicio, fecha_fin } = req.body;

  if (!texto?.trim()) return res.status(400).json({ error: 'El texto del challenge es obligatorio' });
  if ((fecha_inicio && !fecha_fin) || (!fecha_inicio && fecha_fin))
    return res.status(400).json({ error: 'Definí fecha de inicio y fin, o ninguna de las dos (siempre vigente)' });
  if (fecha_inicio && fecha_fin && fecha_fin < fecha_inicio)
    return res.status(400).json({ error: 'La fecha de fin no puede ser anterior a la de inicio' });

  try {
    const { rows: [comp] } = await pool.query('SELECT id FROM competencias WHERE id=$1', [id]);
    if (!comp) return res.status(404).json({ error: 'Competencia no encontrada' });
    if (!(await esAdminDeCompetencia(id, req.user.id))) return res.status(403).json({ error: 'Solo un admin puede agregar challenges' });

    const { rows: [challenge] } = await pool.query(
      `INSERT INTO challenges (competencia_id, texto, puntos, fecha_inicio, fecha_fin)
       VALUES ($1,$2,$3,$4,$5)
       RETURNING id, competencia_id, texto, puntos, TO_CHAR(fecha_inicio,'YYYY-MM-DD') AS fecha_inicio,
                 TO_CHAR(fecha_fin,'YYYY-MM-DD') AS fecha_fin, created_at, updated_at`,
      [id, texto.trim(), parseFloat(puntos) || 0, fecha_inicio || null, fecha_fin || null]
    );

    res.status(201).json({ ...challenge, completado: false });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al agregar el challenge' });
  }
});

// PUT /competencias/:id/challenges/:challengeId — editar un challenge (admin del grupo)
router.put('/:id/challenges/:challengeId', authMiddleware, async (req, res) => {
  const { id, challengeId } = req.params;
  const { texto, puntos, fecha_inicio, fecha_fin } = req.body;

  if (!texto?.trim()) return res.status(400).json({ error: 'El texto del challenge es obligatorio' });
  if ((fecha_inicio && !fecha_fin) || (!fecha_inicio && fecha_fin))
    return res.status(400).json({ error: 'Definí fecha de inicio y fin, o ninguna de las dos (siempre vigente)' });
  if (fecha_inicio && fecha_fin && fecha_fin < fecha_inicio)
    return res.status(400).json({ error: 'La fecha de fin no puede ser anterior a la de inicio' });

  try {
    const { rows: [comp] } = await pool.query('SELECT id FROM competencias WHERE id=$1', [id]);
    if (!comp) return res.status(404).json({ error: 'Competencia no encontrada' });
    if (!(await esAdminDeCompetencia(id, req.user.id))) return res.status(403).json({ error: 'Solo un admin puede editar challenges' });

    const { rows: [challenge] } = await pool.query(
      `UPDATE challenges SET texto=$1, puntos=$2, fecha_inicio=$3, fecha_fin=$4, updated_at=NOW()
       WHERE id=$5 AND competencia_id=$6
       RETURNING id, competencia_id, texto, puntos, TO_CHAR(fecha_inicio,'YYYY-MM-DD') AS fecha_inicio,
                 TO_CHAR(fecha_fin,'YYYY-MM-DD') AS fecha_fin, created_at, updated_at`,
      [texto.trim(), parseFloat(puntos) || 0, fecha_inicio || null, fecha_fin || null, challengeId, id]
    );
    if (!challenge) return res.status(404).json({ error: 'Challenge no encontrado' });

    res.json(challenge);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al editar el challenge' });
  }
});

// DELETE /competencias/:id/challenges/:challengeId — eliminar un challenge (admin del grupo)
router.delete('/:id/challenges/:challengeId', authMiddleware, async (req, res) => {
  const { id, challengeId } = req.params;
  try {
    const { rows: [comp] } = await pool.query('SELECT id FROM competencias WHERE id=$1', [id]);
    if (!comp) return res.status(404).json({ error: 'Competencia no encontrada' });
    if (!(await esAdminDeCompetencia(id, req.user.id))) return res.status(403).json({ error: 'Solo un admin puede eliminar challenges' });

    await pool.query('DELETE FROM challenges WHERE id=$1 AND competencia_id=$2', [challengeId, id]);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al eliminar el challenge' });
  }
});

// POST /competencias/:id/challenges/:challengeId/completar — marcar un challenge como completado
router.post('/:id/challenges/:challengeId/completar', authMiddleware, async (req, res) => {
  const { id, challengeId } = req.params;

  try {
    if (!(await esParticipanteDeCompetencia(id, req.user.id))) return res.status(403).json({ error: 'No eres participante de esta competencia' });

    const { rows: [challenge] } = await pool.query(
      `SELECT ch.id, TO_CHAR(s.fecha_inicio,'YYYY-MM-DD') AS fecha_inicio, TO_CHAR(s.fecha_fin,'YYYY-MM-DD') AS fecha_fin
       FROM challenges ch LEFT JOIN competencia_semanas s ON s.id = ch.semana_id
       WHERE ch.id=$1 AND ch.competencia_id=$2`,
      [challengeId, id]
    );
    if (!challenge) return res.status(404).json({ error: 'Challenge no encontrado' });

    // Si el challenge está atado a una semana, solo se puede completar dentro de su rango.
    // Si no tiene semana asociada (challenge libre), está siempre disponible.
    if (challenge.fecha_inicio && challenge.fecha_fin) {
      const hoy = hoyChile();
      if (hoy < challenge.fecha_inicio || hoy > challenge.fecha_fin)
        return res.status(400).json({ error: 'Este challenge no está disponible esta semana' });
    }

    const { rows } = await pool.query(
      `INSERT INTO challenge_completados (challenge_id, user_id) VALUES ($1,$2)
       ON CONFLICT (challenge_id, user_id) DO NOTHING RETURNING *`,
      [challengeId, req.user.id]
    );

    if (!rows.length) return res.json({ ya_completado: true });
    res.status(201).json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al completar el challenge' });
  }
});

// DELETE /competencias/:id/challenges/:challengeId/completar — desmarcar un challenge (deshacer)
router.delete('/:id/challenges/:challengeId/completar', authMiddleware, async (req, res) => {
  const { id, challengeId } = req.params;

  try {
    if (!(await esParticipanteDeCompetencia(id, req.user.id))) return res.status(403).json({ error: 'No eres participante de esta competencia' });

    await pool.query(
      `DELETE FROM challenge_completados WHERE challenge_id=$1 AND user_id=$2`,
      [challengeId, req.user.id]
    );

    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al desmarcar el challenge' });
  }
});

// GET /competencias/:id/challenges/:challengeId/completados — quién completó este challenge
router.get('/:id/challenges/:challengeId/completados', authMiddleware, async (req, res) => {
  const { id, challengeId } = req.params;
  try {
    if (!(await esParticipanteDeCompetencia(id, req.user.id))) return res.status(403).json({ error: 'No eres participante de esta competencia' });

    const { rows } = await pool.query(
      `SELECT u.id AS user_id, u.nombre, COALESCE(u.apodo, u.nombre) AS nombre_display, u.foto_perfil_url, cc.completed_at
       FROM challenge_completados cc
       JOIN users u ON u.id = cc.user_id
       JOIN challenges ch ON ch.id = cc.challenge_id
       WHERE cc.challenge_id=$1 AND ch.competencia_id=$2
       ORDER BY cc.completed_at ASC`,
      [challengeId, id]
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al obtener completados' });
  }
});

// GET /competencias/:id/challenges-completados — todos los challenges de la competencia, cada uno
// con la lista de quién lo completó y cuándo. Para la vista de "lista completa" del historial —
// a diferencia de GET /:id/challenges/:challengeId/completados (uno por uno), trae todo junto.
router.get('/:id/challenges-completados', authMiddleware, async (req, res) => {
  const { id } = req.params;
  try {
    if (!(await esParticipanteDeCompetencia(id, req.user.id))) return res.status(403).json({ error: 'No eres participante de esta competencia' });

    const { rows: challenges } = await pool.query(
      `SELECT id, texto, puntos, TO_CHAR(fecha_inicio,'YYYY-MM-DD') AS fecha_inicio, TO_CHAR(fecha_fin,'YYYY-MM-DD') AS fecha_fin
       FROM challenges WHERE competencia_id=$1 ORDER BY created_at ASC`,
      [id]
    );
    const { rows: completados } = await pool.query(
      `SELECT cc.challenge_id, u.id AS user_id, COALESCE(u.apodo, u.nombre) AS nombre_display, u.foto_perfil_url,
              TO_CHAR(cc.completed_at, 'YYYY-MM-DD') AS fecha, cc.completed_at
       FROM challenge_completados cc
       JOIN users u ON u.id = cc.user_id
       JOIN challenges ch ON ch.id = cc.challenge_id
       WHERE ch.competencia_id=$1
       ORDER BY cc.completed_at ASC`,
      [id]
    );

    const porChallenge = new Map(challenges.map(c => [c.id, { ...c, completados: [] }]));
    completados.forEach(c => { porChallenge.get(c.challenge_id)?.completados.push(c); });

    res.json([...porChallenge.values()]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al obtener challenges completados' });
  }
});

// GET /competencias/:id/ranking — ranking individual de la competencia
// Solo cuentan actividades vinculadas a esta competencia (no todas las del usuario).
router.get('/:id/ranking', authMiddleware, async (req, res) => {
  const { id } = req.params;
  const { mes } = req.query; // YYYY-MM opcional

  try {
    if (!(await esParticipanteDeCompetencia(id, req.user.id))) return res.status(403).json({ error: 'No eres participante de esta competencia' });

    const { rows: participantes } = await pool.query(
      `SELECT u.id, u.nombre, u.apellido, u.apodo, COALESCE(u.apodo, u.nombre) AS nombre_display,
              u.foto_perfil_url, gp.equipo_id
       FROM competencias c
       JOIN grupo_participantes gp ON gp.grupo_id = c.grupo_id
       JOIN users u ON u.id = gp.user_id
       WHERE c.id = $1`,
      [id]
    );

    const puntosMap = await getPuntosPorPersona(parseInt(id), mes || null);

    // Challenges completados por persona — no filtra por mes (igual criterio que challenge_pts en
    // competenciaScoring: un challenge completado cuenta para el total general de la competencia).
    const { rows: totalChallenges } = await pool.query(
      `SELECT COUNT(*)::int AS total FROM challenges WHERE competencia_id=$1`,
      [id]
    );
    const { rows: completadosRows } = await pool.query(
      `SELECT cc.user_id, COUNT(*)::int AS completados
       FROM challenge_completados cc
       JOIN challenges ch ON ch.id = cc.challenge_id
       WHERE ch.competencia_id=$1
       GROUP BY cc.user_id`,
      [id]
    );
    const completadosMap = new Map(completadosRows.map(r => [r.user_id, r.completados]));
    const totalChallengesComp = totalChallenges[0]?.total ?? 0;

    const rows = participantes.map(p => {
      const calc = puntosMap.get(p.id) ?? { actividades: 0, minutos: 0, puntos: 0, puntos_deporte: 0, puntos_bonus: 0, puntos_challenge: 0 };
      return {
        ...p, actividades: calc.actividades, minutos: calc.minutos, puntos: calc.puntos,
        puntos_deporte: calc.puntos_deporte, puntos_bonus: calc.puntos_bonus, puntos_challenge: calc.puntos_challenge,
        challenges_completados: completadosMap.get(p.id) ?? 0,
        challenges_total: totalChallengesComp,
      };
    }).sort((a, b) => b.puntos - a.puntos || b.minutos - a.minutos);

    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al calcular ranking' });
  }
});

// GET /competencias/:id/companeros — solo admin: ranking de quién hizo más actividades
// acompañado (SUM de actividades.cantidad_companeros dentro de esta competencia). Recordar que
// cantidad_companeros es solo un conteo autodeclarado (0/1/2/3+), no identifica a los compañeros.
router.get('/:id/companeros', authMiddleware, async (req, res) => {
  const { id } = req.params;
  const { mes, desde, hasta } = req.query; // mes: YYYY-MM opcional; desde/hasta: YYYY-MM-DD opcionales (rango de una semana)

  try {
    if (!(await esAdminDeCompetencia(id, req.user.id))) return res.status(403).json({ error: 'Solo un admin puede ver esta estadística' });

    const params = [id];
    let rangoFilter = '';
    if (desde && hasta && /^\d{4}-\d{2}-\d{2}$/.test(desde) && /^\d{4}-\d{2}-\d{2}$/.test(hasta)) {
      params.push(desde, hasta);
      rangoFilter = `AND a.fecha BETWEEN $${params.length - 1} AND $${params.length}`;
    } else if (mes && /^\d{4}-\d{2}$/.test(mes)) {
      params.push(mes);
      rangoFilter = `AND TO_CHAR(a.fecha, 'YYYY-MM') = $${params.length}`;
    }

    const { rows } = await pool.query(
      `SELECT u.id, u.nombre, u.apellido, u.apodo, COALESCE(u.apodo, u.nombre) AS nombre_display, u.foto_perfil_url,
              SUM(a.cantidad_companeros)::int AS total_companeros,
              COUNT(*) FILTER (WHERE a.cantidad_companeros > 0)::int AS actividades_con_companeros
       FROM actividades a
       JOIN users u ON u.id = a.user_id
       JOIN competencias c ON c.id = $1
       WHERE EXISTS (SELECT 1 FROM grupo_participantes gp WHERE gp.grupo_id = c.grupo_id AND gp.user_id = a.user_id)
         AND (c.fecha_inicio IS NULL OR c.fecha_fin IS NULL OR a.fecha BETWEEN c.fecha_inicio AND c.fecha_fin)
         ${rangoFilter}
       GROUP BY u.id, nombre_display
       HAVING SUM(a.cantidad_companeros) > 0
       ORDER BY total_companeros DESC, actividades_con_companeros DESC`,
      params
    );

    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al calcular el ranking de compañeros' });
  }
});

// GET /competencias/:id/ranking-equipos — ranking de equipos (suma de puntos de sus miembros)
router.get('/:id/ranking-equipos', authMiddleware, async (req, res) => {
  const { id } = req.params;
  const { mes } = req.query; // YYYY-MM opcional

  try {
    if (!(await esParticipanteDeCompetencia(id, req.user.id))) return res.status(403).json({ error: 'No eres participante de esta competencia' });

    const { rows: [comp] } = await pool.query('SELECT grupo_id FROM competencias WHERE id=$1', [id]);

    const { rows: equipos } = await pool.query(
      'SELECT id, nombre, color FROM equipos WHERE grupo_id=$1',
      [comp.grupo_id]
    );
    const { rows: participantes } = await pool.query(
      'SELECT user_id, equipo_id FROM grupo_participantes WHERE grupo_id=$1 AND equipo_id IS NOT NULL',
      [comp.grupo_id]
    );

    const puntosMap = await getPuntosPorPersona(parseInt(id), mes || null);

    const rows = equipos.map(e => {
      const miembros = participantes.filter(p => p.equipo_id === e.id);
      const puntos = miembros.reduce((s, m) => s + (puntosMap.get(m.user_id)?.puntos ?? 0), 0);
      return { ...e, puntos, integrantes: miembros.length };
    }).sort((a, b) => b.puntos - a.puntos);

    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al calcular ranking de equipos' });
  }
});

// GET /competencias/:id/meses — meses con actividad en la competencia
router.get('/:id/meses', authMiddleware, async (req, res) => {
  const { id } = req.params;
  try {
    const { rows } = await pool.query(
      `SELECT DISTINCT TO_CHAR(a.fecha,'YYYY-MM') AS mes
       FROM actividades a
       JOIN competencias c ON c.id = $1
       WHERE EXISTS (SELECT 1 FROM grupo_participantes gp WHERE gp.grupo_id = c.grupo_id AND gp.user_id = a.user_id)
         AND (c.fecha_inicio IS NULL OR c.fecha_fin IS NULL OR a.fecha BETWEEN c.fecha_inicio AND c.fecha_fin)
       ORDER BY mes DESC`,
      [id]
    );
    res.json(rows.map(r => r.mes));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al obtener meses' });
  }
});

// GET /competencias/:id/actividades — actividades registradas EN esta competencia (para gráficos/feed)
router.get('/:id/actividades', authMiddleware, async (req, res) => {
  const { id } = req.params;
  const { mes } = req.query; // YYYY-MM opcional
  try {
    if (!(await esParticipanteDeCompetencia(id, req.user.id))) return res.status(403).json({ error: 'No eres participante de esta competencia' });

    // Ponderadores y deporte-de-la-semana de la competencia
    const { rows: ponders } = await pool.query(
      'SELECT deporte_nombre, ponderador FROM competencia_deportes WHERE competencia_id=$1',
      [id]
    );
    const pondMap = {};
    ponders.forEach(p => { pondMap[p.deporte_nombre] = parseFloat(p.ponderador); });

    const { rows: semanas } = await pool.query(
      `SELECT TO_CHAR(fecha_inicio,'YYYY-MM-DD') AS fecha_inicio, TO_CHAR(fecha_fin,'YYYY-MM-DD') AS fecha_fin,
              deporte_semana_nombre, deporte_semana_nombre_2, deporte_semana_ponderador_extra
       FROM competencia_semanas WHERE competencia_id=$1 AND (deporte_semana_nombre IS NOT NULL OR deporte_semana_nombre_2 IS NOT NULL)`,
      [id]
    );

    const mesFilter = mes ? `AND TO_CHAR(a.fecha,'YYYY-MM') = $2` : '';
    const params = mes ? [id, mes] : [id];

    const { rows } = await pool.query(
      `SELECT a.id, u.id AS user_id, u.nombre, u.apellido, u.apodo,
              COALESCE(u.apodo, u.nombre) AS nombre_display,
              u.foto_perfil_url, a.deporte_nombre, a.minutos,
              a.ponderador AS ponderador_original,
              TO_CHAR(a.fecha, 'YYYY-MM-DD') AS fecha,
              a.notas, a.foto_url, a.created_at, a.cantidad_companeros
       FROM actividades a
       JOIN users u ON u.id = a.user_id
       JOIN competencias c ON c.id = $1
       WHERE EXISTS (SELECT 1 FROM grupo_participantes gp WHERE gp.grupo_id = c.grupo_id AND gp.user_id = a.user_id)
         AND (c.fecha_inicio IS NULL OR c.fecha_fin IS NULL OR a.fecha BETWEEN c.fecha_inicio AND c.fecha_fin) ${mesFilter}
       ORDER BY a.fecha ASC, a.created_at ASC`,
      params
    );

    // Aplicar ponderador de la competencia + extra aditivo de deporte-de-la-semana si corresponde
    // (deporte_semana_ponderador_extra es un delta, ej. "+0.2" = 20% extra, no un multiplicador total).
    const actividades = rows.map(r => {
      const pondBase = pondMap[r.deporte_nombre] ?? parseFloat(r.ponderador_original);
      const semanaExtra = semanas.find(s =>
        (s.deporte_semana_nombre === r.deporte_nombre || s.deporte_semana_nombre_2 === r.deporte_nombre)
          && r.fecha >= s.fecha_inicio && r.fecha <= s.fecha_fin
      );
      const factor = 1 + (semanaExtra ? parseFloat(semanaExtra.deporte_semana_ponderador_extra) : 0);
      return { ...r, ponderador: pondBase * factor, puntos: parseFloat(r.minutos) * pondBase * factor };
    });

    res.json(actividades);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al obtener actividades' });
  }
});

module.exports = router;
module.exports.calcularSemanas = calcularSemanas;
