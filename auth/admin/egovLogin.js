const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const egovService = require('../../library/egov/egovService');
const { getCollection } = require('../../db/mongodb/controller');
const { connectRedis, redisClient } = require('../../library/redist/redist');
const { writeAudit } = require('../../library/logbook/auditLog');
const { syncKepalaUkpbjForLogin } = require('../../library/logbook/syncKepalaUkpbj');

const FAIL_LIMIT = 5;
const FAIL_WINDOW_SEC = 15 * 60;

function getClientIp(req) {
  return req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip || 'unknown';
}

async function checkRateLimit(identifier, ip) {
  try {
    await connectRedis();
    const userCount = Number(await redisClient.get(`lb_login_fail:${identifier}`)) || 0;
    const ipCount = Number(await redisClient.get(`lb_login_fail_ip:${ip}`)) || 0;
    return userCount >= FAIL_LIMIT || ipCount >= FAIL_LIMIT * 3;
  } catch {
    return false;
  }
}

async function recordFailure(identifier, ip) {
  try {
    await connectRedis();
    const uKey = `lb_login_fail:${identifier}`;
    const iKey = `lb_login_fail_ip:${ip}`;
    const uCount = await redisClient.incr(uKey);
    if (uCount === 1) await redisClient.expire(uKey, FAIL_WINDOW_SEC);
    const iCount = await redisClient.incr(iKey);
    if (iCount === 1) await redisClient.expire(iKey, FAIL_WINDOW_SEC);
  } catch {
    // ignore redis error
  }
}

async function clearFailure(identifier) {
  try {
    await connectRedis();
    await redisClient.del(`lb_login_fail:${identifier}`);
  } catch {
    // ignore
  }
}

function signJwtAsync(payload, expiresInSeconds) {
  return new Promise((resolve, reject) => {
    jwt.sign(
      payload,
      process.env.TOKEN_SECRET,
      { expiresIn: expiresInSeconds },
      (err, token) => {
        if (err) return reject(err);
        resolve(token);
      }
    );
  });
}

/**
 * Mencoba autentikasi via E-Gov.
 * Mengembalikan true jika respons sudah dikirim ke client,
 * atau false jika harus fallback ke loginLokal().
 */
