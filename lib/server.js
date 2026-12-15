/* Bendras serverio kodas: duomenų bazė, sesijos, slaptažodžiai, leidimai. */
import { neon } from '@neondatabase/serverless';
import crypto from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(crypto.scrypt);

export class HttpError extends Error {
  constructor(status, message, extra) { super(message); this.status = status; this.extra = extra; }
}

/* Visi įmontuoti leidimai (turi sutapti su PERMS faile auth.js). */
export const BUILTIN_PERMS = [
  'dashboard.view', 'calendar.all', 'attendance.view', 'attendance.mark',
  'students.view', 'students.edit', 'students.delete', 'students.import',
  'classes.manage', 'classes.all', 'reports.view', 'reports.export',
  'data.view', 'data.backup', 'data.restore', 'data.wipe',
  'users.manage', 'roles.manage',
  'logs.view', 'logs.undo', 'logs.clear',
  'attendance.free',
  'attendance.limit.override',
  'attendance.day.lock',
  'activities.view', 'activities.create', 'activities.edit', 'activities.delete', 'activities.mark', 'activities.report', 'activities.past',
  'tools.view', 'tools.save',
  'students.access', 'students.photo',
  'register.view', 'register.edit', 'register.void', 'register.delete',
  'excuses.view', 'excuses.decide', 'excuses.seeall',
  'qr.use', 'features.manage',
];
const VIEW_PERMS = ['dashboard.view', 'attendance.view', 'students.view', 'reports.view', 'data.view', 'activities.view'];

/* ---------- duomenų bazė ---------- */
let _sql = null;
export function db() {
  const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;
  if (!url) throw new HttpError(500, 'Duomenų bazė nesukonfigūruota: trūksta DATABASE_URL (žr. README).');
  return (_sql ??= neon(url));
}

let ready = null;
/* Schemos versija: kai ji jau įrašyta, visas lentelių kūrimas / perėjimai praleidžiami (vienas greitas užklausimas
   vietoj kelių dešimčių) – tai ženkliai pagreitina kiekvieną „šaltą“ serverio paleidimą. Keičiant schemą, padidinkite SCHEMA_V. */
