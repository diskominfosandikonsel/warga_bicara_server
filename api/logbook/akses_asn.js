const express = require('express');
const uniqid = require('uniqid');
const router = express.Router();
const { getCollection } = require('../../db/mongodb/controller');
const { requireLogbookRole } = require('../../auth/logbookMiddleware');
const egovService = require('../../library/egov/egovService');
const { writeAudit } = require('../../library/logbook/auditLog');
const { syncKepalaUkpbjFromSimpeg } = require('../../library/logbook/syncKepalaUkpbj');
const { connectRedis, redisClient } = require('../../library/redist/redist');

router.use(requireLogbookRole('SUPER_ADMIN'));

function isAllowedAsnGroup(klp) {
  return Boolean(
    klp &&
      klp.kode_role &&
      (klp.tipe === 'ASN' || klp.kode_role === 'SUPER_ADMIN')
  );
}

router.post('/listOpd', async (req, res) => {
  try {
    const data = await egovService.getAllowedInstansiList();
    return res.json({ data });
  } catch (err) {
    return res.status(500).json({ message: 'Gagal mengambil daftar OPD', error: err.message });
  }
});

router.post('/listUnitKerja', async (req, res) => {
  try {
    const instansi_id = String(req.body?.instansi_id || '').trim();
    const data = await egovService.getAllowedUnitKerjaList(instansi_id);
    return res.json({ data });
  } catch (err) {
    return res.status(500).json({ message: 'Gagal mengambil daftar unit kerja', error: err.message });
  }
});

router.post('/lookupPegawai', async (req, res) => {
  try {
    const cari = String(req.body?.cari || '').trim();
    const instansi_id = String(req.body?.instansi_id || '').trim();
    const unit_kerja_id = String(req.body?.unit_kerja_id || '').trim();
    const limit = Number(req.body?.limit) || 30;

    if (cari.length < 2 && !instansi_id && !unit_kerja_id) {
      return res.json({ data: [] });
    }

    const list = await egovService.lookupPegawai(cari, limit, {
      instansiId: instansi_id,
      unitKerjaId: unit_kerja_id,
    });
    if (list.length === 0) {
      return res.json({ data: [] });
    }

    const nips = list.map((p) => p.nip).filter(Boolean);
    const lbAksesCol = await getCollection('lb_akses');
    const existing = await lbAksesCol
      .find({ nip: { $in: nips } }, { projection: { nip: 1, status: 1, menu_klp_id: 1 } })
      .toArray();
    const existingMap = new Map(existing.map((e) => [e.nip, e]));

    const data = list.map((p) => ({
      ...p,
      sudah_terdaftar: existingMap.has(p.nip),
      akses_status: existingMap.get(p.nip)?.status || null,
    }));

    return res.json({ data });
  } catch (err) {
    return res.status(500).json({ message: 'Gagal mencari data pegawai SIMPEG', error: err.message });
  }
});

router.post('/listKelompok', async (req, res) => {
  try {
    const klpCol = await getCollection('menu_klp');
    const rows = await klpCol
      .find({
        $or: [{ tipe: 'ASN' }, { kode_role: 'SUPER_ADMIN' }],
      })
      .sort({ urutan: 1, uraian: 1 })
      .toArray();

    const data = rows.map((g) => ({ ...g, id: String(g.id) }));
    return res.json({ data });
  } catch (err) {
    return res.status(500).json({ message: 'Gagal mengambil daftar kelompok ASN', error: err.message });
  }
});

