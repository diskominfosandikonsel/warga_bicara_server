const express = require('express');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const uniqid = require('uniqid');
const { getCollection } = require('../../db/mongodb/controller');
const { requireLogbookRole, isSuperAdmin } = require('../../auth/logbookMiddleware');
const { writeAudit } = require('../../library/logbook/auditLog');
const { notifyLogbook } = require('../../library/logbook/logbookNotif');
const { encryptAtRest, decryptLogbookDoc } = require('../../library/logbook/cryptoAtRest');

const router = express.Router();

const UPLOAD_DIR = path.join(__dirname, '../../uploads_logbook');
if (!fs.existsSync(UPLOAD_DIR)) {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
}

const ALLOWED_EXTENSIONS = new Set([
  '.jpg', '.jpeg', '.png', '.webp', '.heic',
  '.mp4', '.mov', '.mkv', '.avi', '.3gp', '.webm',
  '.mp3', '.wav', '.m4a', '.aac', '.ogg', '.amr',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.txt', '.zip',
]);

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    cb(null, `${Date.now()}-${uniqid()}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 50 * 1024 * 1024, files: 5 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(ext)) {
      return cb(new Error('Format lampiran harus berupa gambar, video, rekaman audio, atau dokumen (PDF/Office/ZIP).'));
    }
    cb(null, true);
  },
});

function handleUpload(req, res, next) {
  upload.array('lampiran', 5)(req, res, (err) => {
    if (err) {
      console.error('❌ [LOGBOOK Upload Error]:', {
        path: req.originalUrl,
        nip: req.user?.profile?.nip,
        code: err.code,
        message: err.message,
      });
      return res.status(400).json({ message: err.message || 'Gagal mengunggah file lampiran.' });
    }
    return next();
  });
}

function getUserRoles(req) {
  const auth = req.user?.auth || {};
  if (Array.isArray(auth.kode_roles) && auth.kode_roles.length > 0) {
    return auth.kode_roles;
  }
  return auth.kode_role ? [auth.kode_role] : [];
}

function canViewAllLogbook(req, superAdminFlag) {
  if (superAdminFlag) return true;
  const roles = getUserRoles(req);
  return roles.some((r) => ['LB_UKI', 'LB_KEPALA_UKPBJ', 'LB_INSPEKTORAT'].includes(r));
}

function getRoleQueryFilter(req, superAdminFlag) {
  if (superAdminFlag) return {};
  const roles = getUserRoles(req);
  if (roles.includes('LB_UKI') || roles.includes('LB_KEPALA_UKPBJ') || roles.includes('LB_INSPEKTORAT')) {
    return {};
  }
  return { 'pelapor.nip': req.user?.profile?.nip };
}

async function generateKodeLogbook(year) {
  const counters = await getCollection('lb_counters');
  const key = `logbook_${year}`;
  const res = await counters.findOneAndUpdate(
    { _id: key },
    { $inc: { seq: 1 } },
    { upsert: true, returnDocument: 'after' }
  );
  const seq = res?.seq ?? res?.value?.seq ?? 1;
  return `LOG-UKPBJ-${year}-${String(seq).padStart(4, '0')}`;
}

function parseJenisPermintaan(raw) {
  if (Array.isArray(raw)) {
    return raw.map((x) => String(x).trim()).filter(Boolean);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return parsed.map((x) => String(x).trim()).filter(Boolean);
        }
      } catch {
        // fallback comma-separated
      }
    }
    return trimmed.split(',').map((x) => x.trim()).filter(Boolean);
  }
  return [];
}

function mapUploadedFiles(files) {
  if (!Array.isArray(files)) return [];
  return files.map((f) => ({
    id: uniqid(),
    filename: f.filename,
    original_name: f.originalname,
    mimetype: f.mimetype,
    size: f.size,
    uploaded_at: new Date(),
  }));
}

router.post(
  '/create',
  requireLogbookRole('LB_PELAPOR'),
  handleUpload,
  async (req, res) => {
    try {
      console.log('📥 [LOGBOOK /create] Request masuk:', {
        nip: req.user?.profile?.nip,
        nama: req.user?.profile?.nama,
        kanal: req.body?.kanal_komunikasi,
        kategori_pihak: req.body?.kategori_pihak,
        files_count: Array.isArray(req.files) ? req.files.length : 0,
      });
      const waktuKejadianRaw = req.body?.waktu_kejadian;
      const kanalKomunikasi = String(req.body?.kanal_komunikasi || '').trim();
      const kategoriPihak = String(req.body?.kategori_pihak || '').trim();
      const namaPihak = String(req.body?.nama_pihak || '').trim();
      const namaPaket = String(req.body?.nama_paket || '').trim();
      const kronologi = String(req.body?.kronologi || '').trim();
      const responPelapor = String(req.body?.respon_pelapor || '').trim();
      const jenisPermintaan = parseJenisPermintaan(req.body?.jenis_permintaan);

      const waktuKejadian = waktuKejadianRaw ? new Date(waktuKejadianRaw) : null;
      if (!waktuKejadian || Number.isNaN(waktuKejadian.getTime())) {
        return res.status(400).json({ message: 'Waktu kejadian tidak valid.' });
      }
      if (!kanalKomunikasi || !kategoriPihak || jenisPermintaan.length === 0 || !kronologi || !responPelapor) {
        return res.status(400).json({
          message: 'Kanal komunikasi, kategori pihak, jenis permintaan, kronologi, dan respon pelapor wajib diisi.',
        });
      }

      const timestampLapor = new Date();
      const diffMs = timestampLapor.getTime() - waktuKejadian.getTime();
      const slaSafeHarbor = diffMs <= 24 * 60 * 60 * 1000;
      const year = timestampLapor.getFullYear();
      const kodeLogbook = await generateKodeLogbook(year);

      const profile = req.user?.profile || {};
      const lampiran = mapUploadedFiles(req.files);
      const doc = {
        id: uniqid(),
        kode_logbook: kodeLogbook,
        tahun: year,
        waktu_kejadian: waktuKejadian,
        timestamp_lapor: timestampLapor,
        sla_safe_harbor: slaSafeHarbor,
        selisih_jam_lapor: Math.max(0, Math.round((diffMs / (60 * 60 * 1000)) * 10) / 10),
        kanal_komunikasi: kanalKomunikasi,
        kategori_pihak: kategoriPihak,
        nama_pihak: namaPihak ? encryptAtRest(namaPihak) : null,
        jenis_permintaan: jenisPermintaan,
        nama_paket: namaPaket || null,
        kronologi: encryptAtRest(kronologi),
        respon_pelapor: responPelapor,
        lampiran,
        status: 'DIAJUKAN',
        risiko: null,
        tindak_lanjut: null,
        pelapor: {
          user_id: req.user?.id || null,
          nip: profile.nip || null,
          nama_lengkap: profile.nama || profile.username || '-',
          jabatan: profile.jabatan || '-',
          unit_kerja: profile.unit_kerja || '-',
        },
        klarifikasi: [],
        riwayat_status: [
          {
            status: 'DIAJUKAN',
            oleh_nip: profile.nip || null,
            oleh_nama: profile.nama || profile.username || '-',
            catatan: 'Laporan awal diajukan',
            waktu: timestampLapor,
          },
        ],
        created_at: timestampLapor,
        updated_at: timestampLapor,
      };

      const col = await getCollection('lb_logbook');
      await col.insertOne(doc);
      console.log('✅ [LOGBOOK /create] Tersimpan:', {
        id: doc.id,
        kode_logbook: kodeLogbook,
        nip: profile.nip,
        sla_safe_harbor: slaSafeHarbor,
        lampiran: lampiran.map((f) => f.original_name),
      });

      await writeAudit({
        user_id: req.user?.id || null,
        nip: profile.nip || null,
        action: 'LOGBOOK_CREATE',
        resource: 'LOGBOOK',
        resource_id: doc.id,
        req,
        payload: { kode_logbook: kodeLogbook, sla_safe_harbor: slaSafeHarbor },
      });

      notifyLogbook({
        targetRoles: ['LB_UKI', 'LB_INSPEKTORAT'],
        excludeUserId: req.user?.id,
        doc,
        title: `Laporan Logbook Baru (${kodeLogbook})`,
        body: `${doc.pelapor.nama_lengkap} melaporkan indikasi ${doc.jenis_permintaan[0]} via ${doc.kanal_komunikasi}.`,
      });

      return res.status(201).json({
        message: 'Laporan Logbook berhasil diajukan.',
        data: decryptLogbookDoc(doc),
      });
    } catch (err) {
      console.error('❌ [LOGBOOK /create] Error:', err.message);
      return res.status(500).json({ message: 'Gagal menyimpan laporan Logbook', error: err.message });
    }
  }
);

router.post(
  '/myList',
  requireLogbookRole('LB_PELAPOR', 'LB_UKI', 'LB_KEPALA_UKPBJ', 'LB_INSPEKTORAT'),
  async (req, res) => {
    try {
      const superAdminFlag = await isSuperAdmin(req);
      const baseQuery = getRoleQueryFilter(req, superAdminFlag);
      const filterQuery = { ...baseQuery };

      const status = String(req.body?.status || '').trim();
      const search = String(req.body?.search || '').trim();
      if (status) {
        filterQuery.status = status;
      }

      const page = Math.max(1, Number(req.body?.page) || 1);
      const limit = Math.min(50, Math.max(1, Number(req.body?.limit) || 20));
      const skip = (page - 1) * limit;

      const col = await getCollection('lb_logbook');
      let rows = [];
      let total = 0;

      if (search) {
        const regex = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        const candidates = await col.find(filterQuery).sort({ created_at: -1 }).toArray();
        const filtered = candidates
          .map(decryptLogbookDoc)
          .filter(
            (r) =>
              regex.test(r.kode_logbook || '') ||
              regex.test(r.nama_paket || '') ||
              regex.test(r.kronologi || '') ||
              regex.test(r.nama_pihak || '') ||
              regex.test(r.kanal_komunikasi || '') ||
              regex.test(r.pelapor?.nama_lengkap || '')
          );
        total = filtered.length;
        rows = filtered.slice(skip, skip + limit);
      } else {
        const [rawRows, count] = await Promise.all([
          col.find(filterQuery).sort({ created_at: -1 }).skip(skip).limit(limit).toArray(),
          col.countDocuments(filterQuery),
        ]);
        rows = rawRows.map(decryptLogbookDoc);
        total = count;
      }

      const allForSummary = await col
        .find(baseQuery, { projection: { status: 1, sla_safe_harbor: 1 } })
        .toArray();

      const summary = {
        total: allForSummary.length,
        diajukan: allForSummary.filter((x) => x.status === 'DIAJUKAN').length,
        perlu_klarifikasi: allForSummary.filter((x) => x.status === 'PERLU_KLARIFIKASI').length,
        selesai: allForSummary.filter((x) => x.status === 'SELESAI').length,
        safe_harbor: allForSummary.filter((x) => x.sla_safe_harbor === true).length,
      };

      return res.json({
        data: rows,
        total,
        page,
        limit,
        summary,
      });
    } catch (err) {
      return res.status(500).json({ message: 'Gagal memuat daftar Logbook', error: err.message });
    }
  }
);

router.post(
  '/detail',
  requireLogbookRole('LB_PELAPOR', 'LB_UKI', 'LB_KEPALA_UKPBJ', 'LB_INSPEKTORAT'),
  async (req, res) => {
    try {
      const id = String(req.body?.id || '').trim();
      if (!id) {
        return res.status(400).json({ message: 'ID Logbook wajib diisi.' });
      }

      const col = await getCollection('lb_logbook');
      const doc = await col.findOne({ $or: [{ id }, { kode_logbook: id }] });
      if (!doc) {
        return res.status(404).json({ message: 'Entri Logbook tidak ditemukan.' });
      }

      const superAdminFlag = await isSuperAdmin(req);
      const viewAll = canViewAllLogbook(req, superAdminFlag);
      if (!viewAll && doc.pelapor?.nip !== req.user?.profile?.nip) {
        return res.status(403).json({ message: 'Anda tidak berhak mengakses entri Logbook ini.' });
      }

      await writeAudit({
        user_id: req.user?.id || null,
        nip: req.user?.profile?.nip || null,
        action: 'LOGBOOK_VIEW',
        resource: 'LOGBOOK',
        resource_id: doc.id,
        req,
        payload: { kode_logbook: doc.kode_logbook },
      });

      return res.json({ data: decryptLogbookDoc(doc) });
    } catch (err) {
      return res.status(500).json({ message: 'Gagal mengambil detail Logbook', error: err.message });
    }
  }
);

router.post(
  '/addClarification',
  requireLogbookRole('LB_PELAPOR'),
  handleUpload,
  async (req, res) => {
    try {
      const id = String(req.body?.id || '').trim();
      const keterangan = String(req.body?.keterangan || '').trim();
      if (!id || !keterangan) {
        return res.status(400).json({ message: 'ID Logbook dan keterangan wajib diisi.' });
      }

      const col = await getCollection('lb_logbook');
      const doc = await col.findOne({ id });
      if (!doc) {
        return res.status(404).json({ message: 'Entri Logbook tidak ditemukan.' });
      }

      const superAdminFlag = await isSuperAdmin(req);
      if (!superAdminFlag && doc.pelapor?.nip !== req.user?.profile?.nip) {
        return res.status(403).json({ message: 'Anda tidak berhak mengubah entri Logbook ini.' });
      }

      if (!['DIAJUKAN', 'PERLU_KLARIFIKASI'].includes(doc.status)) {
        return res.status(400).json({
          message: 'Keterangan hanya dapat ditambahkan saat status masih DIAJUKAN atau PERLU_KLARIFIKASI.',
        });
      }

      const now = new Date();
      const profile = req.user?.profile || {};
      const newFiles = mapUploadedFiles(req.files);
      const entry = {
        id: uniqid(),
        oleh_nip: profile.nip || null,
        oleh_nama: profile.nama || profile.username || '-',
        keterangan: encryptAtRest(keterangan),
        lampiran: newFiles,
        waktu: now,
      };

      const nextStatus = doc.status === 'PERLU_KLARIFIKASI' ? 'DIAJUKAN' : doc.status;
      const updateOps = {
        $push: {
          klarifikasi: entry,
          ...(newFiles.length > 0 ? { lampiran: { $each: newFiles } } : {}),
          riwayat_status: {
            status: nextStatus,
            oleh_nip: profile.nip || null,
            oleh_nama: profile.nama || profile.username || '-',
            catatan: `Pelapor menambahkan keterangan: ${keterangan.slice(0, 120)}`,
            waktu: now,
          },
        },
        $set: {
          status: nextStatus,
          updated_at: now,
        },
      };

      await col.updateOne({ _id: doc._id }, updateOps);
      const updated = await col.findOne({ _id: doc._id });

      await writeAudit({
        user_id: req.user?.id || null,
        nip: profile.nip || null,
        action: 'LOGBOOK_CLARIFICATION',
        resource: 'LOGBOOK',
        resource_id: doc.id,
        req,
        payload: { kode_logbook: doc.kode_logbook, files_added: newFiles.length },
      });

      notifyLogbook({
        targetRoles: ['LB_UKI'],
        excludeUserId: req.user?.id,
        doc: updated,
        title: `Klarifikasi Pelapor (${doc.kode_logbook})`,
        body: `${profile.nama || 'Pelapor'} menambahkan keterangan/lampiran tambahan.`,
      });

      return res.json({
        message: 'Keterangan tambahan berhasil disimpan.',
        data: decryptLogbookDoc(updated),
      });
    } catch (err) {
      return res.status(500).json({ message: 'Gagal menambahkan keterangan', error: err.message });
    }
  }
);

router.get(
  '/attachment/:logbookId/:fileId',
  requireLogbookRole('LB_PELAPOR', 'LB_UKI', 'LB_KEPALA_UKPBJ', 'LB_INSPEKTORAT'),
  async (req, res) => {
    try {
      const { logbookId, fileId } = req.params;
      const col = await getCollection('lb_logbook');
      const doc = await col.findOne({ id: logbookId });
      if (!doc) {
        return res.status(404).json({ message: 'Entri Logbook tidak ditemukan.' });
      }

      const superAdminFlag = await isSuperAdmin(req);
      const viewAll = canViewAllLogbook(req, superAdminFlag);
      if (!viewAll && doc.pelapor?.nip !== req.user?.profile?.nip) {
        return res.status(403).json({ message: 'Anda tidak berhak mengunduh lampiran ini.' });
      }

      const fileMeta = (doc.lampiran || []).find((f) => f.id === fileId);
      if (!fileMeta) {
        return res.status(404).json({ message: 'Lampiran tidak ditemukan.' });
      }

      const safeName = path.basename(fileMeta.filename);
      const fullPath = path.join(UPLOAD_DIR, safeName);
      if (!fs.existsSync(fullPath)) {
        return res.status(404).json({ message: 'File lampiran tidak ditemukan di server.' });
      }

      return res.sendFile(fullPath);
    } catch (err) {
      return res.status(500).json({ message: 'Gagal mengambil lampiran', error: err.message });
    }
  }
);

router.post(
  '/requestClarification',
  requireLogbookRole('LB_UKI', 'LB_KEPALA_UKPBJ'),
  async (req, res) => {
    try {
      const id = String(req.body?.id || '').trim();
      const catatan = String(req.body?.catatan || '').trim();
      if (!id || !catatan) {
        return res.status(400).json({ message: 'ID Logbook dan catatan klarifikasi wajib diisi.' });
      }

      const col = await getCollection('lb_logbook');
      const doc = await col.findOne({ id });
      if (!doc) {
        return res.status(404).json({ message: 'Entri Logbook tidak ditemukan.' });
      }
      if (!['DIAJUKAN', 'DIVERIFIKASI', 'DITERUSKAN_KEPALA'].includes(doc.status)) {
        return res.status(400).json({
          message: `Tidak dapat meminta klarifikasi pada status ${doc.status}.`,
        });
      }

      const now = new Date();
      const profile = req.user?.profile || {};
      await col.updateOne(
        { _id: doc._id },
        {
          $set: { status: 'PERLU_KLARIFIKASI', updated_at: now },
          $push: {
            riwayat_status: {
              status: 'PERLU_KLARIFIKASI',
              oleh_nip: profile.nip || null,
              oleh_nama: profile.nama || profile.username || '-',
              catatan: `Permintaan klarifikasi: ${catatan}`,
              waktu: now,
            },
          },
        }
      );

      const updated = await col.findOne({ _id: doc._id });
      await writeAudit({
        user_id: req.user?.id || null,
        nip: profile.nip || null,
        action: 'LOGBOOK_REQUEST_CLARIFICATION',
        resource: 'LOGBOOK',
        resource_id: doc.id,
        req,
        payload: { kode_logbook: doc.kode_logbook },
      });

      notifyLogbook({
        targetNip: doc.pelapor?.nip,
        targetUserId: doc.pelapor?.user_id,
        excludeUserId: req.user?.id,
        doc: updated,
        title: `Permintaan Klarifikasi (${doc.kode_logbook})`,
        body: catatan,
      });

      return res.json({ message: 'Permintaan klarifikasi berhasil dikirim ke Pelapor.', data: decryptLogbookDoc(updated) });
    } catch (err) {
      return res.status(500).json({ message: 'Gagal meminta klarifikasi', error: err.message });
    }
  }
);

router.post(
  '/verifyUki',
  requireLogbookRole('LB_UKI'),
  async (req, res) => {
    try {
      const id = String(req.body?.id || '').trim();
      const risiko = String(req.body?.risiko || '').trim().toUpperCase();
      const tindakanMitigasi = String(req.body?.tindakan_mitigasi || '').trim();
      const tindakLanjut = String(req.body?.tindak_lanjut || '').trim().toUpperCase();
      const catatan = String(req.body?.catatan || '').trim();

      if (!id || !['RENDAH', 'SEDANG', 'TINGGI'].includes(risiko) || !tindakanMitigasi || !tindakLanjut) {
        return res.status(400).json({
          message: 'Risiko (RENDAH/SEDANG/TINGGI), tindakan mitigasi, dan tindak lanjut wajib diisi.',
        });
      }

      const col = await getCollection('lb_logbook');
      const doc = await col.findOne({ id });
      if (!doc) {
        return res.status(404).json({ message: 'Entri Logbook tidak ditemukan.' });
      }

      let nextStatus = 'DIVERIFIKASI';
      if (['USUL_ROTASI_POKJA', 'USUL_DITERUSKAN_UPG'].includes(tindakLanjut)) {
        nextStatus = 'DITERUSKAN_KEPALA';
      } else if (tindakLanjut === 'SELESAI') {
        nextStatus = 'SELESAI';
      }

      const now = new Date();
      const profile = req.user?.profile || {};
      const verifikasiInfo = {
        risiko,
        tindakan_mitigasi: tindakanMitigasi,
        tindak_lanjut: tindakLanjut,
        catatan: catatan || null,
        oleh_nip: profile.nip || null,
        oleh_nama: profile.nama || profile.username || '-',
        waktu: now,
      };

      await col.updateOne(
        { _id: doc._id },
        {
          $set: {
            risiko,
            tindakan_mitigasi: tindakanMitigasi,
            tindak_lanjut: tindakLanjut,
            status: nextStatus,
            diverifikasi_uki: verifikasiInfo,
            updated_at: now,
          },
          $push: {
            riwayat_status: {
              status: nextStatus,
              oleh_nip: profile.nip || null,
              oleh_nama: profile.nama || profile.username || '-',
              catatan: `Verifikasi UKI — Risiko: ${risiko}, Tindak Lanjut: ${tindakLanjut}${catatan ? ` (${catatan})` : ''}`,
              waktu: now,
            },
          },
        }
      );

      const updated = await col.findOne({ _id: doc._id });
      await writeAudit({
        user_id: req.user?.id || null,
        nip: profile.nip || null,
        action: 'LOGBOOK_VERIFY_UKI',
        resource: 'LOGBOOK',
        resource_id: doc.id,
        req,
        payload: { kode_logbook: doc.kode_logbook, risiko, tindak_lanjut: tindakLanjut, next_status: nextStatus },
      });

      const ukiTargets = [];
      if (nextStatus === 'DITERUSKAN_KEPALA' || risiko === 'SEDANG' || risiko === 'TINGGI') {
        ukiTargets.push('LB_KEPALA_UKPBJ');
      }
      if (risiko === 'TINGGI') {
        ukiTargets.push('LB_INSPEKTORAT');
      }
      notifyLogbook({
        targetRoles: ukiTargets,
        targetNip: doc.pelapor?.nip,
        targetUserId: doc.pelapor?.user_id,
        excludeUserId: req.user?.id,
        doc: updated,
        title: `Verifikasi UKI (${doc.kode_logbook})`,
        body: `Risiko ${risiko} • Status: ${nextStatus}`,
      });

      return res.json({ message: 'Verifikasi UKI berhasil disimpan.', data: decryptLogbookDoc(updated) });
    } catch (err) {
      return res.status(500).json({ message: 'Gagal menyimpan verifikasi UKI', error: err.message });
    }
  }
);

router.post(
  '/decideKepala',
  requireLogbookRole('LB_KEPALA_UKPBJ'),
  async (req, res) => {
    try {
      const id = String(req.body?.id || '').trim();
      const keputusan = String(req.body?.keputusan || '').trim().toUpperCase();
      const catatan = String(req.body?.catatan || '').trim();

      if (!id || !['ROTASI_POKJA', 'DITERUSKAN_UPG', 'PEMANTAUAN_KHUSUS', 'SELESAI'].includes(keputusan)) {
        return res.status(400).json({ message: 'ID Logbook dan keputusan Kepala UKPBJ wajib valid.' });
      }

      const col = await getCollection('lb_logbook');
      const doc = await col.findOne({ id });
      if (!doc) {
        return res.status(404).json({ message: 'Entri Logbook tidak ditemukan.' });
      }

      let nextStatus = 'DIVERIFIKASI';
      if (keputusan === 'DITERUSKAN_UPG') nextStatus = 'DITERUSKAN_UPG';
      else if (keputusan === 'SELESAI') nextStatus = 'SELESAI';

      const now = new Date();
      const profile = req.user?.profile || {};
      await col.updateOne(
        { _id: doc._id },
        {
          $set: {
            tindak_lanjut: keputusan,
            status: nextStatus,
            putusan_kepala: {
              keputusan,
              catatan: catatan || null,
              oleh_nip: profile.nip || null,
              oleh_nama: profile.nama || profile.username || '-',
              waktu: now,
            },
            updated_at: now,
          },
          $push: {
            riwayat_status: {
              status: nextStatus,
              oleh_nip: profile.nip || null,
              oleh_nama: profile.nama || profile.username || '-',
              catatan: `Putusan Kepala UKPBJ: ${keputusan}${catatan ? ` (${catatan})` : ''}`,
              waktu: now,
            },
          },
        }
      );

      const updated = await col.findOne({ _id: doc._id });
      await writeAudit({
        user_id: req.user?.id || null,
        nip: profile.nip || null,
        action: 'LOGBOOK_DECIDE_KEPALA',
        resource: 'LOGBOOK',
        resource_id: doc.id,
        req,
        payload: { kode_logbook: doc.kode_logbook, keputusan, next_status: nextStatus },
      });

      const kepalaTargets = ['LB_UKI'];
      if (nextStatus === 'DITERUSKAN_UPG') {
        kepalaTargets.push('LB_INSPEKTORAT');
      }
      notifyLogbook({
        targetRoles: kepalaTargets,
        targetNip: doc.pelapor?.nip,
        targetUserId: doc.pelapor?.user_id,
        excludeUserId: req.user?.id,
        doc: updated,
        title: `Putusan Kepala UKPBJ (${doc.kode_logbook})`,
        body: `Keputusan: ${keputusan} • Status: ${nextStatus}`,
      });

      return res.json({ message: 'Keputusan Kepala UKPBJ berhasil disimpan.', data: decryptLogbookDoc(updated) });
    } catch (err) {
      return res.status(500).json({ message: 'Gagal menyimpan keputusan Kepala UKPBJ', error: err.message });
    }
  }
);

router.post(
  '/confirmInspektorat',
  requireLogbookRole('LB_INSPEKTORAT'),
  async (req, res) => {
    try {
      const id = String(req.body?.id || '').trim();
      const catatanUpg = String(req.body?.catatan_upg || '').trim();
      if (!id || !catatanUpg) {
        return res.status(400).json({ message: 'ID Logbook dan catatan tindak lanjut UPG wajib diisi.' });
      }

      const col = await getCollection('lb_logbook');
      const doc = await col.findOne({ id });
      if (!doc) {
        return res.status(404).json({ message: 'Entri Logbook tidak ditemukan.' });
      }
      if (doc.status !== 'DITERUSKAN_UPG' && doc.risiko !== 'TINGGI') {
        return res.status(403).json({
          message: 'Inspektorat hanya dapat menindaklanjuti entri berstatus DITERUSKAN_UPG atau berisiko TINGGI.',
        });
      }

      const now = new Date();
      const profile = req.user?.profile || {};
      await col.updateOne(
        { _id: doc._id },
        {
          $set: {
            status: 'DITERIMA_UPG',
            tindak_lanjut_upg: {
              catatan: catatanUpg,
              oleh_nip: profile.nip || null,
              oleh_nama: profile.nama || profile.username || '-',
              waktu: now,
            },
            updated_at: now,
          },
          $push: {
            riwayat_status: {
              status: 'DITERIMA_UPG',
              oleh_nip: profile.nip || null,
              oleh_nama: profile.nama || profile.username || '-',
              catatan: `Diterima Inspektorat/UPG: ${catatanUpg}`,
              waktu: now,
            },
          },
        }
      );

      const updated = await col.findOne({ _id: doc._id });
      await writeAudit({
        user_id: req.user?.id || null,
        nip: profile.nip || null,
        action: 'LOGBOOK_CONFIRM_UPG',
        resource: 'LOGBOOK',
        resource_id: doc.id,
        req,
        payload: { kode_logbook: doc.kode_logbook },
      });

      notifyLogbook({
        targetRoles: ['LB_UKI', 'LB_KEPALA_UKPBJ'],
        targetNip: doc.pelapor?.nip,
        targetUserId: doc.pelapor?.user_id,
        excludeUserId: req.user?.id,
        doc: updated,
        title: `Diterima Inspektorat/UPG (${doc.kode_logbook})`,
        body: catatanUpg,
      });

      return res.json({ message: 'Konfirmasi penerimaan UPG/Inspektorat berhasil disimpan.', data: decryptLogbookDoc(updated) });
    } catch (err) {
      return res.status(500).json({ message: 'Gagal menyimpan konfirmasi Inspektorat', error: err.message });
    }
  }
);

router.post(
  '/completeUpg',
  requireLogbookRole('LB_INSPEKTORAT', 'LB_KEPALA_UKPBJ'),
  async (req, res) => {
    try {
      const id = String(req.body?.id || '').trim();
      const catatanSelesai = String(req.body?.catatan_selesai || '').trim();
      if (!id || !catatanSelesai) {
        return res.status(400).json({ message: 'ID Logbook dan catatan penyelesaian wajib diisi.' });
      }

      const col = await getCollection('lb_logbook');
      const doc = await col.findOne({ id });
      if (!doc) {
        return res.status(404).json({ message: 'Entri Logbook tidak ditemukan.' });
      }
      if (doc.status !== 'DITERIMA_UPG') {
        return res.status(400).json({ message: 'Hanya entri berstatus DITERIMA_UPG yang dapat ditandai selesai.' });
      }

      const now = new Date();
      const profile = req.user?.profile || {};
      await col.updateOne(
        { _id: doc._id },
        {
          $set: {
            status: 'SELESAI',
            penyelesaian_upg: {
              catatan: catatanSelesai,
              oleh_nip: profile.nip || null,
              oleh_nama: profile.nama || profile.username || '-',
              waktu: now,
            },
            updated_at: now,
          },
          $push: {
            riwayat_status: {
              status: 'SELESAI',
              oleh_nip: profile.nip || null,
              oleh_nama: profile.nama || profile.username || '-',
              catatan: `Penanganan UPG selesai: ${catatanSelesai}`,
              waktu: now,
            },
          },
        }
      );

      const updated = await col.findOne({ _id: doc._id });
      await writeAudit({
        user_id: req.user?.id || null,
        nip: profile.nip || null,
        action: 'LOGBOOK_COMPLETE',
        resource: 'LOGBOOK',
        resource_id: doc.id,
        req,
        payload: { kode_logbook: doc.kode_logbook },
      });

      notifyLogbook({
        targetRoles: ['LB_UKI', 'LB_KEPALA_UKPBJ'],
        targetNip: doc.pelapor?.nip,
        targetUserId: doc.pelapor?.user_id,
        excludeUserId: req.user?.id,
        doc: updated,
        title: `Kasus Logbook Selesai (${doc.kode_logbook})`,
        body: catatanSelesai,
      });

      return res.json({ message: 'Laporan Logbook berhasil ditandai SELESAI.', data: decryptLogbookDoc(updated) });
    } catch (err) {
      return res.status(500).json({ message: 'Gagal menandai selesai', error: err.message });
    }
  }
);

router.post(
  '/delete',
  requireLogbookRole('SUPER_ADMIN'),
  async (req, res) => {
    try {
      const id = String(req.body?.id || '').trim();
      if (!id) {
        return res.status(400).json({ message: 'ID Logbook wajib diisi.' });
      }

      const col = await getCollection('lb_logbook');
      const doc = await col.findOne({ $or: [{ id }, { kode_logbook: id }] });
      if (!doc) {
        return res.status(404).json({ message: 'Entri Logbook tidak ditemukan.' });
      }

      // Kumpulkan semua file lampiran dari entri utama & klarifikasi
      const fileSet = new Set();
      for (const f of doc.lampiran || []) {
        if (f?.filename) fileSet.add(path.basename(f.filename));
      }
      for (const k of doc.klarifikasi || []) {
        for (const f of k?.lampiran || []) {
          if (f?.filename) fileSet.add(path.basename(f.filename));
        }
      }

      let deletedFiles = 0;
      for (const fname of fileSet) {
        const fullPath = path.join(UPLOAD_DIR, fname);
        if (fs.existsSync(fullPath)) {
          fs.unlinkSync(fullPath);
          deletedFiles++;
        }
      }

      await col.deleteOne({ _id: doc._id });

      // Immutable Audit Trail: riwayat lb_audit_log TIDAK dihapus, melainkan dicatat aksi penghapusannya
      const profile = req.user?.profile || {};
      await writeAudit({
        user_id: req.user?.id || null,
        nip: profile.nip || null,
        action: 'LOGBOOK_DELETE',
        resource: 'LOGBOOK',
        resource_id: doc.id,
        req,
        payload: { kode_logbook: doc.kode_logbook, deleted_files: deletedFiles },
      });

      try {
        const notifCol = await getCollection('notifikasi');
        await notifCol.deleteMany({ $or: [{ logbook_id: doc.id }, { 'data.logbook_id': doc.id }] });
      } catch {
        // abaikan jika koleksi notifikasi tidak ada
      }

      return res.json({
        message: `Laporan ${doc.kode_logbook} dan ${deletedFiles} file bukti dukung terkait berhasil dihapus permanen.`,
        deleted_id: doc.id,
        deleted_files: deletedFiles,
      });
    } catch (err) {
      return res.status(500).json({ message: 'Gagal menghapus laporan Logbook', error: err.message });
    }
  }
);

router.post(
  '/dashboardStats',
  requireLogbookRole('LB_UKI', 'LB_KEPALA_UKPBJ', 'LB_INSPEKTORAT'),
  async (req, res) => {
    try {
      const superAdminFlag = await isSuperAdmin(req);
      const baseQuery = getRoleQueryFilter(req, superAdminFlag);
      const query = { ...baseQuery };

      const month = Number(req.body?.month);
      const year = Number(req.body?.year);
      if (year > 2000 && month >= 1 && month <= 12) {
        const start = new Date(year, month - 1, 1);
        const end = new Date(year, month, 1);
        query.timestamp_lapor = { $gte: start, $lt: end };
      } else if (year > 2000) {
        const start = new Date(year, 0, 1);
        const end = new Date(year + 1, 0, 1);
        query.timestamp_lapor = { $gte: start, $lt: end };
      }

      const col = await getCollection('lb_logbook');
      const rows = await col.find(query).sort({ timestamp_lapor: -1 }).toArray();

      const nowMs = Date.now();
      const statusCounts = {};
      const risikoCounts = { RENDAH: 0, SEDANG: 0, TINGGI: 0, BELUM_DINILAI: 0 };
      const kanalCounts = {};
      const jenisCounts = {};
      let safeHarbor = 0;
      let slaTerlambatProses = 0;

      const register = rows.map((r) => {
        statusCounts[r.status] = (statusCounts[r.status] || 0) + 1;
        if (r.risiko && risikoCounts[r.risiko] !== undefined) {
          risikoCounts[r.risiko] += 1;
        } else {
          risikoCounts.BELUM_DINILAI += 1;
        }
        if (r.kanal_komunikasi) {
          kanalCounts[r.kanal_komunikasi] = (kanalCounts[r.kanal_komunikasi] || 0) + 1;
        }
        for (const j of r.jenis_permintaan || []) {
          jenisCounts[j] = (jenisCounts[j] || 0) + 1;
        }
        if (r.sla_safe_harbor) safeHarbor += 1;

        const ageHours = r.timestamp_lapor
          ? (nowMs - new Date(r.timestamp_lapor).getTime()) / (60 * 60 * 1000)
          : 0;
        const isSlaTerlambat =
          (r.status === 'DIAJUKAN' && ageHours > 48) ||
          (r.status === 'DITERUSKAN_KEPALA' && ageHours > 72);
        if (isSlaTerlambat) slaTerlambatProses += 1;

        const plain = decryptLogbookDoc(r);
        return {
          ...plain,
          sla_terlambat_proses: isSlaTerlambat,
        };
      });

      return res.json({
        kpi: {
          total: rows.length,
          safe_harbor: safeHarbor,
          late_lapor: rows.length - safeHarbor,
          diajukan: statusCounts.DIAJUKAN || 0,
          perlu_klarifikasi: statusCounts.PERLU_KLARIFIKASI || 0,
          diverifikasi: statusCounts.DIVERIFIKASI || 0,
          diteruskan_kepala: statusCounts.DITERUSKAN_KEPALA || 0,
          diteruskan_upg: statusCounts.DITERUSKAN_UPG || 0,
          diterima_upg: statusCounts.DITERIMA_UPG || 0,
          selesai: statusCounts.SELESAI || 0,
          sla_terlambat_proses: slaTerlambatProses,
        },
        by_status: Object.entries(statusCounts).map(([name, count]) => ({ name, count })),
        by_risiko: Object.entries(risikoCounts).map(([name, count]) => ({ name, count })),
        by_kanal: Object.entries(kanalCounts).map(([name, count]) => ({ name, count })),
        by_jenis: Object.entries(jenisCounts).map(([name, count]) => ({ name, count })),
        register,
      });
    } catch (err) {
      return res.status(500).json({ message: 'Gagal memuat statistik Dashboard Logbook', error: err.message });
    }
  }
);

router.post(
  '/auditLogs',
  requireLogbookRole('LB_INSPEKTORAT'),
  async (req, res) => {
    try {
      const resource = String(req.body?.resource || '').trim();
      const query = resource ? { resource } : {};
      const auditCol = await getCollection('lb_audit_log');
      const rows = await auditCol
        .find(query)
        .sort({ created_at: -1 })
        .limit(100)
        .toArray();
      return res.json({ data: rows });
    } catch (err) {
      return res.status(500).json({ message: 'Gagal memuat log audit', error: err.message });
    }
  }
);

module.exports = router;
