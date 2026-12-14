import QRCode from 'qrcode';
import { db, handler, HttpError, getUser, requirePerm, studentIdFor, str, featureEnabled } from '../lib/server.js';

export default handler(async (req) => {
  const sql = db();
  const type = str(req.query?.type, 20);
  const id = str(req.query?.id, 40);
  if (!type || !id) throw new HttpError(400, 'Nenurodytas QR kodas.');
  if (!await featureEnabled(sql, 'qr_fast_check')) throw new HttpError(403, 'QR Fast Check funkcija šiuo metu išjungta.');
  const base = (process.env.PUBLIC_URL || `https://${req.headers['x-forwarded-host'] || req.headers.host}`).replace(/\/+$/, '');

  let text;
  if (type === 'session') {
    const me = await getUser(req);
    requirePerm(me, 'activities.mark');
    requirePerm(me, 'qr.use');
    const [s] = await sql`SELECT ses.id, a.class_id AS cid
      FROM activity_sessions ses JOIN activities a ON a.id = ses.activity_id WHERE ses.id = ${id}`;
    if (!s) throw new HttpError(404, 'Užsiėmimas nerastas.');
    if (me.perms !== '*' && me.perms.includes('classes.all') === false &&
        (!Array.isArray(me.classIds) || !me.classIds.includes(s.cid))) {
      throw new HttpError(403, 'Neturite prieigos prie šio komiteto.');
    }
    text = `${base}/mano?check=${encodeURIComponent(id)}`;
  } else if (type === 'student') {
    const sid = await studentIdFor(sql, req);
    const me = await getUser(req);
    if (!sid && !me) throw new HttpError(401, 'Prisijunkite, kad gauti savo QR kodą.');
    if (sid && sid !== id) throw new HttpError(403, 'Galite gauti tik savo QR kodą.');
    if (me) { requirePerm(me, 'activities.mark'); requirePerm(me, 'qr.use'); }
    text = `${base}/?student=${encodeURIComponent(id)}`;
  } else {
    throw new HttpError(400, 'Nežinomas QR tipo kodas.');
  }

  const dataUrl = await QRCode.toDataURL(text, { width: 900, margin: 2, errorCorrectionLevel: 'M' });
  return { dataUrl, text };
});
