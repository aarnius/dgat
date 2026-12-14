import {
  db, handler, HttpError, getUser, requireUser, requirePerm, pastActivityEditDays,
  newId, str, logEvent,
} from '../lib/server.js';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const todayLt = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Vilnius' });
const addDays = (iso, n) => {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
};
const validDate = (date) => DATE_RE.test(date) &&
  !Number.isNaN(Date.parse(date + 'T00:00:00Z')) &&
  new Date(Date.parse(date + 'T00:00:00Z')).toISOString().slice(0, 10) === date;

export default handler(async (req, res, body) => {
  const sql = db();
  const me = requireUser(await getUser(req));
  const isSuper = me.roleId === 'superadmin';

  if (req.method === 'GET') {
    requirePerm(me, 'attendance.limit.override');
    const requests = await sql`SELECT o.id, o.class_id AS "classId", c.name AS "className",
        o.day::text AS date, o.reason, o.status, o.requester_id AS "requesterId",
        o.requester_name AS "requesterName", o.created_at AS "createdAt",
        o.decided_by_name AS "decidedByName", o.decided_at AS "decidedAt"
      FROM attendance_limit_overrides o JOIN classes c ON c.id = o.class_id
      WHERE (${isSuper} AND o.status = 'pending') OR o.requester_id = ${me.id}
      ORDER BY CASE WHEN o.status = 'pending' THEN 0 ELSE 1 END, o.created_at DESC
      LIMIT 100`;
    return { requests };
  }

  if (body.action === 'request') {
    requirePerm(me, 'attendance.limit.override');
    const classId = str(body.classId, 40), date = str(body.date, 10);
    const reason = str(body.reason, 1000).trim();
    if (!ID_RE.test(classId) || !validDate(date) || date >= todayLt()) {
      throw new HttpError(400, 'Pasirinkite tinkamą praėjusią dieną ir komitetą.');
    }
    if (reason.length < 5) throw new HttpError(400, 'Nurodykite bent 5 simbolių keitimo priežastį.');
    if (me.classIds !== null && !me.classIds.includes(classId)) throw new HttpError(403, 'Neturite prieigos prie šio komiteto.');
    const [committee] = await sql`SELECT id, name FROM classes WHERE id = ${classId}`;
    if (!committee) throw new HttpError(404, 'Komitetas nerastas.');
    const maxDays = await pastActivityEditDays(sql);
    if (maxDays === null || date >= addDays(todayLt(), -maxDays)) {
      throw new HttpError(400, 'Šiai dienai prašymo nereikia – ji nėra už nustatyto limito.');
    }
    const [existing] = await sql`SELECT status FROM attendance_limit_overrides
      WHERE requester_id = ${me.id} AND class_id = ${classId} AND day = ${date}::date
        AND status IN ('pending', 'approved') LIMIT 1`;
    if (existing?.status === 'approved') throw new HttpError(409, 'Šios dienos išimtis jau patvirtinta.');
    if (existing?.status === 'pending') throw new HttpError(409, 'Šios dienos prašymas jau laukia patvirtinimo.');

    const [inserted] = await sql`INSERT INTO attendance_limit_overrides
      (id, requester_id, requester_name, class_id, day, reason)
      VALUES (${newId('lo')}, ${me.id}, ${me.name}, ${classId}, ${date}::date, ${reason})
      ON CONFLICT (requester_id, class_id, day) WHERE status = 'pending' DO NOTHING
      RETURNING id`;
    if (!inserted) throw new HttpError(409, 'Šios dienos prašymas jau laukia patvirtinimo.');
    await logEvent(sql, me, 'admin', `Prašoma praėjusio lankomumo limito išimties · ${committee.name} · ${date}`, [reason]);
    return { ok: true, status: 'pending' };
  }

  if (body.action === 'decide') {
    if (!isSuper) throw new HttpError(403, 'Prašymus gali spręsti tik superadministratorius.');
    const id = str(body.id, 40), decision = str(body.decision, 10);
    if (!ID_RE.test(id) || !['approve', 'reject'].includes(decision)) throw new HttpError(400, 'Netinkamas sprendimas.');
    const [request] = await sql`SELECT o.id, o.requester_id, o.requester_name, o.day::text AS date,
        o.reason, c.name AS "className"
      FROM attendance_limit_overrides o JOIN classes c ON c.id = o.class_id
      WHERE o.id = ${id} AND o.status = 'pending'`;
    if (!request) throw new HttpError(409, 'Prašymas jau išspręstas arba neberastas.');
    if (request.requester_id === me.id) throw new HttpError(403, 'Negalite patvirtinti savo paties prašymo.');
    const status = decision === 'approve' ? 'approved' : 'rejected';
    const [updated] = await sql`UPDATE attendance_limit_overrides
      SET status = ${status}, decided_by = ${me.id}, decided_by_name = ${me.name}, decided_at = now()
      WHERE id = ${id} AND status = 'pending' RETURNING id`;
    if (!updated) throw new HttpError(409, 'Prašymą tuo metu jau išsprendė kitas superadministratorius.');
    await logEvent(sql, me, 'admin', `${status === 'approved' ? 'Patvirtinta' : 'Atmesta'} praėjusio lankomumo limito išimtis · ${request.className} · ${request.date}`,
      [`Prašytojas: ${request.requester_name}`, request.reason]);
    return { ok: true, status };
  }

  throw new HttpError(400, 'Nežinomas veiksmas.');
});
