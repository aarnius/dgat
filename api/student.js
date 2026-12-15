/* Mokinių paskyros: prisijungiama vartotojo vardu ir slaptažodžiu; išduotas kodas naudojamas vieną kartą paskyrai sukurti arba slaptažodžiui atkurti. */
import crypto from 'node:crypto';
import { db, handler, HttpError, getUser, requirePerm, excuseScope, str, logEvent, logQ, codeLookup, encCode, decCode, studentCookie, clearStudentCookie, studentIdFor, newId, hashPw, checkPw, DUMMY_PW, assertPassword, USERNAME_RE, featureEnabled, activityExcuseWindowHours, activityExcuseBeforeHours, pendingExcuseChangesEnabled, readToken, assertAttendanceUnlocked } from '../lib/server.js';
import { transport, sendMail } from '../lib/mail.js';

const EMAIL_RE = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]+$/;
const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_BATCH = 15; /* su laiškais */
const MAX_CREATE = 100; /* tik kodų sukūrimas, be laiškų */
const MAX_PHOTO = 120000; /* simboliais (base64), ~90 KB; naršyklė sumažina iki 256×256 */
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; /* 32 simboliai, be painiojamų (I, O, 0, 1) */
const RISK_RATE = 80, RISK_MIN = 3, RISK_STREAK = 3;

function requireAttendanceQrToken(token, type, id, date) {
  const claims = readToken(str(token, 2048));
  if (!claims || claims.p !== 'attendance-qr' || claims.t !== type || claims.i !== id ||
      (type === 'day' && claims.d !== date)) {
    throw new HttpError(400, 'QR kodas nebegalioja arba netinkamas. Nuskaitykite naują kodą.');
  }
}

function newCode() {
  let s = '';
  for (const b of crypto.randomBytes(8)) s += ALPHABET[b & 31];
  return s;
}
const showCode = (c) => c.slice(0, 4) + '-' + c.slice(4);
const normCode = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const ipOf = (req) => String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'x';

/* ---------- bandymų ribojimas (ta pati lentelė kaip darbuotojų prisijungime) ---------- */
async function lockedFor(sql, keys) {
  for (const key of keys) {
    const [l] = await sql`SELECT GREATEST(0, CEIL(EXTRACT(EPOCH FROM (locked_until - now()))))::int AS wait FROM login_attempts WHERE key = ${key}`;
    if (l && l.wait > 0) throw new HttpError(429, `Per daug bandymų. Palaukite ${l.wait} s.`);
  }
}
async function failFor(sql, key, limit) {
  await sql`INSERT INTO login_attempts (key, count) VALUES (${key}, 1)
    ON CONFLICT (key) DO UPDATE SET count = login_attempts.count + 1,
    locked_until = CASE WHEN login_attempts.count + 1 >= ${limit} THEN now() + interval '60 seconds' ELSE login_attempts.locked_until END`;
}

/* ---------- mokinio duomenys (tik jo paties) ---------- */
const rateOf = (t) => { const den = t.P + t.L + t.A; return den ? Math.round(((t.P + t.L) / den) * 100) : null; };

