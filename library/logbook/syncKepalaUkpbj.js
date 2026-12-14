const uniqid = require('uniqid');
const { getCollection } = require('../../db/mongodb/controller');
const egovService = require('../egov/egovService');
const { writeAudit } = require('./auditLog');

async function getKepalaUkpbjGroup() {
  const klpCol = await getCollection('menu_klp');
  return klpCol.findOne({ kode_role: 'LB_KEPALA_UKPBJ' });
}

async function grantKepalaRoleToProfile(lbAksesCol, kepalaKlpId, profile, req = null) {
  const existing = await lbAksesCol.findOne({ nip: profile.nip });
  const now = new Date();

  if (!existing) {
    const doc = {
      id: uniqid(),
      nip: profile.nip,
      egov_id: profile.egovId || null,
      egov_username: profile.username || null,
      nama_lengkap: profile.namaLengkap,
      jabatan: profile.jabatan,
      opd: profile.opd,
      opd_id: profile.instansiId || null,
      unit_kerja: profile.unitKerja,
      unit_kerja_id: profile.unitKerjaId || null,
      menu_klp_id: kepalaKlpId,
      menu_klp_ids: [kepalaKlpId],
      auto_kepala_ukpbj: true,
      status: 'AKTIF',
      last_login_at: null,
      created_at: now,
      updated_at: now,
      created_by: 'SYSTEM_SIMPEG',
      updated_by: 'SYSTEM_SIMPEG',
    };
    await lbAksesCol.insertOne(doc);
    await writeAudit({
      user_id: 'SYSTEM_SIMPEG',
      nip: doc.nip,
      action: 'AKSES_AUTO_ASSIGN',
      resource: 'AKSES_ASN',
      resource_id: doc.id,
      req,
      payload: { kode_role: 'LB_KEPALA_UKPBJ', reason: 'Kepala Bagian PBJ aktif di SIMPEG' },
    });
    return doc;
  }

  const currentIds =
    Array.isArray(existing.menu_klp_ids) && existing.menu_klp_ids.length > 0
      ? existing.menu_klp_ids.map(String)
      : existing.menu_klp_id
        ? [String(existing.menu_klp_id)]
        : [];

  const nextIds = currentIds.includes(kepalaKlpId)
    ? currentIds
    : [...currentIds, kepalaKlpId];

  const shouldReactivate = Boolean(existing.auto_kepala_ukpbj_revoked);
  const needsUpdate =
    nextIds.length !== currentIds.length ||
    !existing.auto_kepala_ukpbj ||
    shouldReactivate;

  if (needsUpdate) {
    await lbAksesCol.updateOne(
      { _id: existing._id },
      {
        $set: {
          menu_klp_id: nextIds[0],
          menu_klp_ids: nextIds,
          auto_kepala_ukpbj: true,
          auto_kepala_ukpbj_revoked: false,
          ...(shouldReactivate ? { status: 'AKTIF' } : {}),
          updated_at: now,
          updated_by: 'SYSTEM_SIMPEG',
        },
      }
    );
  }

  return existing;
}

async function revokeOldKepalaRoles(lbAksesCol, kepalaKlpId, activeNip, req = null) {
  const oldHolders = await lbAksesCol
    .find({
      auto_kepala_ukpbj: true,
      ...(activeNip ? { nip: { $ne: activeNip } } : {}),
    })
    .toArray();

  const now = new Date();
  for (const holder of oldHolders) {
    const currentIds =
      Array.isArray(holder.menu_klp_ids) && holder.menu_klp_ids.length > 0
        ? holder.menu_klp_ids.map(String)
        : holder.menu_klp_id
          ? [String(holder.menu_klp_id)]
          : [];

    const remaining = currentIds.filter((id) => id !== kepalaKlpId);
    const updateSet = {
      auto_kepala_ukpbj: false,
      updated_at: now,
      updated_by: 'SYSTEM_SIMPEG',
    };

    if (remaining.length > 0) {
      updateSet.menu_klp_id = remaining[0];
      updateSet.menu_klp_ids = remaining;
    } else {
      updateSet.menu_klp_ids = [];
      updateSet.status = 'NON_AKTIF';
      updateSet.auto_kepala_ukpbj_revoked = true;
    }

    await lbAksesCol.updateOne({ _id: holder._id }, { $set: updateSet });
    await writeAudit({
      user_id: 'SYSTEM_SIMPEG',
      nip: holder.nip,
      action: 'AKSES_AUTO_REVOKE',
      resource: 'AKSES_ASN',
      resource_id: holder.id,
      req,
      payload: { kode_role: 'LB_KEPALA_UKPBJ', reason: 'Pergantian Kepala Bagian PBJ di SIMPEG' },
    });
  }
}

/**
 * Sinkronisasi Kepala UKPBJ dari SIMPEG (dipanggil saat membuka daftar Akses ASN).
 */
async function syncKepalaUkpbjFromSimpeg(req = null) {
  try {
    const kepalaKlp = await getKepalaUkpbjGroup();
    if (!kepalaKlp) return;

    const kepalaKlpId = String(kepalaKlp.id);
    const kabag = await egovService.getKepalaUkpbjFromSimpeg();
    if (!kabag) return;

    const lbAksesCol = await getCollection('lb_akses');
    await grantKepalaRoleToProfile(lbAksesCol, kepalaKlpId, kabag, req);
    await revokeOldKepalaRoles(lbAksesCol, kepalaKlpId, kabag.nip, req);
  } catch (err) {
    console.warn('[syncKepalaUkpbj] Gagal sinkronisasi Kepala UKPBJ:', err.message);
  }
}

/**
 * Sinkronisasi cepat saat login E-Gov memakai profil yang sudah diautentikasi.
 */
async function syncKepalaUkpbjForLogin(egovProfile, req = null) {
  try {
    const kepalaKlp = await getKepalaUkpbjGroup();
    if (!kepalaKlp) return;

    const kepalaKlpId = String(kepalaKlp.id);
    const lbAksesCol = await getCollection('lb_akses');

    if (egovService.isKepalaUkpbjProfile(egovProfile)) {
      await grantKepalaRoleToProfile(lbAksesCol, kepalaKlpId, egovProfile, req);
      await revokeOldKepalaRoles(lbAksesCol, kepalaKlpId, egovProfile.nip, req);
    } else {
      const existing = await lbAksesCol.findOne({ nip: egovProfile.nip, auto_kepala_ukpbj: true });
      if (existing) {
        await revokeOldKepalaRoles(lbAksesCol, kepalaKlpId, null, req);
      }
    }
  } catch (err) {
    console.warn('[syncKepalaUkpbjForLogin] Gagal sinkronisasi:', err.message);
  }
}

module.exports = {
  syncKepalaUkpbjFromSimpeg,
  syncKepalaUkpbjForLogin,
};
