const bcrypt = require('bcryptjs');
const db = require('../../db/mysql/egov');

function formatNamaLengkap(r) {
  const gDepan =
    r.gelar_depan &&
    String(r.gelar_depan).trim() !== '' &&
    String(r.gelar_depan).trim() !== '-'
      ? `${String(r.gelar_depan).trim()} `
      : '';

  const gBelakang =
    r.gelar_belakang &&
    String(r.gelar_belakang).trim() !== '' &&
    String(r.gelar_belakang).trim() !== '-'
      ? `, ${String(r.gelar_belakang).trim()}`
      : '';

  const rawNama = String(r.nama || r.username || '').replace(/^[-,\s]+|[-,\s]+$/g, '');
  return `${gDepan}${rawNama}${gBelakang}`.trim();
}

function mapRowToProfile(r) {
  return {
    egovId: String(r.egov_id),
    username: r.egov_username,
    nip: r.bio_nip || r.nip || r.egov_username,
    nama: r.bio_nama || r.nama || r.egov_username,
    gelarDepan: r.bio_gelar_depan ?? r.gelar_depan ?? null,
    gelarBelakang: r.bio_gelar_belakang ?? r.gelar_belakang ?? null,
    namaLengkap: formatNamaLengkap({
      nama: r.bio_nama ?? r.nama,
      username: r.egov_username,
      gelar_depan: r.bio_gelar_depan ?? r.gelar_depan,
      gelar_belakang: r.bio_gelar_belakang ?? r.gelar_belakang,
    }),
    jabatan: r.bio_jabatan || r.jabatan_nama || 'Pegawai ASN',
    opd:
      r.instansi_nama ||
      r.opd ||
      r.unit_kerja_nama ||
      r.unit_kerja ||
      'Pemerintah Kabupaten Konawe Selatan',
    unitKerja: r.unit_kerja_nama || r.unit_kerja || '-',
    instansiId: r.instansi_id != null ? String(r.instansi_id) : null,
    unitKerjaId: r.unit_kerja_id != null ? String(r.unit_kerja_id) : null,
    foto: (() => {
      const rawFoto = r.bio_file || r.egov_foto || null;
      if (!rawFoto) return null;
      const s = String(rawFoto).trim();
      if (!s) return null;
      return /^https?:\/\//i.test(s)
        ? s
        : `https://server-egov.konaweselatankab.go.id/uploads/${s.replace(/^\/+/, '')}`;
    })(),
  };
}

/**
 * Autentikasi langsung terhadap database egov.users & simpeg.biodata.
 * Mengembalikan { status: 'OK' | 'NOT_FOUND' | 'WRONG_PASSWORD' | 'UNAVAILABLE', profile? }
 */
async function authenticate(usernameOrNip, passwordPlain) {
  if (!usernameOrNip || !passwordPlain) {
    return { status: 'NOT_FOUND' };
  }

  const cleanInput = String(usernameOrNip).trim();
  if (!cleanInput) {
    return { status: 'NOT_FOUND' };
  }

  const sql = `
    SELECT
      egov.users.id AS egov_id,
      egov.users.username AS egov_username,
      egov.users.password AS egov_password,
      egov.users.foto AS egov_foto,
      simpeg.biodata.file AS bio_file,
      simpeg.biodata.nip AS bio_nip,
      simpeg.biodata.nama AS bio_nama,
      simpeg.biodata.gelar_depan AS bio_gelar_depan,
      simpeg.biodata.gelar_belakang AS bio_gelar_belakang,
      COALESCE(simpeg.jabatan.jabatan, simpeg.biodata.jenis_jabatan, 'Pegawai') AS bio_jabatan,
      simpeg.unit_kerja.id AS unit_kerja_id,
      simpeg.unit_kerja.unit_kerja AS unit_kerja_nama,
      simpeg.instansi.id AS instansi_id,
      simpeg.instansi.instansi AS instansi_nama
    FROM egov.users
    LEFT JOIN simpeg.biodata ON egov.users.nama_nip = simpeg.biodata.nip
    LEFT JOIN simpeg.jabatan ON simpeg.biodata.jabatan = simpeg.jabatan._id
    LEFT JOIN simpeg.unit_kerja ON COALESCE(NULLIF(simpeg.biodata.unit_kerja, ''), egov.users.unit_kerja) = simpeg.unit_kerja.id
    LEFT JOIN simpeg.instansi ON simpeg.instansi.id = simpeg.unit_kerja.instansi
    WHERE egov.users.username = ? OR egov.users.nama_nip = ? OR simpeg.biodata.nip = ? OR egov.users.email = ?
    LIMIT 1
  `;

  let rows;
  try {
    rows = await db.queryAsync(sql, [cleanInput, cleanInput, cleanInput, cleanInput]);
  } catch (err) {
    console.warn('[egovService] Koneksi/query E-Gov gagal:', err.code || err.message);
    return { status: 'UNAVAILABLE' };
  }

  if (!rows || rows.length === 0) {
    return { status: 'NOT_FOUND' };
  }

  const egovUser = rows[0];
  if (!egovUser.egov_password) {
    return { status: 'WRONG_PASSWORD' };
  }

  const isMatch = await bcrypt.compare(String(passwordPlain), String(egovUser.egov_password));
  if (!isMatch) {
    return { status: 'WRONG_PASSWORD' };
  }

  return {
    status: 'OK',
    profile: mapRowToProfile(egovUser),
  };
}

