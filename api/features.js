import { db, handler, HttpError, getUser, requirePerm, featureEnabled, str, logEvent } from '../lib/server.js';

export default handler(async (req, res, body) => {
  const sql = db();
  const me = await getUser(req);
  if (req.method === 'GET') {
    requirePerm(me, 'features.manage', 'qr.use');
    return { qrFastCheck: await featureEnabled(sql, 'qr_fast_check') };
  }
  requirePerm(me, 'features.manage');
  if (body.action !== 'set' || str(body.feature, 40) !== 'qr_fast_check' || typeof body.enabled !== 'boolean') {
    throw new HttpError(400, 'Netinkamas funkcijos nustatymas.');
  }
  await sql`INSERT INTO app_meta (key, val) VALUES ('feature:qr_fast_check', ${String(body.enabled)})
    ON CONFLICT (key) DO UPDATE SET val = EXCLUDED.val`;
  await logEvent(sql, me, 'admin', `QR Fast Check funkcija ${body.enabled ? 'įjungta' : 'išjungta'}`);
  return { qrFastCheck: body.enabled };
});