async function myData(sql, sid) {
  const [s] = await sql`SELECT first_name AS first, last_name AS last, grade FROM students WHERE id = ${sid}`;
  if (!s) return null;
  const windowHours = await activityExcuseWindowHours(sql);
  const beforeHours = await activityExcuseBeforeHours(sql);
  const allowExcuseChanges = await pendingExcuseChangesEnabled(sql);
  const [coms, recs, arecs, upcoming, absences, activityAbsences, excuses, [{ today }], photo] = await Promise.all([
    sql`SELECT c.id, c.name FROM student_classes sc JOIN classes c ON c.id = sc.class_id WHERE sc.student_id = ${sid}`,
    sql`SELECT r.class_id AS c, r.d, r.s, COALESCE(NULLIF(u.name, ''), r.by_name) AS by, r.by_id AS "byId", r.marked_at AS at FROM records r LEFT JOIN users u ON u.id = r.by_id WHERE r.student_id = ${sid} AND r.s <> ''
        AND r.class_id IN (SELECT class_id FROM student_classes WHERE student_id = ${sid})`,
    sql`SELECT a.class_id AS c, a.name AS act, ses.d, ar.s, COALESCE(NULLIF(u.name, ''), ar.by_name) AS by, ar.by_id AS "byId", ar.marked_at AS at FROM activity_records ar LEFT JOIN users u ON u.id = ar.by_id
        JOIN activity_sessions ses ON ses.id = ar.session_id JOIN activities a ON a.id = ses.activity_id
        WHERE ar.student_id = ${sid} AND ar.s <> '' AND a.class_id IN (SELECT class_id FROM student_classes WHERE student_id = ${sid})`,
    sql`SELECT ses.d, ses.t_from AS "from", ses.t_to AS "to", a.name, a.place, c.name AS com
        FROM activity_sessions ses JOIN activities a ON a.id = ses.activity_id JOIN classes c ON c.id = a.class_id
        WHERE ses.d >= (now() AT TIME ZONE 'Europe/Vilnius')::date::text
          AND a.class_id IN (SELECT class_id FROM student_classes WHERE student_id = ${sid})
          AND (NOT EXISTS (SELECT 1 FROM activity_students x WHERE x.activity_id = a.id)
               OR EXISTS (SELECT 1 FROM activity_students x WHERE x.activity_id = a.id AND x.student_id = ${sid}))
        ORDER BY ses.d, ses.t_from LIMIT 8`,
    sql`SELECT r.class_id AS "classId", c.name AS "className", r.d FROM records r
        JOIN classes c ON c.id = r.class_id
        WHERE r.student_id = ${sid} AND r.s = 'A'
          AND r.class_id IN (SELECT class_id FROM student_classes WHERE student_id = ${sid})
        ORDER BY r.d DESC LIMIT 200`,
    sql`SELECT ses.id AS "sessionId", ses.d, ses.t_from AS "from", ses.t_to AS "to",
          a.name AS "activityName", a.class_id AS "classId", c.name AS "className"
        FROM activity_sessions ses JOIN activities a ON a.id = ses.activity_id JOIN classes c ON c.id = a.class_id
        LEFT JOIN activity_records ar ON ar.session_id = ses.id AND ar.student_id = ${sid}
        WHERE a.class_id IN (SELECT class_id FROM student_classes WHERE student_id = ${sid})
          AND (ar.s IS NULL OR ar.s IN ('', 'A'))
          AND (NOT EXISTS (SELECT 1 FROM activity_students x WHERE x.activity_id = a.id)
               OR EXISTS (SELECT 1 FROM activity_students x WHERE x.activity_id = a.id AND x.student_id = ${sid}))
          AND now() >= (((ses.d || ' ' || COALESCE(NULLIF(ses.t_from, ''), '00:00'))::timestamp AT TIME ZONE 'Europe/Vilnius')
            - (${beforeHours} * interval '1 hour'))
          AND now() <= (((ses.d || ' ' || COALESCE(NULLIF(ses.t_to, ''), '23:59'))::timestamp AT TIME ZONE 'Europe/Vilnius')
            + (${windowHours} * interval '1 hour'))
          AND NOT EXISTS (SELECT 1 FROM student_excuses e WHERE e.student_id = ${sid}
            AND e.session_id = ses.id AND e.status IN ('pending', 'approved'))
        ORDER BY ses.d DESC, ses.t_from DESC LIMIT 200`,
    sql`SELECT e.id, e.session_id AS "sessionId", a.name AS "activityName",
          e.class_id AS "classId", c.name AS "className", e.d, e.reason, e.status,
          e.created_at AS "createdAt", e.decided_at AS "decidedAt",
          COALESCE(NULLIF(u.name, ''), e.decided_by_name) AS reviewer, e.decision_reason AS "decisionReason"
        FROM student_excuses e JOIN classes c ON c.id = e.class_id
        LEFT JOIN activity_sessions ses ON ses.id = e.session_id
        LEFT JOIN activities a ON a.id = ses.activity_id
        LEFT JOIN users u ON u.id = e.decided_by
        WHERE e.student_id = ${sid} ORDER BY e.created_at DESC LIMIT 100`,
    sql`SELECT (now() AT TIME ZONE 'Europe/Vilnius')::date::text AS today`,
    sql`SELECT extract(epoch FROM updated_at)::bigint AS t FROM student_photos WHERE student_id = ${sid}`,
  ]);
  const per = new Map(coms.map((c) => [c.id, { name: c.name, P: 0, A: 0, L: 0, E: 0 }]));
  const seq = [], hist = [];
  const add = (c, d, st, act, by, at, byId) => {
    const x = per.get(c);
    if (!x || !['P', 'A', 'L', 'E'].includes(st)) return;
    x[st]++; seq.push([d, st]); hist.push({ d, c: x.name, a: act || '', s: st, by: by || '', byId: byId || '', at: at || null });
  };
  recs.forEach((r) => add(r.c, r.d, r.s, '', r.by, r.at, r.byId));
  arecs.forEach((r) => add(r.c, r.d, r.s, r.act, r.by, r.at, r.byId));
  const committees = [...per.values()].sort((a, b) => a.name.localeCompare(b.name, 'lt', { numeric: true })).map((x) => ({ ...x, rate: rateOf(x) }));
  const total = { P: 0, A: 0, L: 0, E: 0 };
  committees.forEach((x) => ['P', 'A', 'L', 'E'].forEach((k) => { total[k] += x[k]; }));
  total.rate = rateOf(total);
  /* „Iš eilės“: pateisintos dienos serijos nenutraukia (kaip ir darbuotojų rizikos sąraše). */
  seq.sort((a, b) => a[0].localeCompare(b[0]));
  let streak = 0;
  for (let i = seq.length - 1; i >= 0; i--) { if (seq[i][1] === 'A') streak++; else if (seq[i][1] === 'E') continue; else break; }
  const den = total.P + total.L + total.A;
  hist.sort((a, b) => b.d.localeCompare(a.d));
  const shown = hist.slice(0, 80);
  const mids = [...new Set(shown.map((x) => x.byId).filter(Boolean))];
  const mph = mids.length ? await sql`SELECT user_id AS id, extract(epoch FROM updated_at)::bigint AS t FROM user_photos WHERE user_id = ANY(${mids}::text[])` : [];
  return {
    id: sid, photo: photo[0] ? Number(photo[0].t) : 0,
    name: [s.first, s.last].filter(Boolean).join(' '), grade: s.grade || '', today,
    total, committees, streak,
    risk: { low: total.rate != null && total.rate < RISK_RATE && den >= RISK_MIN, streak: streak >= RISK_STREAK ? streak : 0, limit: RISK_RATE },
    history: shown, markers: Object.fromEntries(mph.map((r) => [r.id, Number(r.t)])), upcoming, absences, activityAbsences, excuses, allowExcuseChanges,
  };
}