const ALLOWED_INSTANSI_IDS = ['i33wtjx0k2hcfnm6', 'diskominfo&sandi'];
const ALLOWED_UNIT_KERJA_IDS = ['quGckxnzRzEzhncor']; // BAGIAN PENGADAAN BARANG DAN JASA (UKPBJ)
const ALLOWED_ALL_INSTANSI_FOR_DROPDOWN = ['i33wtjx0k2hcfnm6', 'e7A5wqWrMYJB6iYC8', 'diskominfo&sandi'];

function isPegawaiInAllowedScope(profile) {
  if (!profile) return false;
  return (
    ALLOWED_INSTANSI_IDS.includes(String(profile.instansiId || '')) ||
    ALLOWED_UNIT_KERJA_IDS.includes(String(profile.unitKerjaId || ''))
  );
}

/**
 * Daftar OPD yang diizinkan untuk pendaftaran Akses ASN:
 * Inspektorat Daerah, Sekretariat Daerah (khusus Bagian UKPBJ), dan Diskominfo.
 */
async function getAllowedInstansiList() {
  const placeholders = ALLOWED_ALL_INSTANSI_FOR_DROPDOWN.map(() => '?').join(',');
  const sql = `
    SELECT id, instansi
    FROM simpeg.instansi
    WHERE id IN (${placeholders})
    ORDER BY instansi ASC
  `;
  try {
    const rows = await db.queryAsync(sql, ALLOWED_ALL_INSTANSI_FOR_DROPDOWN);
    return (rows || []).map((r) => ({
      id: String(r.id),
      instansi:
        String(r.id) === 'e7A5wqWrMYJB6iYC8'
          ? `${r.instansi} (Bagian UKPBJ)`
          : String(r.instansi).trim(),
    }));
  } catch (err) {
    console.error('[egovService] Error getAllowedInstansiList:', err.code || err.message);
    return [];
  }
}

/**
 * Daftar Unit Kerja yang diizinkan berdasarkan OPD.
 */
async function getAllowedUnitKerjaList(instansiId) {
  const whereClauses = [
    `(instansi IN (${ALLOWED_INSTANSI_IDS.map(() => '?').join(',')}) OR id IN (${ALLOWED_UNIT_KERJA_IDS.map(() => '?').join(',')}))`,
  ];
  const params = [...ALLOWED_INSTANSI_IDS, ...ALLOWED_UNIT_KERJA_IDS];

  if (instansiId && String(instansiId).trim() !== '') {
    whereClauses.push('instansi = ?');
    params.push(String(instansiId).trim());
  }

  const sql = `
    SELECT id, unit_kerja, instansi
    FROM simpeg.unit_kerja
    WHERE ${whereClauses.join(' AND ')}
    ORDER BY unit_kerja ASC
  `;
  try {
    const rows = await db.queryAsync(sql, params);
    return (rows || []).map((r) => ({
      id: String(r.id),
      unitKerja: String(r.unit_kerja).trim(),
      instansiId: String(r.instansi),
    }));
  } catch (err) {
    console.error('[egovService] Error getAllowedUnitKerjaList:', err.code || err.message);
    return [];
  }
}

