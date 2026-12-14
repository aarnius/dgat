import QRCode from 'qrcode';
import { db, handler, HttpError, getUser, requirePerm, studentIdFor, str, featureEnabled, activityExcuseWindowHours, logEvent, makeToken } from '../lib/server.js';

export default handler(async (req, res, body) => {
  const sql = db();
  if (req.query?.route === 'features') {
    const me = await getUser(req);
    if (req.method === 'GET') {
      requirePerm(me, 'features.manage', 'qr.use');
      return {
        qrFastCheck: await featureEnabled(sql, 'qr_fast_check'),
        activityExcuseWindowHours: await activityExcuseWindowHours(sql),
      };
    }
    requirePerm(me, 'features.manage');
    if (body.action === 'set-activity-excuse-window') {
      const hours = body.hours;
      if (!Number.isInteger(hours) || hours < 0 || hours > 168) {
        throw new HttpError(400, 'Terminas turi būti sveikas skaičius nuo 0 iki 168 valandų.');
      }
      await sql`INSERT INTO app_meta (key, val) VALUES ('feature:activity_excuse_window_hours', ${String(hours)})
        ON CONFLICT (key) DO UPDATE SET val = EXCLUDED.val`;
      await logEvent(sql, me, 'admin', `Veiklų pasiteisinimo terminas nustatytas: ${hours} val.`);
      return { activityExcuseWindowHours: hours };
    }
    if (body.action !== 'set' || str(body.feature, 40) !== 'qr_fast_check' || typeof body.enabled !== 'boolean') {
      throw new HttpError(400, 'Netinkamas funkcijos nustatymas.');
    }
    await sql`INSERT INTO app_meta (key, val) VALUES ('feature:qr_fast_check', ${String(body.enabled)})
      ON CONFLICT (key) DO UPDATE SET val = EXCLUDED.val`;
    await logEvent(sql, me, 'admin', `QR Fast Check funkcija ${body.enabled ? 'įjungta' : 'išjungta'}`);
    return { qrFastCheck: body.enabled };
  }

  const type = str(req.query?.type, 20);
  const id = str(req.query?.id, 40);
  if (!type || !id) throw new HttpError(400, 'Nenurodytas QR kodas.');
  if (!await featureEnabled(sql, 'qr_fast_check')) throw new HttpError(403, 'QR Fast Check funkcija šiuo metu išjungta.');
  const base = (process.env.PUBLIC_URL || `https://${req.headers['x-forwarded-host'] || req.headers.host}`).replace(/\/+$/, '');

  let text, actor, summary;
  let details = [];
  if (type === 'session') {
    const me = await getUser(req);
    requirePerm(me, 'activities.mark');
    requirePerm(me, 'qr.use');
    const [s] = await sql`SELECT ses.id, ses.d, a.class_id AS cid, a.name AS activity, c.name AS committee
      FROM activity_sessions ses JOIN activities a ON a.id = ses.activity_id
      JOIN classes c ON c.id = a.class_id WHERE ses.id = ${id}`;
    if (!s) throw new HttpError(404, 'Užsiėmimas nerastas.');
    if (me.perms !== '*' && me.perms.includes('classes.all') === false &&
        (!Array.isArray(me.classIds) || !me.classIds.includes(s.cid))) {
      throw new HttpError(403, 'Neturite prieigos prie šio komiteto.');
    }
    const token = makeToken({ p: 'attendance-qr', t: 'session', i: id }, 40000);
    text = `${base}/mano?check=${encodeURIComponent(id)}&token=${encodeURIComponent(token)}`;
    actor = me;
    summary = 'Sugeneruotas veiklos QR kodas';
    details = [`Veikla: ${s.activity}`, `Komitetas: ${s.committee}`, `Data: ${s.d}`];
  } else if (type === 'day') {
    const me = await getUser(req);
    requirePerm(me, 'attendance.mark');
    requirePerm(me, 'qr.use');
    const date = str(req.query?.date, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date + 'T00:00:00Z')) ||
        new Date(date + 'T00:00:00Z').toISOString().slice(0, 10) !== date) {
      throw new HttpError(400, 'Netinkama lankomumo data.');
    }
    const [{ d: today }] = await sql`SELECT (now() AT TIME ZONE 'Europe/Vilnius')::date::text AS d`;
    if (date !== today) throw new HttpError(400, 'Dienos QR kodą galima naudoti tik šiandien.');
    const [c] = await sql`SELECT id, name FROM classes WHERE id = ${id}`;
    if (!c) throw new HttpError(404, 'Komitetas nerastas.');
    if (me.classIds !== null && (!Array.isArray(me.classIds) || !me.classIds.includes(id))) {
      throw new HttpError(403, 'Neturite prieigos prie šio komiteto.');
    }
    const token = makeToken({ p: 'attendance-qr', t: 'day', i: id, d: date }, 40000);
    text = `${base}/mano?daycheck=${encodeURIComponent(id)}&date=${encodeURIComponent(date)}&token=${encodeURIComponent(token)}`;
    actor = me;
    summary = 'Sugeneruotas dienos lankomumo QR kodas';
    details = [`Komitetas: ${c.name}`, `Data: ${date}`];
  } else if (type === 'student') {
    const sid = await studentIdFor(sql, req);
    const me = await getUser(req);
    if (!sid && !me) throw new HttpError(401, 'Prisijunkite, kad gauti savo QR kodą.');
    if (sid && sid !== id) throw new HttpError(403, 'Galite gauti tik savo QR kodą.');
    if (me) { requirePerm(me, 'activities.mark'); requirePerm(me, 'qr.use'); }
    const [student] = await sql`SELECT first_name AS first, last_name AS last FROM students WHERE id = ${id}`;
    text = `${base}/?student=${encodeURIComponent(id)}`;
    actor = me || { id: sid, name: [student && student.first, student && student.last].filter(Boolean).join(' ') || 'Mokinys' };
    summary = 'Sugeneruotas mokinio QR kodas';
    details = [`Mokinys: ${[student && student.first, student && student.last].filter(Boolean).join(' ') || id}`];
  } else {
    throw new HttpError(400, 'Nežinomas QR tipo kodas.');
  }

  const dataUrl = await QRCode.toDataURL(text, { width: 900, margin: 2, errorCorrectionLevel: 'M' });
  if (req.query?.refresh !== '1') await logEvent(sql, actor, 'export', summary, details);
  return { dataUrl, text };
});
