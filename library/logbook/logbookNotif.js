const uniqid = require('uniqid');
const { getCollection } = require('../../db/mongodb/controller');
const { sendPushNotification } = require('../firebase/firebaseAdmin');

/**
 * Mengirim notifikasi in-app (koleksi `notifikasi`) + FCM push notification
 * untuk alur Logbook Digital UKPBJ ke role dan/atau Pelapor terkait.
 */
async function notifyLogbook({
  targetRoles = [],
  targetNip = null,
  targetUserId = null,
  excludeUserId = null,
  doc,
  title,
  body,
}) {
  try {
    if (!doc || !doc.id) return;

    const lbAksesCol = await getCollection('lb_akses');
    const klpCol = await getCollection('menu_klp');

    const recipientsMap = new Map();

    if (Array.isArray(targetRoles) && targetRoles.length > 0) {
      const klps = await klpCol
        .find({ kode_role: { $in: targetRoles } }, { projection: { id: 1 } })
        .toArray();
      const klpIds = klps.map((k) => String(k.id));

      if (klpIds.length > 0) {
        const roleUsers = await lbAksesCol
          .find({
            status: 'AKTIF',
            $or: [
              { menu_klp_id: { $in: klpIds } },
              { menu_klp_ids: { $in: klpIds } },
            ],
          })
          .toArray();
        for (const u of roleUsers) {
          if (u?.id) recipientsMap.set(String(u.id), u);
        }
      }
    }

    if (targetNip || targetUserId) {
      const orConds = [];
      if (targetNip) orConds.push({ nip: String(targetNip) });
      if (targetUserId) orConds.push({ id: String(targetUserId) });
      const directUsers = await lbAksesCol
        .find({ status: 'AKTIF', $or: orConds })
        .toArray();
      for (const u of directUsers) {
        if (u?.id) recipientsMap.set(String(u.id), u);
      }
    }

    if (excludeUserId) {
      recipientsMap.delete(String(excludeUserId));
    }

    const recipients = Array.from(recipientsMap.values());
    if (recipients.length === 0) return;

    const now = new Date();
    const notifCol = await getCollection('notifikasi');
    const notifDocs = recipients.map((u) => ({
      id: uniqid(),
      user_id: String(u.id),
      logbook_id: String(doc.id),
      kode_logbook: String(doc.kode_logbook || ''),
      type: 'logbook',
      title,
      message: body,
      read: false,
      data: {
        type: 'logbook',
        action: 'view_logbook',
        logbook_id: String(doc.id),
        kode_logbook: String(doc.kode_logbook || ''),
        status: String(doc.status || ''),
      },
      created_at: now,
    }));

    await notifCol.insertMany(notifDocs);

    const fcmTokens = recipients
      .map((u) => u.fcm_token)
      .filter((t) => typeof t === 'string' && t.trim().length > 0);

    if (fcmTokens.length > 0) {
      await sendPushNotification(fcmTokens, title, body, {
        type: 'logbook',
        action: 'view_logbook',
        logbook_id: String(doc.id),
        kode_logbook: String(doc.kode_logbook || ''),
        status: String(doc.status || ''),
      });
    }
  } catch (err) {
    console.error('[logbookNotif] Gagal mengirim notifikasi:', err.message);
  }
}

module.exports = { notifyLogbook };