/**
 * Pencarian pegawai E-Gov/SIMPEG dalam lingkup OPD/Unit Kerja yang diizinkan
 * (Inspektorat Daerah, Bagian UKPBJ Setda, dan Diskominfo).
 */
async function lookupPegawai(cari, limit = 30, filters = {}) {
  const cleanCari = String(cari || '').trim();
  const instansiId = filters.instansiId ? String(filters.instansiId).trim() : '';
  const unitKerjaId = filters.unitKerjaId ? String(filters.unitKerjaId).trim() : '';

  if (cleanCari.length < 2 && !instansiId && !unitKerjaId) {
    return [];
  }

  const safeLimit = Math.min(50, Math.max(1, Number(limit) || 30));
  const whereClauses = [
    'simpeg.biodata.nama IS NOT NULL',
    `(simpeg.instansi.id IN (${ALLOWED_INSTANSI_IDS.map(() => '?').join(',')}) OR simpeg.unit_kerja.id IN (${ALLOWED_UNIT_KERJA_IDS.map(() => '?').join(',')}))`,
  ];
  const params = [...ALLOWED_INSTANSI_IDS, ...ALLOWED_UNIT_KERJA_IDS];

  if (instansiId) {
    whereClauses.push('simpeg.instansi.id = ?');
    params.push(instansiId);
  }
  if (unitKerjaId) {
    whereClauses.push('simpeg.unit_kerja.id = ?');
    params.push(unitKerjaId);
  }
  if (cleanCari.length >= 1) {
    const q = `%${cleanCari}%`;
    whereClauses.push(
      '(egov.users.username LIKE ? OR simpeg.biodata.nip LIKE ? OR simpeg.biodata.nama LIKE ? OR simpeg.instansi.instansi LIKE ? OR simpeg.unit_kerja.unit_kerja LIKE ?)'
    );
    params.push(q, q, q, q, q);
  }

  const sql = `
    SELECT
      egov.users.id AS egov_id,
      egov.users.username AS egov_username,
      simpeg.biodata.nip AS nip,
      simpeg.biodata.nama AS nama,
      simpeg.biodata.gelar_depan AS gelar_depan,
      simpeg.biodata.gelar_belakang AS gelar_belakang,
      COALESCE(simpeg.jabatan.jabatan, simpeg.biodata.jenis_jabatan, 'Pegawai') AS jabatan_nama,
      simpeg.unit_kerja.id AS unit_kerja_id,
      simpeg.unit_kerja.unit_kerja AS unit_kerja,
      simpeg.instansi.id AS instansi_id,
      simpeg.instansi.instansi AS opd
    FROM egov.users
    INNER JOIN simpeg.biodata ON egov.users.nama_nip = simpeg.biodata.nip
    LEFT JOIN simpeg.jabatan ON simpeg.biodata.jabatan = simpeg.jabatan._id
    LEFT JOIN simpeg.unit_kerja ON COALESCE(NULLIF(simpeg.biodata.unit_kerja, ''), egov.users.unit_kerja) = simpeg.unit_kerja.id
    LEFT JOIN simpeg.instansi ON simpeg.instansi.id = simpeg.unit_kerja.instansi
    WHERE ${whereClauses.join(' AND ')}
    ORDER BY
      CASE
        WHEN simpeg.jabatan.jabatan LIKE "%BUPATI%" THEN 0
        WHEN simpeg.jabatan.jabatan LIKE "%SEKRETARIS DAERAH%" THEN 1
        WHEN simpeg.jabatan.esselon IS NULL OR simpeg.jabatan.esselon = "" OR simpeg.jabatan.esselon = "-" THEN 99
        ELSE CAST(simpeg.jabatan.esselon AS UNSIGNED)
      END ASC,
      simpeg.biodata.nama ASC
    LIMIT ?
  `;

  try {
    const rows = await db.queryAsync(sql, [...params, safeLimit]);
    return (rows || []).map(mapRowToProfile);
  } catch (err) {
    console.error('[egovService] Error lookupPegawai:', err.code || err.message);
    return [];
  }
}

/**
 * Mengambil detail 1 pegawai berdasarkan NIP/username/email.
 */