const SCHEMA_V = 'v30-attendance-day-locks';
export function ensureSchema() {
  return (ready ??= (async () => {
    const sql = db();
    try {
      const [m] = await sql`SELECT val FROM app_meta WHERE key = 'schema_version'`;
      if (m && m.val === SCHEMA_V) return;
    } catch (e) { /* lentelės dar nėra – vykdome pilną paruošimą */ }
    await sql`CREATE TABLE IF NOT EXISTS roles (
      id text PRIMARY KEY, name text NOT NULL, system boolean NOT NULL DEFAULT false, perms jsonb NOT NULL DEFAULT '[]'::jsonb)`;
    await sql`CREATE TABLE IF NOT EXISTS custom_perms (key text PRIMARY KEY, label text NOT NULL)`;
    await sql`CREATE TABLE IF NOT EXISTS users (
      id text PRIMARY KEY, name text NOT NULL, username text NOT NULL UNIQUE,
      role_id text NOT NULL REFERENCES roles(id), active boolean NOT NULL DEFAULT true,
      pw text NOT NULL, class_ids jsonb, created_at timestamptz NOT NULL DEFAULT now())`;
    await sql`CREATE TABLE IF NOT EXISTS login_attempts (
      key text PRIMARY KEY, count int NOT NULL DEFAULT 0, locked_until timestamptz)`;
    await sql`CREATE TABLE IF NOT EXISTS classes (id text PRIMARY KEY, name text NOT NULL)`;
    await sql`CREATE TABLE IF NOT EXISTS students (
      id text PRIMARY KEY,
      first_name text NOT NULL DEFAULT '', last_name text NOT NULL DEFAULT '',
      email text NOT NULL DEFAULT '', parent_email text NOT NULL DEFAULT '', notes text NOT NULL DEFAULT '', grade text NOT NULL DEFAULT '')`;
    await sql`ALTER TABLE students ADD COLUMN IF NOT EXISTS grade text NOT NULL DEFAULT ''`; /* mokinio klasė (pvz. 7A) */
    /* Mokinys gali priklausyti keliems komitetams, todėl ryšys saugomas atskiroje lentelėje. */
    await sql`CREATE TABLE IF NOT EXISTS student_classes (
      student_id text NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      class_id text NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
      PRIMARY KEY (student_id, class_id))`;
    /* Perėjimas iš senos versijos (vienas students.class_id): perkeliame ryšius ir pašaliname seną stulpelį. */
    const [legacy] = await sql`SELECT 1 AS x FROM information_schema.columns WHERE table_name = 'students' AND column_name = 'class_id'`;
    if (legacy) {
      await sql`INSERT INTO student_classes (student_id, class_id) SELECT id, class_id FROM students WHERE class_id IS NOT NULL ON CONFLICT DO NOTHING`;
      await sql`ALTER TABLE students DROP COLUMN class_id`;
    }
    await sql`CREATE TABLE IF NOT EXISTS records (
      class_id text NOT NULL, d text NOT NULL, student_id text NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      s text NOT NULL DEFAULT '', n text NOT NULL DEFAULT '', PRIMARY KEY (class_id, d, student_id))`;
    await sql`CREATE TABLE IF NOT EXISTS logs (
      id bigserial PRIMARY KEY, ts timestamptz NOT NULL DEFAULT now(), user_id text, user_name text NOT NULL DEFAULT '',
      kind text NOT NULL DEFAULT '', summary text NOT NULL, details jsonb NOT NULL DEFAULT '[]'::jsonb,
      undo jsonb, undone boolean NOT NULL DEFAULT false)`;
    await sql`CREATE INDEX IF NOT EXISTS logs_ts_idx ON logs (ts DESC)`;
    await sql`CREATE TABLE IF NOT EXISTS backups (
      id bigserial PRIMARY KEY, day date NOT NULL, kind text NOT NULL DEFAULT 'auto',
      created_at timestamptz NOT NULL DEFAULT now(), data jsonb NOT NULL)`;
    await sql`CREATE UNIQUE INDEX IF NOT EXISTS backups_auto_day ON backups (day) WHERE kind = 'auto'`;
    await sql`CREATE TABLE IF NOT EXISTS attendance_limit_overrides (
      id text PRIMARY KEY, requester_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      requester_name text NOT NULL, class_id text NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
      day date NOT NULL, reason text NOT NULL, status text NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'approved', 'rejected')),
      created_at timestamptz NOT NULL DEFAULT now(), decided_by text REFERENCES users(id) ON DELETE SET NULL,
      decided_by_name text NOT NULL DEFAULT '', decided_at timestamptz)`;
    await sql`ALTER TABLE attendance_limit_overrides DROP CONSTRAINT IF EXISTS attendance_limit_overrides_status_check`;
    await sql`ALTER TABLE attendance_limit_overrides ADD CONSTRAINT attendance_limit_overrides_status_check
      CHECK (status IN ('pending', 'approved', 'rejected', 'revoked'))`;
    await sql`CREATE INDEX IF NOT EXISTS attendance_limit_overrides_user_day
      ON attendance_limit_overrides (requester_id, class_id, day, status)`;
    await sql`CREATE UNIQUE INDEX IF NOT EXISTS attendance_limit_overrides_pending
      ON attendance_limit_overrides (requester_id, class_id, day) WHERE status = 'pending'`;
    /* Perėjimas iš senos versijos: pridedamas klasių priskyrimas, o esamos rolės išlaiko prieigą prie visų klasių. */
    const [col] = await sql`SELECT 1 AS x FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'class_ids'`;
    if (!col) {
      await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS class_ids jsonb`;
      await sql`UPDATE roles SET perms = perms || '["classes.all"]'::jsonb WHERE NOT system AND NOT (perms @> '["classes.all"]'::jsonb)`;
    }
    /* ---------- veiklos ---------- */
    await sql`CREATE TABLE IF NOT EXISTS app_meta (key text PRIMARY KEY, val text NOT NULL DEFAULT '')`;
    await sql`CREATE TABLE IF NOT EXISTS activities (
      id text PRIMARY KEY, class_id text NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
      name text NOT NULL, description text NOT NULL DEFAULT '', place text NOT NULL DEFAULT '',
      teacher_id text REFERENCES users(id) ON DELETE SET NULL, teacher_name text NOT NULL DEFAULT '',
      created_by text, created_at timestamptz NOT NULL DEFAULT now())`;
    await sql`CREATE INDEX IF NOT EXISTS activities_class_idx ON activities (class_id)`;
    /* Tuščias dalyvių sąrašas = visi komiteto mokiniai. */
    await sql`CREATE TABLE IF NOT EXISTS activity_students (
      activity_id text NOT NULL REFERENCES activities(id) ON DELETE CASCADE,
      student_id text NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      PRIMARY KEY (activity_id, student_id))`;
    await sql`CREATE TABLE IF NOT EXISTS activity_sessions (
      id text PRIMARY KEY, activity_id text NOT NULL REFERENCES activities(id) ON DELETE CASCADE,
      d text NOT NULL, t_from text NOT NULL DEFAULT '', t_to text NOT NULL DEFAULT '', note text NOT NULL DEFAULT '')`;
    await sql`CREATE INDEX IF NOT EXISTS activity_sessions_act_idx ON activity_sessions (activity_id)`;
    await sql`CREATE INDEX IF NOT EXISTS activity_sessions_d_idx ON activity_sessions (d)`;
    await sql`CREATE TABLE IF NOT EXISTS attendance_day_locks (
      id text PRIMARY KEY, scope text NOT NULL CHECK (scope IN ('day', 'activity')), day date NOT NULL,
      activity_id text REFERENCES activities(id) ON DELETE CASCADE,
      locked_by text REFERENCES users(id) ON DELETE SET NULL, locked_by_name text NOT NULL DEFAULT '',
      locked_at timestamptz NOT NULL DEFAULT now(),
      unlock_requester_id text REFERENCES users(id) ON DELETE SET NULL,
      unlock_requester_name text NOT NULL DEFAULT '', unlock_reason text NOT NULL DEFAULT '',
      unlock_requested_at timestamptz,
      CHECK ((scope = 'day' AND activity_id IS NULL) OR (scope = 'activity' AND activity_id IS NOT NULL)))`;
    await sql`CREATE UNIQUE INDEX IF NOT EXISTS attendance_day_locks_day_idx
      ON attendance_day_locks (day) WHERE scope = 'day'`;
    await sql`CREATE UNIQUE INDEX IF NOT EXISTS attendance_day_locks_activity_idx
      ON attendance_day_locks (activity_id, day) WHERE scope = 'activity'`;
    await sql`CREATE INDEX IF NOT EXISTS attendance_day_locks_unlock_idx
      ON attendance_day_locks (unlock_requested_at DESC) WHERE unlock_requested_at IS NOT NULL`;
    await sql`CREATE TABLE IF NOT EXISTS activity_records (
      session_id text NOT NULL REFERENCES activity_sessions(id) ON DELETE CASCADE,
      student_id text NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      s text NOT NULL DEFAULT '', n text NOT NULL DEFAULT '', PRIMARY KEY (session_id, student_id))`;
    /* Vienkartinis perėjimas: esamos rolės išlaiko dabartines galimybes (matyti veiklas, žymėti, žymėti dieną be veiklos). */
    const [permsDone] = await sql`SELECT 1 AS x FROM app_meta WHERE key = 'activities_perms_v1'`;
    if (!permsDone) {
      await sql`UPDATE roles SET perms = perms || '["activities.view"]'::jsonb WHERE NOT system AND perms @> '["attendance.view"]'::jsonb AND NOT (perms @> '["activities.view"]'::jsonb)`;
      await sql`UPDATE roles SET perms = perms || '["activities.mark","attendance.free"]'::jsonb WHERE NOT system AND perms @> '["attendance.mark"]'::jsonb AND NOT (perms @> '["activities.mark"]'::jsonb)`;
      await sql`INSERT INTO app_meta (key, val) VALUES ('activities_perms_v1', now()::text) ON CONFLICT DO NOTHING`;
    }
    /* ---------- įrankiai ---------- */
    await sql`CREATE TABLE IF NOT EXISTS saved_groups (
      id text PRIMARY KEY, class_id text NOT NULL REFERENCES classes(id) ON DELETE CASCADE, name text NOT NULL, data jsonb NOT NULL,
      created_by text, created_by_name text NOT NULL DEFAULT '', created_at timestamptz NOT NULL DEFAULT now())`;
    await sql`CREATE TABLE IF NOT EXISTS list_templates (
      id text PRIMARY KEY, name text NOT NULL, data jsonb NOT NULL,
      created_by text, created_by_name text NOT NULL DEFAULT '', updated_at timestamptz NOT NULL DEFAULT now())`;
    /* ---------- mokinių paskyros ir vienkartiniai nustatymo / atkūrimo kodai ---------- */
    await sql`CREATE TABLE IF NOT EXISTS student_codes (
      student_id text PRIMARY KEY REFERENCES students(id) ON DELETE CASCADE,
      code_hash text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), sent_at timestamptz,
      created_by_name text NOT NULL DEFAULT '')`;
    /* Vienkartinis kodas saugomas maiša ir laikinai užšifruotas, kad jį būtų galima perduoti mokiniui. */
    await sql`ALTER TABLE student_codes ADD COLUMN IF NOT EXISTS code_enc text NOT NULL DEFAULT ''`;
    await sql`CREATE UNIQUE INDEX IF NOT EXISTS student_codes_hash_idx ON student_codes (code_hash)`;
    await sql`CREATE TABLE IF NOT EXISTS student_accounts (
      student_id text PRIMARY KEY REFERENCES students(id) ON DELETE CASCADE,
      username text NOT NULL UNIQUE, pw text NOT NULL, active boolean NOT NULL DEFAULT true,
      session_version int NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now())`;
    await sql`CREATE TABLE IF NOT EXISTS student_excuses (
      id text PRIMARY KEY, student_id text NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      class_id text NOT NULL REFERENCES classes(id) ON DELETE CASCADE, d text NOT NULL,
      reason text NOT NULL, status text NOT NULL DEFAULT 'pending',
      created_at timestamptz NOT NULL DEFAULT now(), decided_at timestamptz,
      decided_by text REFERENCES users(id) ON DELETE SET NULL, decided_by_name text NOT NULL DEFAULT '',
      decision_reason text NOT NULL DEFAULT '')`;
    await sql`ALTER TABLE student_excuses ADD COLUMN IF NOT EXISTS session_id text REFERENCES activity_sessions(id) ON DELETE CASCADE`;
    await sql`DROP INDEX IF EXISTS student_excuses_pending_idx`;
    await sql`CREATE UNIQUE INDEX IF NOT EXISTS student_excuses_pending_day_idx
      ON student_excuses (student_id, class_id, d) WHERE status = 'pending' AND session_id IS NULL`;
    await sql`CREATE UNIQUE INDEX IF NOT EXISTS student_excuses_pending_activity_idx
      ON student_excuses (student_id, session_id) WHERE status = 'pending' AND session_id IS NOT NULL`;
    await sql`CREATE INDEX IF NOT EXISTS student_excuses_status_idx ON student_excuses (status, created_at DESC)`;
    /* Kas ir kada pažymėjo lankomumą (rodoma mokiniui); senesnių žymų žymėtojas nežinomas. */
    await sql`ALTER TABLE records ADD COLUMN IF NOT EXISTS by_name text NOT NULL DEFAULT ''`;
    await sql`ALTER TABLE records ADD COLUMN IF NOT EXISTS marked_at timestamptz`;
    await sql`ALTER TABLE records ADD COLUMN IF NOT EXISTS by_id text NOT NULL DEFAULT ''`;
    await sql`ALTER TABLE activity_records ADD COLUMN IF NOT EXISTS by_id text NOT NULL DEFAULT ''`;
    await sql`ALTER TABLE activity_records ADD COLUMN IF NOT EXISTS by_name text NOT NULL DEFAULT ''`;
    await sql`ALTER TABLE activity_records ADD COLUMN IF NOT EXISTS marked_at timestamptz`;
    /* Mokinių profilio nuotraukos (256×256 JPEG, base64). */
    await sql`CREATE TABLE IF NOT EXISTS student_photos (
      student_id text PRIMARY KEY REFERENCES students(id) ON DELETE CASCADE,
      data text NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())`;
    /* Vartotojo el. paštas (prisijungimo duomenims išsiųsti) ir „privalo pakeisti slaptažodį“ žymė. */
    await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS email text NOT NULL DEFAULT ''`;
    await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change boolean NOT NULL DEFAULT false`;
    await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS pw_changed_at timestamptz`;
    await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS notify_excuses_app boolean NOT NULL DEFAULT true`;
    await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS notify_excuses_email boolean NOT NULL DEFAULT true`;
    /* Passkey (WebAuthn): prisijungimas kompiuterio / telefono biometrija. */
    await sql`CREATE TABLE IF NOT EXISTS passkeys (
      id text PRIMARY KEY, user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      pub text NOT NULL, alg int NOT NULL, counter bigint NOT NULL DEFAULT 0, name text NOT NULL DEFAULT '',
      created_at timestamptz NOT NULL DEFAULT now(), last_used timestamptz)`;
    await sql`CREATE INDEX IF NOT EXISTS passkeys_user ON passkeys(user_id)`;
    /* REGISTRAS: sistemos numeris (sys_no, bendras), dokumento numeris pagal tipą ir metus, kam, dėl ko (reasons – pažymėti punktai). */
    await sql`CREATE TABLE IF NOT EXISTS register_entries (
      id text PRIMARY KEY, sys_no int NOT NULL UNIQUE, kind text NOT NULL, year int NOT NULL, seq int NOT NULL, doc_no text NOT NULL,
      doc_date date NOT NULL, student_id text, student_name text NOT NULL DEFAULT '', grade text NOT NULL DEFAULT '',
      reasons text[] NOT NULL DEFAULT '{}', details text NOT NULL DEFAULT '', valid_until date,
      status text NOT NULL DEFAULT 'active', void_reason text NOT NULL DEFAULT '',
      created_by text, created_by_name text NOT NULL DEFAULT '', created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (kind, year, seq))`;
    await sql`CREATE INDEX IF NOT EXISTS register_student ON register_entries(student_id)`;
    /* Registras: numeris gali būti įrašytas rankiniu būdu (seq gali būti tuščias), dokumento Nr. unikalus. */
    await sql`ALTER TABLE register_entries ALTER COLUMN seq DROP NOT NULL`;
    await sql`ALTER TABLE register_entries DROP CONSTRAINT IF EXISTS register_entries_kind_year_seq_key`;
    await sql`CREATE UNIQUE INDEX IF NOT EXISTS register_docno ON register_entries(doc_no)`;
    /* Vartotojo pasirinktas išvaizdos stilius (tik jam pačiam). */
    await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS ui_skin text NOT NULL DEFAULT ''`;
    /* Darbuotojų (vartotojų) profilio nuotraukos. */
    await sql`CREATE TABLE IF NOT EXISTS user_photos (
      user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      data text NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())`;
    const [toolsDone] = await sql`SELECT 1 AS x FROM app_meta WHERE key = 'tools_perms_v1'`;
    if (!toolsDone) {
      await sql`UPDATE roles SET perms = perms || '["tools.view"]'::jsonb WHERE NOT system AND perms @> '["attendance.view"]'::jsonb AND NOT (perms @> '["tools.view"]'::jsonb)`;
      await sql`UPDATE roles SET perms = perms || '["tools.save"]'::jsonb WHERE NOT system AND perms @> '["attendance.mark"]'::jsonb AND NOT (perms @> '["tools.save"]'::jsonb)`;
      await sql`INSERT INTO app_meta (key, val) VALUES ('tools_perms_v1', now()::text) ON CONFLICT DO NOTHING`;
    }
    const [excusesPermsDone] = await sql`SELECT 1 AS x FROM app_meta WHERE key = 'excuses_perms_v1'`;
    if (!excusesPermsDone) {
      await sql`UPDATE roles SET perms = perms || '["excuses.view","excuses.decide"]'::jsonb
        WHERE NOT system AND perms @> '["students.access"]'::jsonb`;
      await sql`INSERT INTO app_meta (key, val) VALUES ('excuses_perms_v1', now()::text) ON CONFLICT DO NOTHING`;
    }
    const roles = [
      ['superadmin', 'Superadministratorius', true, []],
      ['teacher', 'Mokytojas', false, ['dashboard.view', 'attendance.view', 'attendance.mark', 'attendance.free', 'students.view', 'reports.view', 'classes.all', 'activities.view', 'activities.mark', 'tools.view', 'tools.save']],
      ['viewer', 'Stebėtojas', false, ['dashboard.view', 'attendance.view', 'students.view', 'reports.view', 'classes.all', 'activities.view', 'tools.view']],
    ];
    for (const [id, name, system, perms] of roles) {
      await sql`INSERT INTO roles (id, name, system, perms) VALUES (${id}, ${name}, ${system}, ${JSON.stringify(perms)}::jsonb) ON CONFLICT (id) DO NOTHING`;
    }
    /* ---------- našumo indeksai ---------- */
    await sql`CREATE INDEX IF NOT EXISTS student_classes_class_idx ON student_classes (class_id)`;
    await sql`CREATE INDEX IF NOT EXISTS records_student_idx ON records (student_id)`;
    await sql`CREATE INDEX IF NOT EXISTS activity_students_student_idx ON activity_students (student_id)`;
    await sql`CREATE INDEX IF NOT EXISTS activity_records_student_idx ON activity_records (student_id)`;
    await sql`CREATE INDEX IF NOT EXISTS logs_undone_idx ON logs (id) WHERE undone`;
    await sql`INSERT INTO app_meta (key, val) VALUES ('schema_version', ${SCHEMA_V}) ON CONFLICT (key) DO UPDATE SET val = EXCLUDED.val`;
  })().catch((e) => { ready = null; throw e; }));
}

/* ---------- slaptažodžiai (scrypt) ---------- */
export async function hashPw(pw) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(pw, salt, 64);
  return `s1$${salt.toString('hex')}$${key.toString('hex')}`;
}
export async function checkPw(pw, stored) {
  const [v, saltHex, keyHex] = String(stored || '').split('$');
  if (v !== 's1' || !saltHex || !keyHex) return false;
  const key = await scrypt(pw, Buffer.from(saltHex, 'hex'), 64);
  const want = Buffer.from(keyHex, 'hex');
  return key.length === want.length && crypto.timingSafeEqual(key, want);
}
export const DUMMY_PW = 's1$' + '00'.repeat(16) + '$' + '00'.repeat(64);

/* ---------- slaptažodžių politika ----------
   BDAR (32 str.) reikalauja „tinkamų saugumo priemonių“, bet konkrečių taisyklių nenurodo. Taikoma praktika pagal NIST SP 800-63B / VDAI rekomendacijas:
   bent 12 simbolių, bent 3 iš 4 simbolių tipų (arba 16+ simbolių frazė), be vardo / pavardės / vartotojo vardo ir be labai paplitusių slaptažodžių.
   Ta pati logika dubliuojama naršyklėje (auth.js, pwIssues) – keiskite abi vietas kartu. */
const COMMON_PW = ['password', 'passw0rd', 'slaptazodis', 'slaptažodis', 'qwertyuiop', 'qwerty123', 'iloveyou', 'letmein', 'welcome', 'admin123', 'administrator', 'lietuva', 'lankomumas', 'taryba', 'dgtaryba', 'gimnazija', 'mokinys', 'mokytojas', 'abc123', 'monkey', 'dragon', 'football', 'master', 'sunshine'];
const plain = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
export function passwordIssues(pw, ctx = {}) {
  pw = String(pw || '');
  const out = [];
  if (pw.length < 12) out.push('bent 12 simbolių');
  if (pw.length > 128) out.push('ne ilgesnis kaip 128 simboliai');
  const kinds = [/\p{Ll}/u, /\p{Lu}/u, /\d/, /[^\p{L}\p{N}]/u].filter((r) => r.test(pw)).length;
  if (pw.length < 16 && kinds < 3) out.push('bent 3 iš 4: mažosios, didžiosios raidės, skaičiai, ženklai (arba 16+ simbolių frazė)');
  const low = plain(pw);
  const bits = [ctx.username, ...String(ctx.name || '').split(/\s+/), String(ctx.email || '').split('@')[0]].map(plain).filter((x) => x.length >= 3);
  if (bits.some((b) => low.includes(b))) out.push('negali turėti vardo, pavardės, vartotojo vardo ar el. pašto pradžios');
  if (COMMON_PW.some((c) => low.includes(plain(c))) || /(.)\1{4,}/.test(pw) || /(?:0123|1234|2345|3456|4567|5678|6789|qwert|asdfg|zxcvb)/.test(low)) out.push('per lengvai atspėjamas (paplitęs žodis ar seka)');
  return out;
}
export function assertPassword(pw, ctx) {
  const bad = passwordIssues(pw, ctx);
  if (bad.length) throw new HttpError(400, 'Slaptažodis per silpnas: ' + bad.join('; ') + '.');
}
/* Atsitiktinis laikinas slaptažodis (16 simbolių, visi tipai, be painiojamų ženklų). */
export function genPassword() {
  const sets = ['abcdefghijkmnpqrstuvwxyz', 'ABCDEFGHJKLMNPQRSTUVWXYZ', '23456789', '!@#$%*-_+=?'];
  const all = sets.join('');
  const pick = (s) => s[crypto.randomInt(s.length)];
  const a = sets.map(pick);
  while (a.length < 16) a.push(pick(all));
  for (let i = a.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; }
  return a.join('');
}

/* ---------- sesija (pasirašytas slapukas) ---------- */
function secret() {
  const s = process.env.SESSION_SECRET;
  if (!s || s.length < 16) throw new HttpError(500, 'Trūksta aplinkos kintamojo SESSION_SECRET (bent 16 simbolių, žr. README).');
  return s;
}
const sign = (p) => crypto.createHmac('sha256', secret()).update(p).digest('base64url');

/* Trumpalaikis pasirašytas žetonas (WebAuthn iššūkiui – serveris nieko nesaugo). */
export function makeToken(data, ttlMs) {
  const p = Buffer.from(JSON.stringify({ ...data, e: Date.now() + ttlMs })).toString('base64url');
  return `${p}.${sign(p)}`;
}
export function readToken(t) {
  const [p, s] = String(t || '').split('.');
  if (!p || !s || s !== sign(p)) return null;
  try { const d = JSON.parse(Buffer.from(p, 'base64url').toString()); return d.e > Date.now() ? d : null; } catch { return null; }
}

export function sessionCookie(uid, remember) {
  const exp = Date.now() + (remember ? 30 : 1) * 86400000;
  const p = Buffer.from(JSON.stringify({ u: uid, e: exp })).toString('base64url');
  return `sid=${p}.${sign(p)}; HttpOnly; Secure; SameSite=Lax; Path=/${remember ? '; Max-Age=' + 30 * 86400 : ''}`;
}
export const clearCookie = () => 'sid=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0';

function readSid(req) {
  const m = /(?:^|;\s*)sid=([^;]+)/.exec(req.headers.cookie || '');
  if (!m) return null;
  const [p, sig] = m[1].split('.');
  if (!p || !sig) return null;
  const want = sign(p);
  if (sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return null;
  try {
    const o = JSON.parse(Buffer.from(p, 'base64url').toString());
    return o.e > Date.now() ? o.u : null;
  } catch (e) { return null; }
}

/* ---------- mokinio sesija ir vienkartiniai paskyros kodai ---------- */
/* Mokinio slapukas (stid) atskiras nuo darbuotojo (sid): su juo galima pasiekti tik /api/student ir tik savo duomenis. */
const STUDENT_DAYS = 30;
export function studentCookie(studentId, version) {
  const p = Buffer.from(JSON.stringify({ s: studentId, v: version, e: Date.now() + STUDENT_DAYS * 86400000 })).toString('base64url');
  return `stid=${p}.${sign(p)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${STUDENT_DAYS * 86400}`;
}
export const clearStudentCookie = () => 'stid=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0';
export function readStudentSession(req) {
  const m = /(?:^|;\s*)stid=([^;]+)/.exec(req.headers.cookie || '');
  if (!m) return null;
  const [p, sig] = m[1].split('.');
  if (!p || !sig) return null;
  const want = sign(p);
  if (sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return null;
  try {
    const o = JSON.parse(Buffer.from(p, 'base64url').toString());
    return o.e > Date.now() && Number.isInteger(o.v) ? { id: o.s, version: o.v } : null;
  } catch (e) { return null; }
}
export async function studentIdFor(sql, req) {
  const session = readStudentSession(req);
  if (!session) return null;
  const [account] = await sql`SELECT session_version AS version FROM student_accounts
    WHERE student_id = ${session.id} AND active`;
  return account && Number(account.version) === session.version ? session.id : null;
}
/* Kodas DB saugomas dviem būdais: paieškos maiša (prisijungimui) ir užšifruotas AES-256-GCM (kad leidimą turintis darbuotojas galėtų jį pamatyti).
   Raktas gaunamas iš SESSION_SECRET, todėl vien iš duomenų bazės kodų perskaityti negalima. */
export const codeLookup = (code) => crypto.createHmac('sha256', secret()).update('lookup:' + code).digest('hex');
const codeKey = () => crypto.createHash('sha256').update('codes:' + secret()).digest();
export function encCode(code) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', codeKey(), iv);
  const ct = Buffer.concat([c.update(code, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}
export function decCode(enc) {
  try {
    const b = Buffer.from(String(enc || ''), 'base64');
    if (b.length < 29) return '';
    const d = crypto.createDecipheriv('aes-256-gcm', codeKey(), b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
  } catch (e) { return ''; }
}
export function safeEq(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/* Vartotojo nuotraukos versija (0 – nuotraukos nėra); prijungiama prie vartotojo atsakymų. */
export async function withPhoto(sql, u) {
  if (!u) return u;
  const [r] = await sql`SELECT extract(epoch FROM updated_at)::bigint AS t FROM user_photos WHERE user_id = ${u.id}`;
  return { ...u, photo: r ? Number(r.t) : 0 };
}
export const publicUser = (u) => u && ({ id: u.id, name: u.name, username: u.username, roleId: u.roleId, roleName: u.roleName, perms: u.perms, classIds: u.classIds, assignedClassIds: u.assignedClassIds, photo: u.photo || 0, mustChange: !!u.mustChange, email: u.email || '', skin: u.skin || '' });

/* Dabartinis vartotojas imamas iš DB kiekvieną kartą, todėl leidimų pakeitimai ir išjungimas galioja iškart. */
export async function getUser(req) {
  const uid = readSid(req);
  return uid ? userById(uid) : null;
}
export async function userById(uid) {
  const sql = db();
  const [r] = await sql`SELECT u.id, u.name, u.username, u.email, u.ui_skin, u.must_change, u.role_id, u.active, u.class_ids, r.name AS role_name, r.perms
    FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = ${uid}`;
  if (!r || !r.active) return null;
  const perms = r.role_id === 'superadmin' ? '*' : (r.perms || []);
  /* classIds: null = mato visas klases, masyvas = tik šias klases */
  const all = perms === '*' || perms.includes('classes.all');
  const assignedClassIds = Array.isArray(r.class_ids) ? r.class_ids : [];
  return { id: r.id, name: r.name, username: r.username, email: r.email || '', skin: r.ui_skin || '', mustChange: !!r.must_change, roleId: r.role_id, roleName: r.role_name, perms, classIds: all ? null : assignedClassIds, assignedClassIds };
}

export const can = (u, p) => !!u && (u.perms === '*' || u.perms.includes(p));
export const canAny = (u, list) => list.some((p) => can(u, p));
export const canView = (u) => canAny(u, VIEW_PERMS);
/* Vartotojas, kuriam nustatyta „privalo pakeisti slaptažodį“, nieko kito daryti negali, kol jo nepakeičia (allowMust – tik slaptažodžio keitimui). */
export function requireUser(u, allowMust = false) {
  if (!u) throw new HttpError(401, 'Sesija baigėsi. Prisijunkite iš naujo.');
  if (u.mustChange && !allowMust) throw new HttpError(403, 'Pirmiausia pakeiskite slaptažodį.', { mustChange: true });
  return u;
}
export function requirePerm(u, ...perms) {
  requireUser(u);
  if (!canAny(u, perms)) throw new HttpError(403, 'Neturite teisės atlikti šio veiksmo.');
}

export function excuseScope(u, all = false) {
  if (all) {
    if (!can(u, 'excuses.seeall')) throw new HttpError(403, 'Neturite teisės matyti pasiteisinimų iš visų komitetų.');
    return null;
  }
  return Array.isArray(u.assignedClassIds) ? u.assignedClassIds : [];
}

export async function featureEnabled(sql, key) {
  const [row] = await sql`SELECT val FROM app_meta WHERE key = ${'feature:' + key}`;
  return !!row && row.val === 'true';
}

export async function activityExcuseWindowHours(sql) {
  const [row] = await sql`SELECT val FROM app_meta WHERE key = 'feature:activity_excuse_window_hours'`;
  if (!row) return 0;
  const hours = Number(row.val);
  if (!Number.isInteger(hours) || hours < 0 || hours > 8760) throw new Error('Netinkamas veiklų pasiteisinimo terminas duomenų bazėje.');
  return hours;
}

export async function activityExcuseBeforeHours(sql) {
  const [row] = await sql`SELECT val FROM app_meta WHERE key = 'feature:activity_excuse_before_hours'`;
  if (!row) return 0;
  const hours = Number(row.val);
  if (!Number.isInteger(hours) || hours < 0 || hours > 8760) throw new Error('Netinkamas veiklų pasiteisinimo terminas duomenų bazėje.');
  return hours;
}

export async function pendingExcuseChangesEnabled(sql) {
  const [row] = await sql`SELECT val FROM app_meta WHERE key = 'feature:student_excuse_pending_changes'`;
  return !row || row.val === 'true';
}

export async function pastActivityEditDays(sql) {
  const [row] = await sql`SELECT val FROM app_meta WHERE key = 'feature:past_activity_edit_days'`;
  if (!row || row.val === 'unlimited') return null;
  const days = Number(row.val);
  if (!Number.isInteger(days) || days < 0 || days > 3650) throw new Error('Netinkamas praėjusių veiklų taisymo terminas duomenų bazėje.');
  return days;
}

export async function hasApprovedAttendanceLimitOverride(sql, userId, classId, day) {
  const [row] = await sql`SELECT 1 AS x FROM attendance_limit_overrides
    WHERE requester_id = ${userId} AND class_id = ${classId} AND day = ${day}::date AND status = 'approved' LIMIT 1`;
  return !!row;
}

export async function approvedAttendanceLimitOverrideKeys(sql, userId, items) {
  if (!items.length) return new Set();
  const rows = await sql`SELECT DISTINCT t.class_id AS "classId", t.day::text AS date
    FROM unnest(${items.map((x) => x.c)}::text[], ${items.map((x) => x.d)}::date[]) AS t(class_id, day)
    JOIN attendance_limit_overrides o ON o.class_id = t.class_id AND o.day = t.day
      AND o.requester_id = ${userId} AND o.status = 'approved'`;
  return new Set(rows.map((x) => `${x.classId}|${x.date}`));
}

export async function attendanceLimitOverridesForUser(sql, me) {
  return sql`SELECT class_id AS "classId", day::text AS date, status, reason
    FROM attendance_limit_overrides
    WHERE requester_id = ${me.id} AND status IN ('pending', 'approved')
      AND (${me.classIds}::text[] IS NULL OR class_id = ANY(${me.classIds}::text[]))
    ORDER BY created_at DESC`;
}

export async function attendanceLocksForUser(sql, me) {
  return sql`SELECT l.id, l.scope, l.day::text AS date, l.activity_id AS "activityId",
      l.unlock_requested_at IS NOT NULL AS "unlockPending"
    FROM attendance_day_locks l LEFT JOIN activities a ON a.id = l.activity_id
    WHERE l.scope = 'day'
      OR (l.scope = 'activity' AND (${me.classIds}::text[] IS NULL OR a.class_id = ANY(${me.classIds}::text[])))
    ORDER BY l.day DESC, l.scope`;
}

export async function assertAttendanceUnlocked(sql, day, activityId = null) {
  const days = Array.isArray(day) ? day : [day];
  if (!days.length) return;
  const [lock] = await sql`SELECT 1 AS x FROM attendance_day_locks
    WHERE day = ANY(${days}::date[])
      AND (scope = 'day' OR (${activityId}::text IS NOT NULL AND scope = 'activity' AND activity_id = ${activityId}))
    LIMIT 1`;
  if (lock) throw new HttpError(423, 'Šis lankomumas užrakintas. Paprašykite superadministratoriaus atrakinti.');
}

/* ---------- apvalkalas ---------- */
export function handler(fn) {
  return async (req, res) => {
    try {
      if (req.method !== 'GET' && req.method !== 'POST') throw new HttpError(405, 'Metodas neleidžiamas.');
      if (req.method === 'POST') {
        const o = req.headers.origin;
        if (o) { let h = ''; try { h = new URL(o).host; } catch (e) { /* ignore */ } if (h !== req.headers.host) throw new HttpError(403, 'Netinkama užklausos kilmė.'); }
      }
      await ensureSchema();
      const out = await fn(req, res, req.body && typeof req.body === 'object' ? req.body : {});
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json(out ?? { ok: true });
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (!(e instanceof HttpError)) console.error(e);
      res.setHeader('Cache-Control', 'no-store');
      res.status(status).json({ error: e instanceof HttpError ? e.message : 'Serverio klaida. Bandykite dar kartą.', ...(e instanceof HttpError && e.extra ? e.extra : {}) });
    }
  };
}

export const newId = (prefix = '') => prefix + crypto.randomBytes(8).toString('hex');
export const USERNAME_RE = /^[\p{L}\p{N}._-]{3,40}$/u;
export const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);

/* ---------- LOG (pakeitimų istorija) ---------- */
const logDetails = (details) => {
  const rows = Array.isArray(details) ? details
    : details && typeof details === 'object' ? Object.entries(details).map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
      : details ? [details] : [];
  return rows.slice(0, 80).map((x) => String(x).slice(0, 300));
};
const logRow = (who, kind, summary, details, undo) => [
  who && who.id ? who.id : null, who && who.name ? who.name : '', kind, String(summary).slice(0, 500),
  JSON.stringify(logDetails(details)), undo ? JSON.stringify(undo) : null,
];
/* Užklausa, kurią galima įdėti į transakciją kartu su pakeitimu. */
export function logQ(sql, who, kind, summary, details, undo) {
  const [u, n, k, s, d, un] = logRow(who, kind, summary, details, undo);
  return sql`INSERT INTO logs (user_id, user_name, kind, summary, details, undo) VALUES (${u}, ${n}, ${k}, ${s}, ${d}::jsonb, ${un}::jsonb)`;
}
/* Atskiras įrašas; LOG klaida niekada nenutraukia pagrindinio veiksmo. */
export async function logEvent(sql, who, kind, summary, details) {
  try { await logQ(sql, who, kind, summary, details, null); } catch (e) { console.error('log', e); }
}

/* ---------- pilna duomenų būsena ir atsarginės kopijos ---------- */
export async function fullState(sql, ids = null) {
  const [classes, students, links, records] = await Promise.all([
    sql`SELECT id, name FROM classes WHERE (${ids}::text[] IS NULL OR id = ANY(${ids}::text[])) ORDER BY name`,
    sql`SELECT s.id, s.first_name AS first, s.last_name AS last, s.email, s.parent_email AS "parentEmail", s.notes, s.grade FROM students s
        WHERE ${ids}::text[] IS NULL OR EXISTS (SELECT 1 FROM student_classes sc WHERE sc.student_id = s.id AND sc.class_id = ANY(${ids}::text[]))`,
    sql`SELECT student_id AS sid, class_id AS cid FROM student_classes WHERE (${ids}::text[] IS NULL OR class_id = ANY(${ids}::text[]))`,
    sql`SELECT class_id AS c, d, student_id AS sid, s, n FROM records WHERE (${ids}::text[] IS NULL OR class_id = ANY(${ids}::text[]))`,
  ]);
  const m = new Map();
  links.forEach((l) => { if (!m.has(l.sid)) m.set(l.sid, []); m.get(l.sid).push(l.cid); });
  return { classes, students: students.map((s) => ({ ...s, classIds: m.get(s.id) || [] })), records };
}

/* Duomenų versija: pigus patikrinimas „ar kas nors pasikeitė?“. Kiekvienas pakeitimas (lib/ops.js) toje pačioje
   transakcijoje įrašo LOG eilutę, todėl didžiausias logs.id pasikeičia po bet kokio pakeitimo.
   Atšaukimai (undone), LOG valymas, mokinių / komitetų pridėjimas ar trynimas taip pat pakeičia versiją. */
export async function dataVersion(sql) {
  const [r] = await sql`SELECT
    COALESCE((SELECT max(id) FROM logs), 0)::text AS l,
    (SELECT count(*) FROM logs WHERE undone)::text AS u,
    (SELECT count(*) FROM classes)::text AS c,
    (SELECT count(*) FROM students)::text AS s,
    (SELECT count(*) FROM student_classes)::text AS sc,
    (SELECT count(*)::text || ':' || COALESCE(max(extract(epoch FROM updated_at))::bigint, 0)::text FROM student_photos) AS ph`;
  return [r.l, r.u, r.c, r.s, r.sc, r.ph].join('.');
}

/* Veiklų duomenys atsarginei kopijai (įrašoma į kopijos JSON kaip „activities“). */
export async function activitiesDump(sql) {
  const [activities, students, sessions, records] = await Promise.all([
    sql`SELECT id, class_id AS "classId", name, description, place, teacher_id AS "teacherId", teacher_name AS "teacherName" FROM activities ORDER BY name`,
    sql`SELECT activity_id AS aid, student_id AS sid FROM activity_students`,
    sql`SELECT id, activity_id AS aid, d, t_from AS "from", t_to AS "to", note FROM activity_sessions ORDER BY d`,
    sql`SELECT session_id AS ssid, student_id AS sid, s, n FROM activity_records`,
  ]);
  return { activities, students, sessions, records };
}

export async function makeBackup(sql, kind = 'auto', who = null) {
  const data = await fullState(sql, null);
  if (kind === 'auto' && !data.classes.length && !data.students.length) return null;
  try { data.activities = await activitiesDump(sql); } catch (e) { console.error('activities dump', e); }
  const rows = await sql`INSERT INTO backups (day, kind, data) VALUES ((now() AT TIME ZONE 'Europe/Vilnius')::date, ${kind}, ${JSON.stringify(data)}::jsonb)
    ON CONFLICT (day) WHERE kind = 'auto' DO NOTHING RETURNING id`;
  if (!rows.length) return null;
  await sql`DELETE FROM backups WHERE created_at < now() - interval '30 days'`;
  await logEvent(sql, who, 'backup', kind === 'auto' ? 'Sukurta automatinė dienos atsarginė kopija' : 'Sukurta atsarginė kopija serveryje',
    [`Komitetų: ${data.classes.length}`, `Mokinių: ${data.students.length}`, `Lankomumo žymų: ${data.records.length}`]);
  return rows[0].id;
}

/* Atsarginė kopija kartą per dieną: pagrindinis būdas – Vercel Cron (vercel.json), čia – atsarginis variantas, jei cron neveikia. */
let backupDay = null;
export async function dailyBackup(sql) {
  const day = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Vilnius' });
  if (backupDay === day) return;
  const [ex] = await sql`SELECT 1 AS x FROM backups WHERE kind = 'auto' AND day = (now() AT TIME ZONE 'Europe/Vilnius')::date`;
  if (!ex) await makeBackup(sql, 'auto');
  backupDay = day;
}