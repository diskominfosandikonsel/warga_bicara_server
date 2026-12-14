const { getCollection } = require('../db/mongodb/controller');

function getUserRoles(req) {
  const auth = req.user?.auth || {};
  if (Array.isArray(auth.kode_roles) && auth.kode_roles.length > 0) {
    return auth.kode_roles;
  }
  return auth.kode_role ? [auth.kode_role] : [];
}

async function isSuperAdmin(req) {
  if (!req.user || !req.user.auth) return false;
  if (getUserRoles(req).includes('SUPER_ADMIN')) return true;

  const auth = req.user.auth;
  const klpIds = Array.isArray(auth.authorizations) && auth.authorizations.length > 0
    ? auth.authorizations.map(String)
    : auth.authorization != null ? [String(auth.authorization)] : [];

  if (klpIds.length === 0) return false;

  const klpCol = await getCollection('menu_klp');
  const klps = await klpCol.find({
    $expr: { $in: [{ $toString: '$id' }, klpIds] },
  }).toArray();
  return klps.some(
    (klp) =>
      klp.kode_role === 'SUPER_ADMIN' ||
      /^administrator$/i.test(String(klp.uraian || '').trim())
  );
}

/**
 * Middleware otorisasi berbasis kode_role untuk modul Logbook & Akses ASN.
 * Mendukung multi-role; Administrator (lokal maupun ASN dengan kelompok Administrator) selalu lolos.
 */
function requireLogbookRole(...allowedRoles) {
  return async (req, res, next) => {
    try {
      if (!req.user) {
        return res.status(401).json({ message: 'Tidak ter-Authorisasi' });
      }

      if (await isSuperAdmin(req)) {
        return next();
      }

      if (req.user.auth?.source !== 'EGOV') {
        return res.status(403).json({
          message: 'Akses ditolak: fitur ini khusus untuk ASN terdaftar atau Administrator.',
        });
      }

      const roles = getUserRoles(req);
      const hasAccess = roles.some((r) => allowedRoles.includes(r));
      if (!hasAccess) {
        console.warn('[logbookMiddleware] 403 akses ditolak:', {
          path: req.originalUrl,
          nip: req.user?.profile?.nip,
          roles,
          required: allowedRoles,
        });
        return res.status(403).json({
          message: 'Anda tidak memiliki hak akses untuk tindakan ini.',
        });
      }

      return next();
    } catch (err) {
      return res.status(500).json({ message: 'Gagal memverifikasi hak akses', error: err.message });
    }
  };
}

/**
 * Memblokir token ASN E-Gov (non-Administrator) dari endpoint warga/admin lama
 * yang belum melewati sideMenuMidleware.
 */
async function blockNonSuperAdminEgov(req, res, next) {
  try {
    if (req.user?.auth?.source !== 'EGOV') {
      return next();
    }
    if (await isSuperAdmin(req)) {
      return next();
    }
    return res.status(403).json({
      message: 'Akses ditolak: akun ASN Logbook tidak memiliki izin mengakses endpoint ini.',
    });
  } catch (err) {
    return res.status(500).json({ message: 'Gagal memverifikasi hak akses', error: err.message });
  }
}

module.exports = {
  isSuperAdmin,
  requireLogbookRole,
  blockNonSuperAdminEgov,
};