async function tryEgovLogin(req, res, request, options = {}) {
  const identifier = String(request.username || '').trim();
  const passwordPlain = String(request.password || '');
  const ip = getClientIp(req);

  if (!identifier || !passwordPlain) {
    return false;
  }

  const isLimited = await checkRateLimit(identifier, ip);
  if (isLimited) {
    res.status(429).json({
      message: 'Terlalu banyak percobaan login gagal. Silakan coba lagi dalam 15 menit.',
    });
    return true;
  }

  const authResult = await egovService.authenticate(identifier, passwordPlain);

  if (authResult.status === 'NOT_FOUND' || authResult.status === 'UNAVAILABLE') {
    return false;
  }

  const usersCol = await getCollection('users');

  if (authResult.status === 'WRONG_PASSWORD') {
    const localUser = await usersCol.findOne({ username: identifier });
    if (localUser) {
      return false;
    }

    await recordFailure(identifier, ip);
    await writeAudit({
      nip: identifier,
      action: 'AUTH_LOGIN_FAILED',
      resource: 'AUTH',
      req,
      payload: { reason: 'WRONG_PASSWORD' },
    });
    res.status(401).json({ message: 'NIP/Username atau kata sandi salah' });
    return true;
  }

  // authResult.status === 'OK'
  const egovProfile = authResult.profile;
  await syncKepalaUkpbjForLogin(egovProfile, req);
  const lbAksesCol = await getCollection('lb_akses');
  let akses = await lbAksesCol.findOne({ nip: egovProfile.nip });

  // Otomatis daftarkan pegawai Bagian Pengadaan Barang dan Jasa / UKPBJ sebagai Pelapor (LB_PELAPOR)
  if (!akses && egovProfile.unitKerjaId === 'quGckxnzRzEzhncor') {
    const klpCol = await getCollection('menu_klp');
    const pelaporKlp = await klpCol.findOne({ kode_role: 'LB_PELAPOR' });
    if (pelaporKlp) {
      const pelaporKlpId = String(pelaporKlp.id);
      const now = new Date();
      const uniqid = require('uniqid');
      const doc = {
        id: uniqid(),
        nip: egovProfile.nip,
        egov_id: egovProfile.egovId || null,
        egov_username: egovProfile.username || null,
        nama_lengkap: egovProfile.namaLengkap,
        jabatan: egovProfile.jabatan,
        opd: egovProfile.opd,
        opd_id: egovProfile.instansiId || null,
        unit_kerja: egovProfile.unitKerja,
        unit_kerja_id: egovProfile.unitKerjaId || null,
        menu_klp_id: pelaporKlpId,
        menu_klp_ids: [pelaporKlpId],
        auto_pelapor_ukpbj: true,
        status: 'AKTIF',
        last_login_at: null,
        created_at: now,
        updated_at: now,
        created_by: 'SYSTEM_AUTO_UKPBJ',
        updated_by: 'SYSTEM_AUTO_UKPBJ',
      };
      await lbAksesCol.insertOne(doc);
      await writeAudit({
        user_id: 'SYSTEM_AUTO_UKPBJ',
        nip: doc.nip,
        action: 'AKSES_AUTO_ASSIGN',
        resource: 'AKSES_ASN',
        resource_id: doc.id,
        req,
        payload: { kode_role: 'LB_PELAPOR', reason: 'Pegawai UKPBJ (Bagian PBJ) otomatis terdaftar sebagai Pelapor' },
      });
      akses = doc;
    }
  }

  if (!akses) {
    // Jika ternyata ada akun lokal dengan username & password cocok, biarkan login lokal lama
    const localUser = await usersCol.findOne({ username: identifier });
    if (localUser && localUser.password) {
      const localMatch = await bcrypt.compare(passwordPlain, localUser.password);
      if (localMatch) {
        return false;
      }
    }

    await writeAudit({
      nip: egovProfile.nip,
      action: 'AUTH_LOGIN_FORBIDDEN',
      resource: 'AUTH',
      req,
      payload: { reason: 'NOT_WHITELISTED', nama: egovProfile.namaLengkap },
    });

    res.status(403).json({
      code: 'NO_LOGBOOK_ACCESS',
      nama: egovProfile.namaLengkap,
      message: `Akun E-Gov atas nama ${egovProfile.namaLengkap} valid, namun belum diberi akses. Hubungi Administrator.`,
    });
    return true;
  }

  if (akses.status !== 'AKTIF') {
    await writeAudit({
      user_id: akses.id,
      nip: egovProfile.nip,
      action: 'AUTH_LOGIN_FORBIDDEN',
      resource: 'AUTH',
      resource_id: akses.id,
      req,
      payload: { reason: 'NON_AKTIF' },
    });
    res.status(403).json({
      message: 'Akses Anda dinonaktifkan. Hubungi Administrator.',
    });
    return true;
  }

  await connectRedis();
  const isBlacklisted = await redisClient.exists(`blacklist-user:${akses.id}`);
  if (isBlacklisted) {
    res.status(403).json({
      message: 'Akun Anda sedang dinonaktifkan sementara. Silakan coba lagi nanti.',
    });
    return true;
  }

  const klpIds =
    Array.isArray(akses.menu_klp_ids) && akses.menu_klp_ids.length > 0
      ? akses.menu_klp_ids.map(String).filter(Boolean)
      : akses.menu_klp_id
        ? [String(akses.menu_klp_id)]
        : [];

  const klpCol = await getCollection('menu_klp');
  const groups = klpIds.length > 0
    ? await klpCol.find({ $expr: { $in: [{ $toString: '$id' }, klpIds] } }).toArray()
    : [];

  const validGroups = groups.filter(
    (g) => g && g.kode_role && (g.tipe === 'ASN' || g.kode_role === 'SUPER_ADMIN')
  );

  if (validGroups.length === 0) {
    res.status(403).json({
      message: 'Konfigurasi kelompok akses ASN tidak valid. Hubungi Administrator.',
    });
    return true;
  }

  const kodeRoles = validGroups.map((g) => g.kode_role);
  const namaKelompokList = validGroups.map((g) => g.uraian);
  const validKlpIds = validGroups.map((g) => String(g.id));

  const now = new Date();
  await lbAksesCol.updateOne(
    { _id: akses._id },
    {
      $set: {
        egov_id: egovProfile.egovId,
        egov_username: egovProfile.username,
        nama_lengkap: egovProfile.namaLengkap,
        jabatan: egovProfile.jabatan,
        opd: egovProfile.opd,
        opd_id: egovProfile.instansiId,
        unit_kerja: egovProfile.unitKerja,
        unit_kerja_id: egovProfile.unitKerjaId,
        last_login_at: now,
        updated_at: now,
      },
    }
  );

  const payload = {
    _id: akses._id,
    id: akses.id,
    profile: {
      username: egovProfile.username,
      nama: egovProfile.namaLengkap,
      nip: egovProfile.nip,
      jabatan: egovProfile.jabatan,
      opd: egovProfile.opd,
      unit_kerja: egovProfile.unitKerja,
      foto: egovProfile.foto || null,
    },
    auth: {
      authorization: validKlpIds[0],
      authorizations: validKlpIds,
      kategori_user: 'ASN_EGOV',
      master_unit_kerja_id: null,
      source: 'EGOV',
      kode_role: kodeRoles[0],
      kode_roles: kodeRoles,
      nama_kelompok: namaKelompokList.join(', '),
      nama_kelompok_list: namaKelompokList,
    },
  };

  const ttlSeconds = Number(options.expiresInSeconds) > 0
    ? Number(options.expiresInSeconds)
    : global.secretDuration * 60;
  const token = await signJwtAsync(payload, ttlSeconds);
  await redisClient.set(
    `whitelist:${token}`,
    JSON.stringify({
      username: egovProfile.username,
      nip: egovProfile.nip,
      source: 'EGOV',
      channel: options.channel || 'WEB',
      device: req.body?.devices || req.body?.merkHP || null,
    }),
    { EX: ttlSeconds }
  );

  await clearFailure(identifier);
  await writeAudit({
    user_id: akses.id,
    nip: egovProfile.nip,
    action: 'AUTH_LOGIN_SUCCESS',
    resource: 'AUTH',
    resource_id: akses.id,
    req,
    payload: { kode_roles: kodeRoles, menu_klp_ids: validKlpIds, channel: options.channel || 'WEB' },
  });

  res.json({
    token,
    profile: payload,
  });
  return true;
}

module.exports = { tryEgovLogin };