export default handler(async (req, res, body) => {
  const sql = db();

  /* ----- mokinys: savo duomenys ----- */
  if (req.method === 'GET') {
    const sid = await studentIdFor(sql, req);
    return { student: sid ? await myData(sql, sid) : null };
  }

  switch (body.action) {
    case 'login': {
      const username = str(body.username, 40).toLowerCase(), pw = String(body.password || '');
      if (pw.length > 128) throw new HttpError(400, 'Slaptažodis negali būti ilgesnis nei 128 simboliai.');
      const kU = 'student:' + username, kI = 'ip:' + ipOf(req), keys = [kU, kI];
      await lockedFor(sql, keys);
      const [account] = await sql`SELECT a.student_id AS id, a.pw, a.active, a.session_version AS version,
          s.first_name AS first, s.last_name AS last
        FROM student_accounts a JOIN students s ON s.id = a.student_id
        WHERE a.username = ${username}
          AND NOT EXISTS (SELECT 1 FROM student_codes c WHERE c.student_id = a.student_id)`;
      const ok = await checkPw(pw, account ? account.pw : DUMMY_PW);
      if (!account || !account.active || !ok) {
        await failFor(sql, kU, 5);
        await failFor(sql, kI, 20);
        await logEvent(sql, { name: username }, 'auth', `Nesėkmingas mokinio prisijungimas: ${username}`);
        throw new HttpError(401, 'Neteisingas vartotojo vardas arba slaptažodis. Jei pamiršote slaptažodį, naudokite administratoriaus išduotą atkūrimo kodą.');
      }
      await sql`DELETE FROM login_attempts WHERE key = ANY(${keys}::text[])`;
      res.setHeader('Set-Cookie', studentCookie(account.id, Number(account.version)));
      await logEvent(sql, { id: account.id, name: [account.first, account.last].filter(Boolean).join(' ') }, 'auth', 'Mokinys prisijungė');
      return { ok: true };
    }

    case 'setup': {
      const code = normCode(body.code), usernameInput = str(body.username, 40).toLowerCase(), pw = String(body.password || '');
      if (code.length !== 8) throw new HttpError(400, 'Įveskite 8 simbolių kodą.');
      if (pw.length > 128) throw new HttpError(400, 'Slaptažodis negali būti ilgesnis nei 128 simboliai.');
      const kI = 'ip:' + ipOf(req);
      await lockedFor(sql, [kI]);
      const lookup = codeLookup(code);
      const [hit] = await sql`SELECT c.student_id AS id, a.username, s.first_name AS first, s.last_name AS last, s.email
        FROM student_codes c JOIN students s ON s.id = c.student_id
        LEFT JOIN student_accounts a ON a.student_id = c.student_id
        WHERE c.code_hash = ${lookup} AND c.created_at > now() - interval '90 days'`;
      if (!hit) {
        await failFor(sql, kI, 20);
        throw new HttpError(401, 'Neteisingas arba nebegaliojantis kodas. Paprašykite administratoriaus išduoti naują.');
      }
      const username = usernameInput || hit.username || '';
      if (!USERNAME_RE.test(username)) throw new HttpError(400, 'Vartotojo vardas turi būti 3–40 simbolių, be tarpų.');
      if (!pw) throw new HttpError(400, 'Įveskite naują slaptažodį.');
      const name = [hit.first, hit.last].filter(Boolean).join(' ');
      assertPassword(pw, { username, name, email: hit.email });
      const hash = await hashPw(pw);
      let saved;
      try {
        [saved] = await sql`WITH token AS (
            DELETE FROM student_codes WHERE student_id = ${hit.id} AND code_hash = ${lookup}
              AND created_at > now() - interval '90 days' RETURNING student_id
          )
          INSERT INTO student_accounts (student_id, username, pw, active, session_version)
          SELECT student_id, ${username}, ${hash}, true, 1 FROM token
          ON CONFLICT (student_id) DO UPDATE SET username = EXCLUDED.username, pw = EXCLUDED.pw,
            active = true, session_version = student_accounts.session_version + 1, updated_at = now()
          RETURNING student_id AS id, session_version AS version`;
      } catch (e) {
        if (/duplicate key|unique/i.test(String(e.message))) throw new HttpError(409, 'Toks vartotojo vardas jau naudojamas. Pasirinkite kitą.');
        throw e;
      }
      if (!saved) throw new HttpError(401, 'Kodas jau panaudotas arba nebegalioja. Paprašykite administratoriaus išduoti naują.');
      const clearKeys = hit.username ? [kI, 'student:' + hit.username] : [kI];
      await sql`DELETE FROM login_attempts WHERE key = ANY(${clearKeys}::text[])`;
      res.setHeader('Set-Cookie', studentCookie(saved.id, Number(saved.version)));
      await logEvent(sql, { id: hit.id, name }, 'auth', hit.username ? 'Mokinys atkūrė slaptažodį' : 'Mokinys susikūrė paskyrą');
      return { ok: true };
    }

    case 'logout': {
      const sid = await studentIdFor(sql, req);
      if (sid) {
        const [student] = await sql`SELECT first_name AS first, last_name AS last FROM students WHERE id = ${sid}`;
        if (student) await logEvent(sql, { id: sid, name: [student.first, student.last].filter(Boolean).join(' ') }, 'auth', 'Mokinys atsijungė');
      }
      res.setHeader('Set-Cookie', clearStudentCookie());
      return { ok: true };
    }

    case 'fast-check': {
      const sid = await studentIdFor(sql, req);
      if (!sid) throw new HttpError(401, 'Prisijunkite savo mokinio paskyra.');
      if (!await featureEnabled(sql, 'qr_fast_check')) throw new HttpError(403, 'QR Fast Check funkcija šiuo metu išjungta.');
      const sessionId = str(body.sessionId, 40);
      if (!ID_RE.test(sessionId)) throw new HttpError(400, 'Netinkamas susirinkimo kodas.');
      requireAttendanceQrToken(body.qrToken, 'session', sessionId);
      const [session] = await sql`SELECT ses.id, ses.d, a.id AS activity_id, a.class_id, c.name AS class_name, a.name AS activity_name
        FROM activity_sessions ses JOIN activities a ON a.id = ses.activity_id JOIN classes c ON c.id = a.class_id
        WHERE ses.id = ${sessionId}`;
      if (!session) throw new HttpError(404, 'Susirinkimas nerastas.');
      const [{ d }] = await sql`SELECT (now() AT TIME ZONE 'Europe/Vilnius')::date::text AS d`;
      if (session.d !== d) throw new HttpError(400, 'Greitasis patikrinimas galimas tik šios dienos susirinkimui.');
      await assertAttendanceUnlocked(sql, session.d, session.activity_id);
      const [eligible] = await sql`SELECT 1 AS x FROM student_classes sc
        WHERE sc.student_id = ${sid} AND sc.class_id = ${session.class_id}
          AND (NOT EXISTS (SELECT 1 FROM activity_students x WHERE x.activity_id = ${session.activity_id})
               OR EXISTS (SELECT 1 FROM activity_students x WHERE x.activity_id = ${session.activity_id} AND x.student_id = ${sid}))`;
      if (!eligible) throw new HttpError(403, 'Jūs nepriklausote šiam susirinkimui.');
      const [student] = await sql`SELECT first_name AS first, last_name AS last FROM students WHERE id = ${sid}`;
      const name = [student.first, student.last].filter(Boolean).join(' ');
      await sql.transaction([
        sql`INSERT INTO activity_records (session_id, student_id, s, n, by_name, by_id, marked_at)
          VALUES (${sessionId}, ${sid}, 'P', '', ${'QR: ' + name}, ${sid}, now())
          ON CONFLICT (session_id, student_id) DO UPDATE SET s = 'P',
            by_name = CASE WHEN activity_records.s IS DISTINCT FROM 'P' THEN EXCLUDED.by_name ELSE activity_records.by_name END,
            by_id = CASE WHEN activity_records.s IS DISTINCT FROM 'P' THEN EXCLUDED.by_id ELSE activity_records.by_id END,
            marked_at = CASE WHEN activity_records.s IS DISTINCT FROM 'P' THEN EXCLUDED.marked_at ELSE activity_records.marked_at END`,
        logQ(sql, { id: sid, name }, 'activities',
          `QR: pažymėtas lankomumas „${session.activity_name}“ · ${session.d}`, ['Būsena: Dalyvavo', `Komitetas: ${session.class_name}`], null),
      ]);
      return { ok: true, activityName: session.activity_name, date: session.d };
    }

    case 'fast-check-day': {
      const sid = await studentIdFor(sql, req);
      if (!sid) throw new HttpError(401, 'Prisijunkite savo mokinio paskyra.');
      if (!await featureEnabled(sql, 'qr_fast_check')) throw new HttpError(403, 'QR Fast Check funkcija šiuo metu išjungta.');
      const classId = str(body.classId, 40), d = str(body.date, 10);
      if (!ID_RE.test(classId) || !DATE_RE.test(d) || Number.isNaN(Date.parse(d + 'T00:00:00Z')) ||
          new Date(d + 'T00:00:00Z').toISOString().slice(0, 10) !== d) {
        throw new HttpError(400, 'Netinkamas lankomumo kodas.');
      }
      requireAttendanceQrToken(body.qrToken, 'day', classId, d);
      const [{ today }] = await sql`SELECT (now() AT TIME ZONE 'Europe/Vilnius')::date::text AS today`;
      if (d !== today) throw new HttpError(400, 'Dienos QR kodą galima naudoti tik šiandien.');
      await assertAttendanceUnlocked(sql, d);
      const [student] = await sql`SELECT s.first_name AS first, s.last_name AS last, c.name AS class_name
        FROM students s JOIN student_classes sc ON sc.student_id = s.id JOIN classes c ON c.id = sc.class_id
        WHERE s.id = ${sid} AND c.id = ${classId}`;
      if (!student) throw new HttpError(403, 'Jūs nepriklausote šiam komitetui.');
      const name = [student.first, student.last].filter(Boolean).join(' ');
      await sql.transaction([
        sql`INSERT INTO records (class_id, d, student_id, s, n, by_name, by_id, marked_at)
          VALUES (${classId}, ${d}, ${sid}, 'P', '', ${'QR: ' + name}, ${sid}, now())
          ON CONFLICT (class_id, d, student_id) DO UPDATE SET s = 'P',
            by_name = CASE WHEN records.s IS DISTINCT FROM 'P' THEN EXCLUDED.by_name ELSE records.by_name END,
            by_id = CASE WHEN records.s IS DISTINCT FROM 'P' THEN EXCLUDED.by_id ELSE records.by_id END,
            marked_at = CASE WHEN records.s IS DISTINCT FROM 'P' THEN EXCLUDED.marked_at ELSE records.marked_at END`,
        logQ(sql, { id: sid, name }, 'attendance',
          `QR: pažymėtas dienos lankomumas · ${d}`, [`Komitetas: ${student.class_name}`, 'Būsena: Dalyvavo'], null),
      ]);
      return { ok: true, className: student.class_name, date: d };
    }

    case 'excuse-submit': {
      const sid = await studentIdFor(sql, req);
      if (!sid) throw new HttpError(401, 'Prisijunkite savo mokinio paskyra, kad pateiktumėte pasiteisinimą.');
      const activitySessionId = str(body.activitySessionId, 40);
      const classId = str(body.classId, 40), d = str(body.d, 10), reason = str(body.reason, 1000);
      if (!reason) throw new HttpError(400, 'Parašykite pasiteisinimo priežastį.');
      let absence;
      if (activitySessionId) {
        if (!ID_RE.test(activitySessionId)) throw new HttpError(400, 'Pasirinkite tinkamą veiklą.');
        const [windowHours, beforeHours] = await Promise.all([activityExcuseWindowHours(sql), activityExcuseBeforeHours(sql)]);
        [absence] = await sql`SELECT s.first_name AS first, s.last_name AS last, c.name AS committee,
            a.name AS activity_name, ses.d, ses.id AS session_id, a.class_id
          FROM activity_sessions ses JOIN activities a ON a.id = ses.activity_id JOIN classes c ON c.id = a.class_id
          JOIN students s ON s.id = ${sid}
          WHERE ses.id = ${activitySessionId}
            AND a.class_id IN (SELECT class_id FROM student_classes WHERE student_id = ${sid})
            AND (NOT EXISTS (SELECT 1 FROM activity_students x WHERE x.activity_id = a.id)
                 OR EXISTS (SELECT 1 FROM activity_students x WHERE x.activity_id = a.id AND x.student_id = ${sid}))
            AND NOT EXISTS (SELECT 1 FROM activity_records ar WHERE ar.session_id = ses.id
              AND ar.student_id = ${sid} AND ar.s NOT IN ('', 'A'))
            AND now() >= (((ses.d || ' ' || COALESCE(NULLIF(ses.t_from, ''), '00:00'))::timestamp AT TIME ZONE 'Europe/Vilnius')
              - (${beforeHours} * interval '1 hour'))
            AND now() <= (((ses.d || ' ' || COALESCE(NULLIF(ses.t_to, ''), '23:59'))::timestamp AT TIME ZONE 'Europe/Vilnius')
              + (${windowHours} * interval '1 hour'))`;
        if (!absence) throw new HttpError(400, 'Veiklos pasiteisinimo terminas baigėsi arba šiai veiklai pasiteisinti negalima.');
      } else {
        if (!ID_RE.test(classId) || !DATE_RE.test(d) || Number.isNaN(Date.parse(d + 'T00:00:00Z')) || new Date(d + 'T00:00:00Z').toISOString().slice(0, 10) !== d) {
          throw new HttpError(400, 'Pasirinkite tinkamą praleidimo datą.');
        }
        [absence] = await sql`SELECT s.first_name AS first, s.last_name AS last, c.name AS committee FROM records r
          JOIN student_classes sc ON sc.student_id = r.student_id AND sc.class_id = r.class_id
          JOIN students s ON s.id = r.student_id JOIN classes c ON c.id = r.class_id
          WHERE r.student_id = ${sid} AND r.class_id = ${classId} AND r.d = ${d} AND r.s = 'A'`;
        if (!absence) throw new HttpError(400, 'Pasiteisinti galima tik jau pažymėtą praleidimą.');
      }
      let request;
      try {
        [request] = activitySessionId
          ? await sql`INSERT INTO student_excuses (id, student_id, class_id, d, reason, session_id)
              VALUES (${newId('e')}, ${sid}, ${absence.class_id}, ${absence.d}, ${reason}, ${activitySessionId}) RETURNING id`
          : await sql`INSERT INTO student_excuses (id, student_id, class_id, d, reason)
              VALUES (${newId('e')}, ${sid}, ${classId}, ${d}, ${reason}) RETURNING id`;
      } catch (e) {
        if (/duplicate key|unique/i.test(String(e.message))) throw new HttpError(409, 'Šiam praleidimui jau pateiktas laukiantis pasiteisinimas.');
        throw e;
      }
      try {
        const recipients = await sql`SELECT DISTINCT u.email FROM users u JOIN roles r ON r.id = u.role_id
          WHERE u.active AND u.notify_excuses_email AND u.email <> '' AND (u.role_id = 'superadmin' OR r.perms @> '["excuses.view"]'::jsonb)
            AND (u.role_id = 'superadmin' OR r.perms @> '["classes.all"]'::jsonb OR u.class_ids IS NULL OR u.class_ids ? ${classId})`;
        if (recipients.length) {
          const base = (process.env.PUBLIC_URL || `https://${req.headers['x-forwarded-host'] || req.headers.host}`).replace(/\/+$/, '');
          const name = [absence.first, absence.last].filter(Boolean).join(' ');
          const text = `Pateiktas naujas mokinio pasiteisinimas.\n\nMokinys: ${name}\nKomitetas: ${absence.committee}\n${absence.activity_name ? `Veikla: ${absence.activity_name}\n` : ''}Data: ${absence.d || d}\n\nPeržiūrėkite prašymą: ${base}/`;
          try {
            const tx = transport();
            for (const recipient of recipients) {
              try { await sendMail(tx, recipient.email, 'Naujas mokinio pasiteisinimas', text); }
              catch (e) { console.error('student excuse notification email', recipient.email, e.message); }
            }
          } catch (e) { console.error('student excuse notification email', e.message); }
        }
      } catch (e) { console.error('student excuse notification', request.id, e.message); }
      await logEvent(sql, { id: sid, name: [absence.first, absence.last].filter(Boolean).join(' ') }, 'students',
        `Pateiktas pasiteisinimas · ${absence.d || d}`, [`Komitetas: ${absence.committee}`, ...(absence.activity_name ? [`Veikla: ${absence.activity_name}`] : []), 'Priežastis saugoma pasiteisinimų skiltyje']);
      return { ok: true, id: request.id };
    }

    case 'excuse-update': {
      const sid = await studentIdFor(sql, req);
      if (!sid) throw new HttpError(401, 'Prisijunkite savo mokinio paskyra.');
      if (!await pendingExcuseChangesEnabled(sql)) throw new HttpError(403, 'Pasiteisinimo keitimas šiuo metu išjungtas.');
      const id = str(body.id, 40), reason = str(body.reason, 1000).trim();
      if (!ID_RE.test(id) || !reason) throw new HttpError(400, 'Parašykite pasiteisinimo priežastį.');
      const [updated] = await sql`UPDATE student_excuses SET reason = ${reason}
        WHERE id = ${id} AND student_id = ${sid} AND status = 'pending'
        RETURNING id, d`;
      if (!updated) throw new HttpError(409, 'Prašymas jau apdorotas arba jo nėra.');
      const [student] = await sql`SELECT first_name AS first, last_name AS last FROM students WHERE id = ${sid}`;
      await logEvent(sql, { id: sid, name: [student.first, student.last].filter(Boolean).join(' ') }, 'students',
        `Pakeista laukiančio pasiteisinimo priežastis · ${updated.d}`);
      return { ok: true };
    }

    case 'excuse-cancel': {
      const sid = await studentIdFor(sql, req);
      if (!sid) throw new HttpError(401, 'Prisijunkite savo mokinio paskyra.');
      if (!await pendingExcuseChangesEnabled(sql)) throw new HttpError(403, 'Pasiteisinimo atšaukimas šiuo metu išjungtas.');
      const id = str(body.id, 40);
      if (!ID_RE.test(id)) throw new HttpError(400, 'Netinkamas pasiteisinimas.');
      const [updated] = await sql`UPDATE student_excuses SET status = 'cancelled'
        WHERE id = ${id} AND student_id = ${sid} AND status = 'pending'
        RETURNING id, d`;
      if (!updated) throw new HttpError(409, 'Prašymas jau apdorotas arba jo nėra.');
      const [student] = await sql`SELECT first_name AS first, last_name AS last FROM students WHERE id = ${sid}`;
      await logEvent(sql, { id: sid, name: [student.first, student.last].filter(Boolean).join(' ') }, 'students',
        `Atšauktas laukiančio pasiteisinimo prašymas · ${updated.d}`);
      return { ok: true };
    }

    case 'excuses': {
      const me = await getUser(req); requirePerm(me, 'excuses.view');
      const scope = excuseScope(me, body.all === true), status = str(body.status, 16);
      if (status && !['pending', 'approved', 'rejected'].includes(status)) throw new HttpError(400, 'Netinkamas būsenos filtras.');
      const rows = await sql`SELECT e.id, e.session_id AS "sessionId", a.name AS "activityName",
          e.student_id AS "studentId", s.first_name AS first, s.last_name AS last,
          s.grade, e.class_id AS "classId", c.name AS "className", e.d, e.reason, e.status,
          e.created_at AS "createdAt", e.decided_at AS "decidedAt",
          COALESCE(NULLIF(u.name, ''), e.decided_by_name) AS reviewer, e.decision_reason AS "decisionReason"
        FROM student_excuses e JOIN students s ON s.id = e.student_id JOIN classes c ON c.id = e.class_id
        LEFT JOIN activity_sessions ses ON ses.id = e.session_id
        LEFT JOIN activities a ON a.id = ses.activity_id
        LEFT JOIN users u ON u.id = e.decided_by
        WHERE (${scope}::text[] IS NULL OR e.class_id = ANY(${scope}::text[]))
          AND (${status}::text = '' OR e.status = ${status})
        ORDER BY CASE WHEN e.status = 'pending' THEN 0 ELSE 1 END, e.d DESC, e.created_at DESC LIMIT 500`;
      const [prefs] = await sql`SELECT notify_excuses_app AS "inApp", notify_excuses_email AS email
        FROM users WHERE id = ${me.id}`;
      await logEvent(sql, me, 'students', 'Peržiūrėti mokinių pasiteisinimai', [`Būsena: ${status || 'visos'}`, `Rasta įrašų: ${rows.length}`]);
      return { excuses: rows, notificationPreferences: prefs };
    }

    case 'excuse-notification-settings': {
      const me = await getUser(req); requirePerm(me, 'excuses.view');
      if (typeof body.inApp !== 'boolean' || typeof body.email !== 'boolean') {
        throw new HttpError(400, 'Pasirinkite, kuriuos pranešimus norite gauti.');
      }
      const [prefs] = await sql`UPDATE users SET notify_excuses_app = ${body.inApp},
          notify_excuses_email = ${body.email}
        WHERE id = ${me.id}
        RETURNING notify_excuses_app AS "inApp", notify_excuses_email AS email`;
      await logEvent(sql, me, 'auth', 'Pakeisti pasiteisinimų pranešimų nustatymai',
        [`Programėlėje: ${prefs.inApp ? 'įjungti' : 'išjungti'}`, `El. paštu: ${prefs.email ? 'įjungti' : 'išjungti'}`]);
      return { notificationPreferences: prefs };
    }

    case 'excuse-notification-test': {
      const me = await getUser(req); requirePerm(me, 'excuses.view');
      if (!EMAIL_RE.test(String(me.email || '').trim())) {
        throw new HttpError(400, 'Paskyroje nurodykite galiojantį el. pašto adresą.');
      }
      const [prefs] = await sql`SELECT notify_excuses_email AS enabled FROM users WHERE id = ${me.id}`;
      if (!prefs.enabled) throw new HttpError(400, 'Pirmiausia įjunkite el. pašto pranešimus.');
      try {
        await sendMail(transport(), me.email, 'Bandomasis pasiteisinimų pranešimas',
          'El. pašto pranešimai apie naujus mokinių pasiteisinimus veikia.');
      } catch (e) {
        console.error('student excuse test email', me.id, e.message);
        throw new HttpError(502, 'Bandomojo laiško išsiųsti nepavyko. Patikrinkite el. pašto serverio nustatymus.');
      }
      await logEvent(sql, me, 'email', 'Išsiųstas bandomasis pasiteisinimų pranešimas');
      return { ok: true };
    }

    case 'excuse-notifications': {
      const me = await getUser(req); requirePerm(me, 'excuses.view');
      const scope = excuseScope(me, body.all === true);
      const since = body.since == null ? '' : str(body.since, 40);
      if (since && !Number.isFinite(Date.parse(since))) {
        throw new HttpError(400, 'Netinkamas pranešimų laikas.');
      }
      const [{ checkedAt }] = await sql`SELECT now() AS "checkedAt"`;
      const checkedAtIso = new Date(checkedAt).toISOString();
      const [prefs] = await sql`SELECT notify_excuses_app AS "notifyApp" FROM users WHERE id = ${me.id}`;
      const [count] = await sql`SELECT count(*)::int AS "pendingCount" FROM student_excuses
        WHERE status = 'pending' AND (${scope}::text[] IS NULL OR class_id = ANY(${scope}::text[]))`;
      const newExcuses = since ? await sql`SELECT e.id, s.first_name AS first, s.last_name AS last, e.d,
          e.created_at AS "createdAt"
        FROM student_excuses e JOIN students s ON s.id = e.student_id
        WHERE e.created_at > ${new Date(since).toISOString()}::timestamptz AND e.created_at <= ${checkedAtIso}::timestamptz
          AND (${scope}::text[] IS NULL OR e.class_id = ANY(${scope}::text[]))
        ORDER BY e.created_at
        LIMIT 100` : [];
      return {
        pendingCount: count.pendingCount,
        notifyApp: prefs.notifyApp,
        newExcuses: newExcuses.map((x) => ({ id: x.id, name: [x.first, x.last].filter(Boolean).join(' '), d: x.d })),
        checkedAt: checkedAtIso,
      };
    }

    case 'excuse-decision': {
      const me = await getUser(req);
      requirePerm(me, 'excuses.view');
      requirePerm(me, 'excuses.decide');
      const id = str(body.id, 40), decision = str(body.decision, 16), reason = str(body.reason, 500);
      if (!ID_RE.test(id) || !['approve', 'reject'].includes(decision)) throw new HttpError(400, 'Netinkamas pasiteisinimas.');
      if (decision === 'reject' && !reason) throw new HttpError(400, 'Atmetant parašykite atmetimo priežastį.');
      const scope = excuseScope(me, body.all === true);
      let result;
      if (decision === 'approve') {
        const [pendingExcuse] = await sql`SELECT e.d, e.class_id AS "classId", ses.activity_id AS "activityId"
          FROM student_excuses e LEFT JOIN activity_sessions ses ON ses.id = e.session_id
          WHERE e.id = ${id} AND e.status = 'pending'
            AND (${scope}::text[] IS NULL OR e.class_id = ANY(${scope}::text[]))`;
        if (pendingExcuse) await assertAttendanceUnlocked(sql, pendingExcuse.d, pendingExcuse.activityId);
        [result] = await sql`WITH pending AS MATERIALIZED (
            SELECT id, student_id, class_id, d, reason, session_id FROM student_excuses
            WHERE id = ${id} AND status = 'pending'
              AND (${scope}::text[] IS NULL OR class_id = ANY(${scope}::text[]))
            FOR UPDATE
          ), changed AS (
            UPDATE records r SET s = 'E', n = p.reason, by_name = ${me.name}, by_id = ${me.id}, marked_at = now()
            FROM pending p WHERE p.session_id IS NULL
              AND r.student_id = p.student_id AND r.class_id = p.class_id AND r.d = p.d AND r.s = 'A'
            RETURNING r.student_id
          ), activity_changed AS (
            INSERT INTO activity_records (session_id, student_id, s, n, by_name, by_id, marked_at)
            SELECT p.session_id, p.student_id, 'E', p.reason, ${me.name}, ${me.id}, now()
            FROM pending p WHERE p.session_id IS NOT NULL
            ON CONFLICT (session_id, student_id) DO UPDATE SET s = 'E', n = EXCLUDED.n,
              by_name = EXCLUDED.by_name, by_id = EXCLUDED.by_id, marked_at = EXCLUDED.marked_at
            WHERE activity_records.s IN ('', 'A')
            RETURNING student_id
          ), already_excused AS (
            SELECT p.student_id FROM pending p
            WHERE (p.session_id IS NULL AND EXISTS (
              SELECT 1 FROM records r
              WHERE r.student_id = p.student_id AND r.class_id = p.class_id AND r.d = p.d AND r.s = 'E'
            )) OR (p.session_id IS NOT NULL AND EXISTS (
              SELECT 1 FROM activity_records ar
              WHERE ar.session_id = p.session_id AND ar.student_id = p.student_id AND ar.s = 'E'
            ))
          ), decided AS (
            UPDATE student_excuses e SET status = 'approved', decided_at = now(), decided_by = ${me.id},
              decided_by_name = ${me.name}, decision_reason = ''
            FROM pending p WHERE e.id = p.id AND e.status = 'pending'
              AND (EXISTS (SELECT 1 FROM changed) OR EXISTS (SELECT 1 FROM activity_changed)
                OR EXISTS (SELECT 1 FROM already_excused))
            RETURNING e.id, e.student_id, e.class_id, e.d
          ) SELECT * FROM decided`;
      } else {
        [result] = await sql`UPDATE student_excuses SET status = 'rejected', decided_at = now(), decided_by = ${me.id},
            decided_by_name = ${me.name}, decision_reason = ${reason}
          WHERE id = ${id} AND status = 'pending'
            AND (${scope}::text[] IS NULL OR class_id = ANY(${scope}::text[]))
          RETURNING id, student_id, class_id, d`;
      }
      if (!result) throw new HttpError(409, decision === 'approve'
        ? 'Pasiteisinimas jau apdorotas arba lankomumas nebeleidžia jo patvirtinti.'
        : 'Pasiteisinimas jau apdorotas arba jo nėra.');
      await logEvent(sql, me, 'students', `Pasiteisinimas ${decision === 'approve' ? 'patvirtintas' : 'atmestas'} · ${result.d}`,
        [decision === 'approve' ? 'Pažymėta kaip pateisinta' : `Atmetimo priežastis: ${reason}`]);
      return { ok: true };
    }

    /* ----- darbuotojai, turintys leidimą ----- */
    case 'status': {
      const me = await getUser(req); requirePerm(me, 'students.access');
      const scope = me.classIds;
      const rows = await sql`SELECT s.id, c.sent_at AS "sentAt", c.created_at AS "createdAt",
          COALESCE(c.created_at > now() - interval '90 days', false) AS valid, c.code_enc AS enc,
          a.username, a.student_id IS NOT NULL AS "hasAccount", COALESCE(a.active, false) AS active
        FROM students s
        LEFT JOIN student_codes c ON c.student_id = s.id
        LEFT JOIN student_accounts a ON a.student_id = s.id
        WHERE ${scope}::text[] IS NULL OR EXISTS (SELECT 1 FROM student_classes sc WHERE sc.student_id = s.id AND sc.class_id = ANY(${scope}::text[]))`;
      await logEvent(sql, me, 'email', 'Peržiūrėta mokinių paskyrų ir kodų būsena', [`Mokinių: ${rows.length}`]);
      return { codes: Object.fromEntries(rows.map((r) => [r.id, {
        sentAt: r.sentAt, createdAt: r.createdAt, valid: r.valid, code: r.enc ? decCode(r.enc) : '',
        username: r.username || '', hasAccount: r.hasAccount, active: r.active,
      }])) };
    }

    case 'issue': {
      const me = await getUser(req); requirePerm(me, 'students.access');
      const send = body.send !== false;
      const ids = [...new Set((Array.isArray(body.ids) ? body.ids : []).map(String).filter((x) => ID_RE.test(x)))];
      if (!ids.length) throw new HttpError(400, 'Nepasirinkta mokinių.');
      const max = send ? MAX_BATCH : MAX_CREATE;
      if (ids.length > max) throw new HttpError(400, `Vienu metu galima apdoroti ne daugiau kaip ${max} mokinių.`);
      const scope = me.classIds;
      const rows = await sql`SELECT s.id, s.first_name AS first, s.last_name AS last, s.email FROM students s
        WHERE s.id = ANY(${ids}::text[]) AND (${scope}::text[] IS NULL OR EXISTS
          (SELECT 1 FROM student_classes sc WHERE sc.student_id = s.id AND sc.class_id = ANY(${scope}::text[])))`;
      const base = (process.env.PUBLIC_URL || ('https://' + req.headers.host)).replace(/\/+$/, '');
      const created = [], sent = [], failed = [], skipped = [];
      const found = new Set(rows.map((r) => r.id));
      ids.forEach((id) => { if (!found.has(id)) skipped.push({ id, name: '?', reason: 'mokinys nerastas arba nėra prieigos' }); });
      const tx = send && rows.some((s) => EMAIL_RE.test((s.email || '').trim())) ? transport() : null;
      /* Kodai kuriami paeiliui (unikalumas užtikrinamas duomenų bazės indeksu); laiškai siunčiami po 3 vienu metu. */
      const mails = [];
      for (const s of rows) {
        const name = [s.first, s.last].filter(Boolean).join(' ') || '?';
        let code = '', ok = false;
        for (let k = 0; k < 6 && !ok; k++) {
          code = newCode();
          try {
            await sql`WITH saved AS (
                INSERT INTO student_codes (student_id, code_hash, code_enc, created_at, sent_at, created_by_name)
                VALUES (${s.id}, ${codeLookup(code)}, ${encCode(code)}, now(), NULL, ${me.name})
                ON CONFLICT (student_id) DO UPDATE SET code_hash = EXCLUDED.code_hash, code_enc = EXCLUDED.code_enc,
                  created_at = now(), sent_at = NULL, created_by_name = EXCLUDED.created_by_name
                RETURNING student_id
              )
              UPDATE student_accounts SET active = true, session_version = session_version + 1, updated_at = now()
              WHERE student_id IN (SELECT student_id FROM saved)`;
            ok = true;
          } catch (e) { if (!/duplicate key|unique/i.test(String(e.message))) { failed.push({ id: s.id, name, error: 'nepavyko sukurti kodo' }); console.error('student code', e); break; } }
        }
        if (!ok) { if (!failed.some((f) => f.id === s.id)) failed.push({ id: s.id, name, error: 'nepavyko sukurti unikalaus kodo' }); continue; }
        created.push({ id: s.id, name });
        const to = (s.email || '').trim();
        if (send) {
          if (!EMAIL_RE.test(to)) skipped.push({ id: s.id, name, reason: 'kodas sukurtas, bet nėra el. pašto laiškui' });
          else mails.push({ s, name, to, code });
        }
      }
      for (let i = 0; i < mails.length; i += 3) {
        await Promise.all(mails.slice(i, i + 3).map(async ({ s, name, to, code }) => {
          try {
            const text = `Sveiki, ${s.first || ''}!\n\nČia jūsų vienkartinis mokinio paskyros sukūrimo arba slaptažodžio atkūrimo kodas:\n\n` +
              `Kodas: ${showCode(code)}\nPuslapis: ${base}/\n\n` +
              `Atidarykite puslapį ir skiltyje „Pirmą kartą / pamiršau slaptažodį“ įveskite kodą bei nustatykite slaptažodį. Jei paskyrą jau turite, vartotojo vardą galite palikti tuščią. Kodas galioja 90 dienų ir panaudojamas vieną kartą. Atkūrimo kodas laikinai išjungia seną prisijungimą. Nesidalinkite juo su kitais. Jei šio laiško nelaukėte, tiesiog jo nepaisykite.\n\nMokinių taryba`;
            await sendMail(tx, to, 'Mokinio paskyros kodas', text);
            await sql`UPDATE student_codes SET sent_at = now() WHERE student_id = ${s.id}`;
            sent.push({ id: s.id, name });
          } catch (e) {
            console.error('student code mail', s.id, e.message);
            failed.push({ id: s.id, name, error: 'kodas sukurtas, bet laiško išsiųsti nepavyko: ' + String(e.response || e.message || 'SMTP klaida').slice(0, 120) });
          }
        }));
      }
      if (created.length || failed.length) {
        await logEvent(sql, me, 'email', `Mokinių paskyros kodai: sukurta ${created.length}${send ? `, laiškų išsiųsta ${sent.length}` : ''}${failed.length ? `, klaidų ${failed.length}` : ''}`,
          [...created.map((x) => 'Sukurtas kodas: ' + x.name), ...failed.map((x) => `Klaida: ${x.name} (${x.error})`)]);
      }
      return { ok: true, created, sent, failed, skipped };
    }

    case 'revoke': {
      const me = await getUser(req); requirePerm(me, 'students.access');
      const ids = [...new Set((Array.isArray(body.ids) ? body.ids : []).map(String).filter((x) => ID_RE.test(x)))].slice(0, 500);
      if (!ids.length) throw new HttpError(400, 'Nepasirinkta mokinių.');
      const scope = me.classIds;
      const [result] = await sql`WITH removed AS (
          DELETE FROM student_codes c WHERE c.student_id = ANY(${ids}::text[]) AND (${scope}::text[] IS NULL OR EXISTS
            (SELECT 1 FROM student_classes sc WHERE sc.student_id = c.student_id AND sc.class_id = ANY(${scope}::text[])))
          RETURNING c.student_id
        ), disabled AS (
          UPDATE student_accounts a SET active = false, session_version = session_version + 1, updated_at = now()
          WHERE a.student_id = ANY(${ids}::text[]) AND (${scope}::text[] IS NULL OR EXISTS
            (SELECT 1 FROM student_classes sc WHERE sc.student_id = a.student_id AND sc.class_id = ANY(${scope}::text[])))
          RETURNING a.student_id
        )
        SELECT ((SELECT count(*) FROM disabled) + (SELECT count(*) FROM removed r
          WHERE NOT EXISTS (SELECT 1 FROM disabled d WHERE d.student_id = r.student_id)))::int AS revoked`;
      if (result.revoked) await logEvent(sql, me, 'email', `Atšaukta mokinių prieiga: ${result.revoked}`);
      return { ok: true, revoked: result.revoked };
    }

    case 'revoke-all': {
      const me = await getUser(req); requirePerm(me, 'students.access');
      const scope = me.classIds;
      const [result] = await sql`WITH removed AS (
          DELETE FROM student_codes c WHERE (${scope}::text[] IS NULL OR EXISTS
            (SELECT 1 FROM student_classes sc WHERE sc.student_id = c.student_id AND sc.class_id = ANY(${scope}::text[])))
          RETURNING c.student_id
        ), disabled AS (
          UPDATE student_accounts a SET active = false, session_version = session_version + 1, updated_at = now()
          WHERE (${scope}::text[] IS NULL OR EXISTS
            (SELECT 1 FROM student_classes sc WHERE sc.student_id = a.student_id AND sc.class_id = ANY(${scope}::text[])))
          RETURNING a.student_id
        )
        SELECT ((SELECT count(*) FROM disabled) + (SELECT count(*) FROM removed r
          WHERE NOT EXISTS (SELECT 1 FROM disabled d WHERE d.student_id = r.student_id)))::int AS revoked`;
      if (result.revoked) await logEvent(sql, me, 'email', `Atšaukta visų mokinių paskyrų prieiga: ${result.revoked}`);
      return { ok: true, revoked: result.revoked };
    }

    /* ----- profilio nuotraukos ----- */
    case 'photo-save': {
      const me = await getUser(req); requirePerm(me, 'students.photo');
      const id = str(body.id, 40);
      const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(body.image || ''));
      if (!ID_RE.test(id) || !m) throw new HttpError(400, 'Netinkama nuotrauka.');
      if (m[1].length > MAX_PHOTO) throw new HttpError(400, 'Nuotrauka per didelė.');
      if (Buffer.from(m[1].slice(0, 8), 'base64')[0] !== 0xff) throw new HttpError(400, 'Netinkama nuotrauka (reikia JPEG).');
      const scope = me.classIds;
      const [s] = await sql`SELECT s.id, s.first_name AS first, s.last_name AS last FROM students s WHERE s.id = ${id} AND (${scope}::text[] IS NULL OR EXISTS
        (SELECT 1 FROM student_classes sc WHERE sc.student_id = s.id AND sc.class_id = ANY(${scope}::text[])))`;
      if (!s) throw new HttpError(404, 'Mokinys nerastas arba nėra prieigos.');
      await sql`INSERT INTO student_photos (student_id, data, updated_at) VALUES (${id}, ${m[1]}, now())
        ON CONFLICT (student_id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`;
      await logEvent(sql, me, 'students', `Pakeista mokinio nuotrauka: ${[s.first, s.last].filter(Boolean).join(' ')}`);
      return { ok: true };
    }
    case 'photo-delete': {
      const me = await getUser(req); requirePerm(me, 'students.photo');
      const id = str(body.id, 40);
      if (!ID_RE.test(id)) throw new HttpError(400, 'Netinkami duomenys.');
      const scope = me.classIds;
      const [student] = await sql`SELECT first_name AS first, last_name AS last FROM students s WHERE s.id = ${id}
        AND (${scope}::text[] IS NULL OR EXISTS (SELECT 1 FROM student_classes sc WHERE sc.student_id = s.id AND sc.class_id = ANY(${scope}::text[])))`;
      const gone = await sql`DELETE FROM student_photos p WHERE p.student_id = ${id} AND (${scope}::text[] IS NULL OR EXISTS
        (SELECT 1 FROM student_classes sc WHERE sc.student_id = p.student_id AND sc.class_id = ANY(${scope}::text[]))) RETURNING p.student_id`;
      if (gone.length) {
        await logEvent(sql, me, 'students', `Pašalinta mokinio nuotrauka: ${student ? [student.first, student.last].filter(Boolean).join(' ') : id}`);
      }
      return { ok: true };
    }

    default:
      throw new HttpError(400, 'Nežinomas veiksmas.');
  }
});
