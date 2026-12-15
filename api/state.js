import { db, handler, getUser, canView, requireUser, fullState, dailyBackup, dataVersion, str, attendanceLimitOverridesForUser, attendanceLocksForUser } from '../lib/server.js';
import { applyOps } from '../lib/ops.js';

export default handler(async (req, res, body) => {
  const sql = db();
  const me = requireUser(await getUser(req));
  if (req.method === 'GET') {
    if (!canView(me)) return {
      classes: [], students: [], records: [],
      limitOverrides: await attendanceLimitOverridesForUser(sql, me),
      attendanceLocks: await attendanceLocksForUser(sql, me),
    };
    /* Atsarginė kopija (jei cron jos dar nepadarė) vykdoma lygiagrečiai ir nebestabdo atsakymo. */
    const backupP = me.classIds === null
      ? dailyBackup(sql).catch((e) => console.error('backup', e))
      : Promise.resolve();
    /* Versija skaičiuojama PRIEŠ duomenis, todėl ji niekada nebūna „naujesnė“ už grąžintus duomenis.
       Į ją įtraukiami ir vartotojo komitetai, kad pasikeitus prieigai duomenys būtų perkrauti. */
    const scope = me.classIds === null ? '*' : me.classIds.slice().sort().join(',');
    const v = (await dataVersion(sql)) + ':' + scope;
    const known = String((req.query && req.query.v) || '');
    const overridesP = attendanceLimitOverridesForUser(sql, me);
    const locksP = attendanceLocksForUser(sql, me);
    if (known && known === v) {
      const [limitOverrides, attendanceLocks] = await Promise.all([overridesP, locksP]);
      await backupP;
      return { same: true, v, limitOverrides, attendanceLocks };
    }
    const [limitOverrides, attendanceLocks, st, photoRows] = await Promise.all([overridesP, locksP, fullState(sql, me.classIds), sql`SELECT p.student_id AS id, extract(epoch FROM p.updated_at)::bigint AS t FROM student_photos p
      WHERE ${me.classIds}::text[] IS NULL OR EXISTS (SELECT 1 FROM student_classes sc WHERE sc.student_id = p.student_id AND sc.class_id = ANY(${me.classIds}::text[]))`, backupP]);
    return { ...st, photos: Object.fromEntries(photoRows.map((r) => [r.id, Number(r.t)])), limitOverrides, attendanceLocks, v };
  }
  /* Pakeitimai: kliento siunčiamas skirtumas nuo paskutinės serverio būsenos. Leidimai tikrinami ir LOG įrašas sukuriamas lib/ops.js. */
  await applyOps(sql, me, body.ops, { tag: str(body.tag, 80) });
  return { ok: true };
});