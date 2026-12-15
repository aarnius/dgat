import { db, handler, HttpError, getUser, can, requireUser, requirePerm, hashPw, newId, USERNAME_RE, str, BUILTIN_PERMS, logEvent, assertPassword, genPassword, pastActivityEditDays } from '../lib/server.js';
import { transport, sendMail } from '../lib/mail.js';

const EMAIL_RE = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]+$/;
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

/* Prisijungimo duomenų laiškas naujam / atnaujintam vartotojui. */
async function mailCredentials(req, to, name, username, password, why) {
  const base = process.env.PUBLIC_URL || `https://${req.headers['x-forwarded-host'] || req.headers.host}`;
  const text = `Sveiki, ${name},\n\n${why}\n\nPrisijungimo adresas: ${base.replace(/\/$/, '')}/zurnalas\nVartotojo vardas: ${username}\nLaikinas slaptažodis: ${password}\n\nPrisijungę būsite paprašyti iškart susikurti savo slaptažodį (bent 12 simbolių). Laikinas slaptažodis veiks tik šiam pirmam prisijungimui. Niekam jo neperduokite.\n\nJei šio laiško nelaukėte, jo nepaisykite.`;
  await sendMail(transport(), to, 'Jūsų prisijungimo duomenys', text);
}

async function snapshot(sql) {
  const [users, roles, customPerms, classes] = await Promise.all([
    sql`SELECT u.id, u.name, u.username, u.email, u.must_change AS "mustChange", u.role_id AS "roleId", u.active, u.class_ids AS "classIds", COALESCE(extract(epoch FROM p.updated_at)::bigint, 0) AS photo
      FROM users u LEFT JOIN user_photos p ON p.user_id = u.id ORDER BY u.name`,
    sql`SELECT id, name, system, perms FROM roles ORDER BY system DESC, name`,
    sql`SELECT key, label FROM custom_perms ORDER BY label`,
    sql`SELECT id, name FROM classes ORDER BY name`,
  ]);
  return { users, roles, customPerms, classes };
}
const superCount = async (sql, exceptId) => (await sql`SELECT count(*)::int AS n FROM users WHERE role_id = 'superadmin' AND active AND id <> ${exceptId || ''}`)[0].n;