router.post('/viewData', async (req, res) => {
  try {
    await syncKepalaUkpbjFromSimpeg(req);
    const {
      cari = '',
      menu_klp_id = '',
      status = '',
      page = 1,
      limit = 10,
    } = req.body || {};

    const safePage = Math.max(1, Number(page) || 1);
    const safeLimit = Math.min(100, Math.max(1, Number(limit) || 10));
    const skip = (safePage - 1) * safeLimit;

    const filter = {};
    if (cari && String(cari).trim() !== '') {
      const rx = new RegExp(String(cari).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [{ nip: rx }, { nama_lengkap: rx }, { opd: rx }, { jabatan: rx }];
    }
    if (menu_klp_id && String(menu_klp_id).trim() !== '') {
      const fid = String(menu_klp_id).trim();
      filter.$or = filter.$or
        ? [{ $or: filter.$or }, { $or: [{ menu_klp_id: fid }, { menu_klp_ids: fid }] }]
        : [{ menu_klp_id: fid }, { menu_klp_ids: fid }];
      if (filter.$or.length === 2 && filter.$or[0].$or) {
        const searchOr = filter.$or[0].$or;
        delete filter.$or;
        filter.$and = [
          { $or: searchOr },
          { $or: [{ menu_klp_id: fid }, { menu_klp_ids: fid }] },
        ];
      }
    }
    if (status && ['AKTIF', 'NON_AKTIF'].includes(status)) {
      filter.status = status;
    }

    const lbAksesCol = await getCollection('lb_akses');
    const klpCol = await getCollection('menu_klp');

    const [total, rows, groups] = await Promise.all([
      lbAksesCol.countDocuments(filter),
      lbAksesCol.find(filter).sort({ created_at: -1 }).skip(skip).limit(safeLimit).toArray(),
      klpCol.find({}).toArray(),
    ]);

    const groupMap = new Map(groups.map((g) => [String(g.id), g]));
    const data = rows.map((r) => {
      const ids = Array.isArray(r.menu_klp_ids) && r.menu_klp_ids.length > 0
        ? r.menu_klp_ids.map(String)
        : r.menu_klp_id ? [String(r.menu_klp_id)] : [];
      const kelompokList = ids
        .map((gid) => groupMap.get(gid))
        .filter(Boolean)
        .map((g) => ({ id: String(g.id), uraian: g.uraian, kode_role: g.kode_role || null }));

      return {
        ...r,
        menu_klp_ids: ids,
        kelompok_list: kelompokList,
        nama_kelompok: kelompokList.map((k) => k.uraian).join(', ') || '-',
        kode_role: kelompokList[0]?.kode_role || null,
        kode_roles: kelompokList.map((k) => k.kode_role).filter(Boolean),
      };
    });

    return res.json({
      data,
      total,
      page: safePage,
      limit: safeLimit,
      totalPages: Math.max(1, Math.ceil(total / safeLimit)),
    });
  } catch (err) {
    return res.status(500).json({ message: 'Gagal memuat data akses ASN', error: err.message });
  }
});

function normalizeMenuKlpIds(body) {
  if (Array.isArray(body?.menu_klp_ids) && body.menu_klp_ids.length > 0) {
    return Array.from(new Set(body.menu_klp_ids.map((x) => String(x).trim()).filter(Boolean)));
  }
  if (body?.menu_klp_id) {
    return [String(body.menu_klp_id).trim()].filter(Boolean);
  }
  return [];
}

router.post('/addData', async (req, res) => {
  try {
    const nip = String(req.body?.nip || '').trim();
    const menuKlpIds = normalizeMenuKlpIds(req.body);

    if (!nip || menuKlpIds.length === 0) {
      return res.status(400).json({ message: 'NIP dan minimal 1 kelompok akses wajib diisi' });
    }

    const klpCol = await getCollection('menu_klp');
    const klps = await klpCol.find({ $expr: { $in: [{ $toString: '$id' }, menuKlpIds] } }).toArray();
    if (klps.length !== menuKlpIds.length || klps.some((k) => !isAllowedAsnGroup(k))) {
      return res.status(400).json({
        message: 'Ada kelompok yang dipilih bukan kelompok ASN atau Administrator',
      });
    }

    const lbAksesCol = await getCollection('lb_akses');
    const existing = await lbAksesCol.findOne({ nip });
    if (existing) {
      return res.status(409).json({
        message: `Pegawai dengan NIP ${nip} sudah terdaftar di Akses ASN`,
      });
    }

    const pegawai = await egovService.getPegawaiByNip(nip);
    if (!pegawai) {
      return res.status(404).json({
        message: `Data pegawai dengan NIP ${nip} tidak ditemukan di E-Gov/SIMPEG`,
      });
    }
    if (!egovService.isPegawaiInAllowedScope(pegawai)) {
      return res.status(403).json({
        message: `Pegawai ${pegawai.namaLengkap} (${pegawai.opd}) berada di luar lingkup OPD yang dibuka (Inspektorat, Bagian UKPBJ Setda, dan Diskominfo).`,
      });
    }

    const now = new Date();
    const doc = {
      id: uniqid(),
      nip: pegawai.nip,
      egov_id: pegawai.egovId,
      egov_username: pegawai.username,
      nama_lengkap: pegawai.namaLengkap,
      jabatan: pegawai.jabatan,
      opd: pegawai.opd,
      opd_id: pegawai.instansiId,
      unit_kerja: pegawai.unitKerja,
      unit_kerja_id: pegawai.unitKerjaId,
      menu_klp_id: menuKlpIds[0],
      menu_klp_ids: menuKlpIds,
      status: 'AKTIF',
      last_login_at: null,
      created_at: now,
      updated_at: now,
      created_by: req.user?.id || null,
      updated_by: req.user?.id || null,
    };

    await lbAksesCol.insertOne(doc);
    await writeAudit({
      user_id: req.user?.id || null,
      nip: doc.nip,
      action: 'AKSES_ADD',
      resource: 'AKSES_ASN',
      resource_id: doc.id,
      req,
      payload: { menu_klp_ids: menuKlpIds, kode_roles: klps.map((k) => k.kode_role) },
    });

    return res.status(201).json({
      message: `Akses ASN atas nama ${doc.nama_lengkap} berhasil ditambahkan`,
      data: doc,
    });
  } catch (err) {
    return res.status(500).json({ message: 'Gagal menambahkan akses ASN', error: err.message });
  }
});

router.post('/editData', async (req, res) => {
  try {
    const id = String(req.body?.id || '').trim();
    const menuKlpIds = normalizeMenuKlpIds(req.body);

    if (!id || menuKlpIds.length === 0) {
      return res.status(400).json({ message: 'ID dan minimal 1 kelompok akses wajib diisi' });
    }

    const klpCol = await getCollection('menu_klp');
    const klps = await klpCol.find({ $expr: { $in: [{ $toString: '$id' }, menuKlpIds] } }).toArray();
    if (klps.length !== menuKlpIds.length || klps.some((k) => !isAllowedAsnGroup(k))) {
      return res.status(400).json({
        message: 'Ada kelompok yang dipilih bukan kelompok ASN atau Administrator',
      });
    }

    const lbAksesCol = await getCollection('lb_akses');
    const existing = await lbAksesCol.findOne({ id });
    if (!existing) {
      return res.status(404).json({ message: 'Data akses ASN tidak ditemukan' });
    }

    await lbAksesCol.updateOne(
      { id },
      {
        $set: {
          menu_klp_id: menuKlpIds[0],
          menu_klp_ids: menuKlpIds,
          updated_at: new Date(),
          updated_by: req.user?.id || null,
        },
      }
    );

    await writeAudit({
      user_id: req.user?.id || null,
      nip: existing.nip,
      action: 'AKSES_EDIT',
      resource: 'AKSES_ASN',
      resource_id: id,
      req,
      payload: {
        old_menu_klp_ids: existing.menu_klp_ids || [existing.menu_klp_id],
        new_menu_klp_ids: menuKlpIds,
        kode_roles: klps.map((k) => k.kode_role),
      },
    });

    return res.json({ message: 'Kelompok akses ASN berhasil diperbarui' });
  } catch (err) {
    return res.status(500).json({ message: 'Gagal memperbarui akses ASN', error: err.message });
  }
});

router.post('/statusData', async (req, res) => {
  try {
    const id = String(req.body?.id || '').trim();
    const status = String(req.body?.status || '').trim();

    if (!id || !['AKTIF', 'NON_AKTIF'].includes(status)) {
      return res.status(400).json({ message: 'ID dan status (AKTIF/NON_AKTIF) wajib valid' });
    }

    const lbAksesCol = await getCollection('lb_akses');
    const existing = await lbAksesCol.findOne({ id });
    if (!existing) {
      return res.status(404).json({ message: 'Data akses ASN tidak ditemukan' });
    }

    await lbAksesCol.updateOne(
      { id },
      {
        $set: {
          status,
          updated_at: new Date(),
          updated_by: req.user?.id || null,
        },
      }
    );

    await connectRedis();
    if (status === 'NON_AKTIF') {
      await redisClient.set(`blacklist-user:${id}`, '1', { EX: 24 * 60 * 60 });
    } else {
      await redisClient.del(`blacklist-user:${id}`);
    }

    await writeAudit({
      user_id: req.user?.id || null,
      nip: existing.nip,
      action: 'AKSES_STATUS',
      resource: 'AKSES_ASN',
      resource_id: id,
      req,
      payload: { old_status: existing.status, new_status: status },
    });

    return res.json({
      message: `Status akses ASN berhasil diubah menjadi ${status}`,
    });
  } catch (err) {
    return res.status(500).json({ message: 'Gagal mengubah status akses ASN', error: err.message });
  }
});

module.exports = router;