async function getPegawaiByNip(nip) {
  if (!nip) return null;
  const cleanNip = String(nip).trim();
  const sql = `
    SELECT
      egov.users.id AS egov_id,
      egov.users.username AS egov_username,
      simpeg.biodata.nip AS nip,
      simpeg.biodata.nama AS nama,
      simpeg.biodata.gelar_depan AS gelar_depan,
      simpeg.biodata.gelar_belakang AS gelar_belakang,
      COALESCE(simpeg.jabatan.jabatan, simpeg.biodata.jenis_jabatan, 'Pegawai') AS jabatan_nama,
      simpeg.unit_kerja.id AS unit_kerja_id,
      simpeg.unit_kerja.unit_kerja AS unit_kerja,
      simpeg.instansi.id AS instansi_id,
      simpeg.instansi.instansi AS opd
    FROM egov.users
    LEFT JOIN simpeg.biodata ON egov.users.nama_nip = simpeg.biodata.nip
    LEFT JOIN simpeg.jabatan ON simpeg.biodata.jabatan = simpeg.jabatan._id
    LEFT JOIN simpeg.unit_kerja ON COALESCE(NULLIF(simpeg.biodata.unit_kerja, ''), egov.users.unit_kerja) = simpeg.unit_kerja.id
    LEFT JOIN simpeg.instansi ON simpeg.instansi.id = simpeg.unit_kerja.instansi
    WHERE egov.users.username = ? OR egov.users.nama_nip = ? OR simpeg.biodata.nip = ? OR egov.users.email = ?
    LIMIT 1
  `;

  try {
    const rows = await db.queryAsync(sql, [cleanNip, cleanNip, cleanNip, cleanNip]);
    if (!rows || rows.length === 0) return null;
    return mapRowToProfile(rows[0]);
  } catch (err) {
    console.error('[egovService] Error getPegawaiByNip:', err.code || err.message);
    return null;
  }
}

function isKepalaUkpbjProfile(profile) {
  if (!profile) return false;
  return (
    String(profile.unitKerjaId || '') === 'quGckxnzRzEzhncor' &&
    /KEPALA\s+BAGIAN\s+PENGADAAN\s+BARANG\s+DAN\s+JASA/i.test(String(profile.jabatan || ''))
  );
}

/**
 * Mengambil pejabat Kepala Bagian Pengadaan Barang dan Jasa aktif dari SIMPEG.
 */
async function getKepalaUkpbjFromSimpeg() {
  const sql = `
    SELECT
      egov.users.id AS egov_id,
      egov.users.username AS egov_username,
      simpeg.biodata.nip AS nip,
      simpeg.biodata.nama AS nama,
      simpeg.biodata.gelar_depan AS gelar_depan,
      simpeg.biodata.gelar_belakang AS gelar_belakang,
      COALESCE(simpeg.jabatan.jabatan, simpeg.biodata.jenis_jabatan, 'Pegawai') AS jabatan_nama,
      simpeg.unit_kerja.id AS unit_kerja_id,
      simpeg.unit_kerja.unit_kerja AS unit_kerja,
      simpeg.instansi.id AS instansi_id,
      simpeg.instansi.instansi AS opd
    FROM simpeg.biodata
    INNER JOIN simpeg.jabatan ON simpeg.biodata.jabatan = simpeg.jabatan._id
    LEFT JOIN egov.users ON egov.users.nama_nip = simpeg.biodata.nip
    LEFT JOIN simpeg.unit_kerja ON simpeg.biodata.unit_kerja = simpeg.unit_kerja.id
    LEFT JOIN simpeg.instansi ON simpeg.instansi.id = simpeg.unit_kerja.instansi
    WHERE simpeg.biodata.unit_kerja = 'quGckxnzRzEzhncor'
      AND simpeg.jabatan.jabatan LIKE '%KEPALA BAGIAN PENGADAAN BARANG DAN JASA%'
    ORDER BY egov.users.id ASC
    LIMIT 1
  `;

  try {
    const rows = await db.queryAsync(sql);
    if (!rows || rows.length === 0) return null;
    return mapRowToProfile(rows[0]);
  } catch (err) {
    console.error('[egovService] Error getKepalaUkpbjFromSimpeg:', err.code || err.message);
    return null;
  }
}

module.exports = {
  authenticate,
  lookupPegawai,
  getPegawaiByNip,
  getAllowedInstansiList,
  getAllowedUnitKerjaList,
  isPegawaiInAllowedScope,
  isKepalaUkpbjProfile,
  getKepalaUkpbjFromSimpeg,
  formatNamaLengkap,
};