export default handler(async (req, res, body) => {
  const sql = db();
  const me = requireUser(await getUser(req));
  if (req.method === 'GET') {
    if (str(req.query?.view, 40) === 'limit-overrides') {
      requirePerm(me, 'attendance.limit.override');
      const isSuper = me.roleId === 'superadmin';
      const requests = await sql`SELECT o.id, o.class_id AS "classId", c.name AS "className",
          o.day::text AS date, o.reason, o.status, o.requester_id AS "requesterId",
          o.requester_name AS "requesterName", o.created_at AS "createdAt",
          o.decided_by_name AS "decidedByName", o.decided_at AS "decidedAt"
        FROM attendance_limit_overrides o JOIN classes c ON c.id = o.class_id
        WHERE (${isSuper} AND o.status IN ('pending', 'approved')) OR o.requester_id = ${me.id}
        ORDER BY CASE WHEN o.status = 'pending' THEN 0 ELSE 1 END, o.created_at DESC
        LIMIT 100`;
      return { requests };
    }
    if (str(req.query?.view, 40) === 'attendance-locks') {
      requirePerm(me, 'attendance.day.lock');
      const locks = await sql`SELECT l.id, l.scope, l.day::text AS date, l.activity_id AS "activityId",
          a.name AS "activityName", a.class_id AS "classId", c.name AS "className",
          l.locked_by_name AS "lockedBy", l.locked_at AS "lockedAt",
          l.unlock_requester_name AS "requesterName", l.unlock_reason AS "unlockReason",
          l.unlock_requested_at AS "unlockRequestedAt"
        FROM attendance_day_locks l
        LEFT JOIN activities a ON a.id = l.activity_id
        LEFT JOIN classes c ON c.id = a.class_id
        WHERE l.scope = 'day'
          OR (l.scope = 'activity' AND (${me.classIds}::text[] IS NULL OR a.class_id = ANY(${me.classIds}::text[])))
        ORDER BY l.day DESC, l.scope, a.name`;
      await logEvent(sql, me, 'admin', 'Peržiūrėti lankomumo dienų užraktai');
      return { locks, isSuper: me.roleId === 'superadmin' };
    }
    requirePerm(me, 'users.manage', 'roles.manage');
    const data = await snapshot(sql);
    await logEvent(sql, me, 'admin', 'Peržiūrėtas naudotojų ir rolių administravimas');
    return data;
  }
  const isSuper = me.roleId === 'superadmin';

  switch (body.action) {
    case 'attendance-lock': {
      requirePerm(me, 'attendance.day.lock');
      const scope = str(body.scope, 16), date = str(body.date, 10);
      if (!validDate(date) || !['day', 'activity'].includes(scope)) {
        throw new HttpError(400, 'Pasirinkite tinkamą užrakto tipą ir datą.');
      }
      let details, created;
      if (scope === 'activity') {
        const activityId = str(body.activityId, 40);
        if (!ID_RE.test(activityId)) throw new HttpError(400, 'Pasirinkite veiklą.');
        const [activity] = await sql`SELECT a.id, a.name, a.class_id AS "classId", c.name AS "className"
          FROM activities a JOIN classes c ON c.id = a.class_id
          WHERE a.id = ${activityId} AND EXISTS (
            SELECT 1 FROM activity_sessions s WHERE s.activity_id = a.id AND s.d = ${date}
          )`;
        if (!activity) throw new HttpError(404, 'Nurodytą dieną veikla nerasta.');
        if (me.classIds !== null && !me.classIds.includes(activity.classId)) {
          throw new HttpError(403, 'Neturite prieigos prie šio komiteto.');
        }
        [created] = await sql`INSERT INTO attendance_day_locks
          (id, scope, day, activity_id, locked_by, locked_by_name)
          VALUES (${newId('al')}, 'activity', ${date}::date, ${activityId}, ${me.id}, ${me.name})
          ON CONFLICT (activity_id, day) WHERE scope = 'activity' DO NOTHING
          RETURNING id`;
        details = [`Veikla: ${activity.name}`, `Komitetas: ${activity.className}`, `Data: ${date}`];
      } else {
        [created] = await sql`INSERT INTO attendance_day_locks
          (id, scope, day, locked_by, locked_by_name)
          VALUES (${newId('al')}, 'day', ${date}::date, ${me.id}, ${me.name})
          ON CONFLICT (day) WHERE scope = 'day' DO NOTHING
          RETURNING id`;
        details = [`Apimtis: visi komitetai ir veiklos`, `Data: ${date}`];
      }
      if (!created) throw new HttpError(409, 'Šis lankomumas jau užrakintas.');
      await logEvent(sql, me, 'admin', `Užrakintas lankomumas · ${date}`, details);
      return { ok: true };
    }

    case 'attendance-unlock-request': {
      requirePerm(me, 'attendance.day.lock');
      const id = str(body.id, 40), reason = str(body.reason, 1000).trim();
      if (!ID_RE.test(id)) throw new HttpError(400, 'Netinkamas užrakto įrašas.');
      if (reason.length < 5) throw new HttpError(400, 'Nurodykite bent 5 simbolių atrakinimo priežastį.');
      const [request] = await sql`UPDATE attendance_day_locks l
        SET unlock_requester_id = ${me.id}, unlock_requester_name = ${me.name},
          unlock_reason = ${reason}, unlock_requested_at = now()
        WHERE l.id = ${id} AND l.unlock_requested_at IS NULL
          AND (l.scope = 'day' OR ${me.classIds}::text[] IS NULL OR EXISTS (
            SELECT 1 FROM activities a WHERE a.id = l.activity_id AND a.class_id = ANY(${me.classIds}::text[])
          ))
        RETURNING l.scope, l.day::text AS date, l.activity_id AS "activityId"`;
      if (!request) throw new HttpError(409, 'Užraktas nerastas arba atrakinimo prašymas jau pateiktas.');
      await logEvent(sql, me, 'admin', `Pateiktas prašymas atrakinti lankomumą · ${request.date}`, [reason]);
      return { ok: true };
    }

    case 'attendance-unlock-decide': {
      if (!isSuper) throw new HttpError(403, 'Atrakinimo prašymus gali spręsti tik superadministratorius.');
      const id = str(body.id, 40), decision = str(body.decision, 10);
      if (!ID_RE.test(id) || !['approve', 'reject'].includes(decision)) {
        throw new HttpError(400, 'Netinkamas atrakinimo sprendimas.');
      }
      const [request] = await sql`SELECT l.scope, l.day::text AS date, l.unlock_reason AS reason,
          l.unlock_requester_name AS "requesterName", a.name AS "activityName", c.name AS "className"
        FROM attendance_day_locks l LEFT JOIN activities a ON a.id = l.activity_id
        LEFT JOIN classes c ON c.id = a.class_id
        WHERE l.id = ${id} AND l.unlock_requested_at IS NOT NULL`;
      if (!request) throw new HttpError(409, 'Atrakinimo prašymas jau išspręstas arba neberastas.');
      const [updated] = decision === 'approve'
        ? await sql`DELETE FROM attendance_day_locks
            WHERE id = ${id} AND unlock_requested_at IS NOT NULL RETURNING id`
        : await sql`UPDATE attendance_day_locks SET unlock_requester_id = NULL, unlock_requester_name = '',
            unlock_reason = '', unlock_requested_at = NULL
          WHERE id = ${id} AND unlock_requested_at IS NOT NULL RETURNING id`;
      if (!updated) throw new HttpError(409, 'Atrakinimo prašymo būseną jau pakeitė kitas superadministratorius.');
      const scopeName = request.scope === 'day' ? 'visi komitetai ir veiklos' : `veikla „${request.activityName}“ · ${request.className}`;
      await logEvent(sql, me, 'admin', `${decision === 'approve' ? 'Patvirtintas' : 'Atmestas'} lankomumo atrakinimo prašymas · ${scopeName} · ${request.date}`,
        [`Prašytojas: ${request.requesterName}`, request.reason]);
      return { ok: true, status: decision === 'approve' ? 'unlocked' : 'rejected' };
    }

    case 'limit-override-request': {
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

    case 'limit-override-decide': {
      if (!isSuper) throw new HttpError(403, 'Prašymus gali spręsti tik superadministratorius.');
      const id = str(body.id, 40), decision = str(body.decision, 10);
      if (!ID_RE.test(id) || !['approve', 'reject', 'revoke'].includes(decision)) throw new HttpError(400, 'Netinkamas sprendimas.');
      const [request] = await sql`SELECT o.id, o.requester_id, o.requester_name, o.day::text AS date,
          o.reason, o.status, c.name AS "className"
        FROM attendance_limit_overrides o JOIN classes c ON c.id = o.class_id
        WHERE o.id = ${id} AND o.status = ${decision === 'revoke' ? 'approved' : 'pending'}`;
      if (!request) throw new HttpError(409, 'Prašymas jau išspręstas, užrakintas arba neberastas.');
      const status = decision === 'approve' ? 'approved' : decision === 'reject' ? 'rejected' : 'revoked';
      const [updated] = await sql`UPDATE attendance_limit_overrides
        SET status = ${status}, decided_by = ${me.id}, decided_by_name = ${me.name}, decided_at = now()
        WHERE id = ${id} AND status = ${request.status} RETURNING id`;
      if (!updated) throw new HttpError(409, 'Prašymo būseną tuo metu jau pakeitė kitas superadministratorius.');
      const summary = status === 'approved' ? 'Patvirtinta' : status === 'rejected' ? 'Atmesta' : 'Atšaukta ir užrakinta';
      await logEvent(sql, me, 'admin', `${summary} praėjusio lankomumo limito išimtis · ${request.className} · ${request.date}`,
        [`Prašytojas: ${request.requester_name}`, request.reason]);
      return { ok: true, status };
    }

    case 'user-save': {
      requirePerm(me, 'users.manage');
      const id = str(body.id, 40), name = str(body.name, 100), username = str(body.username, 40).toLowerCase();
      const roleId = str(body.roleId, 40), pw = String(body.password || ''), active = body.active !== false;
      if (!name || !USERNAME_RE.test(username)) throw new HttpError(400, 'Įveskite vardą ir vartotojo vardą (bent 3 simboliai, be tarpų).');
      const [role] = await sql`SELECT id, name FROM roles WHERE id = ${roleId}`;
      if (!role) throw new HttpError(400, 'Pasirinkite rolę.');
      const email = str(body.email, 120).toLowerCase();
      if (email && !EMAIL_RE.test(email)) throw new HttpError(400, 'Netinkamas el. pašto adresas.');
      if (!id && !pw) throw new HttpError(400, 'Įveskite arba sugeneruokite slaptažodį.');
      if (pw) assertPassword(pw, { username, name, email });
      const sendInvite = body.sendInvite === true;
      if (sendInvite && (!email || !pw)) throw new HttpError(400, 'Laiškui išsiųsti reikia el. pašto ir slaptažodžio.');
      /* Naujam vartotojui ir kai administratorius nustato kitam slaptažodį – pagal nutylėjimą privaloma jį pakeisti. */
      const mustChange = pw ? body.mustChange !== false : null;
      const [dupe] = await sql`SELECT id FROM users WHERE username = ${username} AND id <> ${id}`;
      if (dupe) throw new HttpError(400, 'Toks vartotojo vardas jau naudojamas.');
      let existing = null;
      if (id) {
        [existing] = await sql`SELECT id, role_id FROM users WHERE id = ${id}`;
        if (!existing) throw new HttpError(404, 'Vartotojas nerastas.');
      }
      if ((roleId === 'superadmin' || (existing && existing.role_id === 'superadmin')) && !isSuper) throw new HttpError(403, 'Tik superadministratorius gali valdyti superadministratorius.');
      if (existing && existing.role_id === 'superadmin' && (roleId !== 'superadmin' || !active) && (await superCount(sql, id)) === 0) throw new HttpError(400, 'Negalite pašalinti paskutinio aktyvaus superadministratoriaus.');
      if (existing && id === me.id && !active) throw new HttpError(400, 'Negalite išjungti savo paskyros.');
      /* Klasių priskyrimą keisti gali tik tas, kuris pats mato visas klases. */
      let classIds = null;
      if (me.classIds === null && Array.isArray(body.classIds)) {
        const want = body.classIds.map((x) => str(x, 40)).filter(Boolean);
        classIds = (await sql`SELECT id FROM classes WHERE id = ANY(${want}::text[])`).map((x) => x.id);
      }
      const info = [`Rolė: ${role.name}`, active ? 'Paskyra aktyvi' : 'Paskyra išjungta'];
      if (pw) info.push('Nustatytas naujas slaptažodis', mustChange ? 'Privalo pakeisti slaptažodį' : 'Slaptažodžio keisti neprivaloma');
      if (existing) {
        await sql`UPDATE users SET name=${name}, username=${username}, email=${email}, role_id=${roleId}, active=${active} WHERE id=${id}`;
        if (pw) await sql`UPDATE users SET pw=${await hashPw(pw)}, must_change=${mustChange}, pw_changed_at=NULL WHERE id=${id}`;
        if (classIds) await sql`UPDATE users SET class_ids=${JSON.stringify(classIds)}::jsonb WHERE id=${id}`;
      } else {
        await sql`INSERT INTO users (id, name, username, email, role_id, active, pw, must_change, class_ids) VALUES (${newId('u')}, ${name}, ${username}, ${email}, ${roleId}, ${active}, ${await hashPw(pw)}, ${mustChange}, ${JSON.stringify(classIds || [])}::jsonb)`;
      }
      let invite;
      if (sendInvite) {
        try { await mailCredentials(req, email, name, username, pw, existing ? 'Jums nustatytas naujas slaptažodis.' : 'Jums sukurta paskyra Dariaus Girėno gimnazijos mokinių tarybos lankomumo sistemoje.'); invite = { sent: email }; }
        catch (e) { console.error('invite mail', e.message); invite = { error: e.message || 'Nepavyko išsiųsti laiško.' }; }
      }
      if (sendInvite) info.push(invite && invite.sent ? `Išsiųsti prisijungimo duomenys: ${email}` : 'Nepavyko išsiųsti prisijungimo duomenų');
      await logEvent(sql, me, 'admin', `Vartotojas „${name}“ (${username}) ${existing ? 'atnaujintas' : 'sukurtas'}`, info);
      const snap = await snapshot(sql);
      if (invite) snap.invite = invite;
      return snap;
    }

    /* Priversti vartotoją pakeisti slaptažodį kitą kartą prisijungus (arba atšaukti). */
    case 'user-force-change': {
      requirePerm(me, 'users.manage');
      const id = str(body.id, 40), on = body.on !== false;
      const [u] = await sql`SELECT id, name, username, role_id FROM users WHERE id = ${id}`;
      if (!u) throw new HttpError(404, 'Vartotojas nerastas.');
      if (u.role_id === 'superadmin' && !isSuper) throw new HttpError(403, 'Tik superadministratorius gali valdyti superadministratorius.');
      await sql`UPDATE users SET must_change = ${on} WHERE id = ${id}`;
      await logEvent(sql, me, 'admin', `${on ? 'Reikalaujama pakeisti' : 'Nebereikalaujama keisti'} slaptažodį: „${u.name}“ (${u.username})`);
      return snapshot(sql);
    }

    /* Sugeneruoti naują laikiną slaptažodį: išsiunčiamas laišku (jei yra el. paštas) arba parodomas administratoriui vieną kartą. */
    case 'user-temp-password': {
      requirePerm(me, 'users.manage');
      const id = str(body.id, 40);
      const [u] = await sql`SELECT id, name, username, email, role_id FROM users WHERE id = ${id}`;
      if (!u) throw new HttpError(404, 'Vartotojas nerastas.');
      if (u.role_id === 'superadmin' && !isSuper) throw new HttpError(403, 'Tik superadministratorius gali valdyti superadministratorius.');
      if (id === me.id) throw new HttpError(400, 'Savo slaptažodį keiskite skiltyje „Mano paskyra“.');
      const tmp = genPassword();
      const toMail = body.send !== false && EMAIL_RE.test(u.email || '');
      if (toMail) transport();               /* anksti patikriname SMTP, kad nepakeistume slaptažodžio veltui */
      await sql`UPDATE users SET pw = ${await hashPw(tmp)}, must_change = true, pw_changed_at = NULL WHERE id = ${id}`;
      await logEvent(sql, me, 'admin', `Sugeneruotas laikinas slaptažodis: „${u.name}“ (${u.username})`, [toMail ? 'Išsiųstas į ' + u.email : 'Parodytas administratoriui']);
      const snap = await snapshot(sql);
      if (toMail) {
        try { await mailCredentials(req, u.email, u.name, u.username, tmp, 'Administratorius nustatė jums naują laikiną slaptažodį.'); snap.invite = { sent: u.email }; }
        catch (e) { console.error('temp mail', e.message); snap.invite = { error: e.message || 'Nepavyko išsiųsti laiško.' }; snap.temp = { username: u.username, password: tmp }; }
      } else snap.temp = { username: u.username, password: tmp };
      return snap;
    }

    case 'user-delete': {
      requirePerm(me, 'users.manage');
      const id = str(body.id, 40);
      const [u] = await sql`SELECT id, name, username, role_id FROM users WHERE id = ${id}`;
      if (!u) return snapshot(sql);
      if (id === me.id) throw new HttpError(400, 'Negalite ištrinti savo paskyros.');
      if (u.role_id === 'superadmin' && !isSuper) throw new HttpError(403, 'Tik superadministratorius gali valdyti superadministratorius.');
      if (u.role_id === 'superadmin' && (await superCount(sql, id)) === 0) throw new HttpError(400, 'Negalite ištrinti paskutinio superadministratoriaus.');
      await sql`DELETE FROM users WHERE id = ${id}`;
      await logEvent(sql, me, 'admin', `Ištrintas vartotojas „${u.name}“ (${u.username})`);
      return snapshot(sql);
    }

    case 'role-add': {
      requirePerm(me, 'roles.manage');
      const name = str(body.name, 60);
      if (!name) throw new HttpError(400, 'Įveskite rolės pavadinimą.');
      const [dupe] = await sql`SELECT id FROM roles WHERE lower(name) = ${name.toLowerCase()}`;
      if (dupe) throw new HttpError(400, 'Tokia rolė jau yra.');
      await sql`INSERT INTO roles (id, name, perms) VALUES (${newId('r')}, ${name}, '[]'::jsonb)`;
      await logEvent(sql, me, 'admin', `Sukurta rolė „${name}“`);
      return snapshot(sql);
    }

    case 'role-rename': {
      requirePerm(me, 'roles.manage');
      const name = str(body.name, 60), id = str(body.id, 40);
      if (!name) throw new HttpError(400, 'Įveskite rolės pavadinimą.');
      const [oldR] = await sql`SELECT name FROM roles WHERE id = ${id}`;
      await sql`UPDATE roles SET name = ${name} WHERE id = ${id}`;
      if (oldR && oldR.name !== name) await logEvent(sql, me, 'admin', `Rolė „${oldR.name}“ pervadinta į „${name}“`);
      return snapshot(sql);
    }

    case 'role-delete': {
      requirePerm(me, 'roles.manage');
      const id = str(body.id, 40);
      const [inUse] = await sql`SELECT 1 AS x FROM users WHERE role_id = ${id} LIMIT 1`;
      if (inUse) throw new HttpError(400, 'Pirmiausia perkelkite šios rolės vartotojus į kitą rolę.');
      const [delR] = await sql`SELECT name FROM roles WHERE id = ${id} AND NOT system`;
      await sql`DELETE FROM roles WHERE id = ${id} AND NOT system`;
      if (delR) await logEvent(sql, me, 'admin', `Ištrinta rolė „${delR.name}“`);
      return snapshot(sql);
    }

    case 'role-perm': {
      requirePerm(me, 'roles.manage');
      const id = str(body.id, 40), perm = str(body.perm, 120), on = !!body.on;
      const [role] = await sql`SELECT id, system, perms FROM roles WHERE id = ${id}`;
      if (!role) throw new HttpError(404, 'Rolė nerasta.');
      if (role.system) throw new HttpError(400, 'Šios rolės keisti negalima.');
      const [custom] = await sql`SELECT key FROM custom_perms WHERE key = ${perm}`;
      if (!BUILTIN_PERMS.includes(perm) && !custom) throw new HttpError(400, 'Nežinomas leidimas.');
      const set = new Set(role.perms || []);
      if (on) set.add(perm); else set.delete(perm);
      await sql`UPDATE roles SET perms = ${JSON.stringify([...set])}::jsonb WHERE id = ${id}`;
      const [role2] = await sql`SELECT name FROM roles WHERE id = ${id}`;
      await logEvent(sql, me, 'admin', `Rolė „${role2.name}“: leidimas ${custom ? custom.key : perm} ${on ? 'įjungtas' : 'išjungtas'}`);
      return snapshot(sql);
    }

    case 'perm-add': {
      requirePerm(me, 'roles.manage');
      const label = str(body.label, 100);
      if (!label) throw new HttpError(400, 'Įveskite leidimo pavadinimą.');
      const slug = label.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '.').replace(/^\.|\.$/g, '') || 'leidimas';
      const taken = new Set([...BUILTIN_PERMS, ...(await sql`SELECT key FROM custom_perms`).map((r) => r.key)]);
      let key = 'custom.' + slug, n = 2;
      while (taken.has(key)) key = 'custom.' + slug + '.' + n++;
      await sql`INSERT INTO custom_perms (key, label) VALUES (${key}, ${label})`;
      await logEvent(sql, me, 'admin', `Pridėtas leidimas „${label}“`);
      return { ...(await snapshot(sql)), key };
    }

    case 'perm-delete': {
      requirePerm(me, 'roles.manage');
      const key = str(body.key, 120);
      await logEvent(sql, me, 'admin', `Pašalintas leidimas ${key}`);
      await sql.transaction([
        sql`DELETE FROM custom_perms WHERE key = ${key}`,
        sql`UPDATE roles SET perms = perms - ${key}::text`,
      ]);
      return snapshot(sql);
    }

    default:
      throw new HttpError(400, 'Nežinomas veiksmas.');
  }
});
