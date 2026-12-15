const crypto = require('crypto');
const uniqid = require('uniqid');
const { getCollection } = require('../../db/mongodb/controller');

async function writeAudit({
  user_id = null,
  nip = null,
  action,
  resource = 'AUTH',
  resource_id = null,
  req = null,
  payload = null,
}) {
  try {
    const col = await getCollection('lb_audit_log');
    const ip = req
      ? req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip || null
      : null;
    const user_agent = req ? req.get('user-agent') || null : null;
    const id = uniqid();
    const created_at = new Date();
    const integrity_hash = crypto
      .createHash('sha256')
      .update(
        JSON.stringify({
          id,
          user_id,
          nip,
          action,
          resource,
          resource_id,
          payload,
          created_at: created_at.toISOString(),
        })
      )
      .digest('hex');

    await col.insertOne({
      id,
      user_id,
      nip,
      action,
      resource,
      resource_id,
      ip,
      user_agent,
      payload,
      immutable: true,
      integrity_hash,
      created_at,
    });
  } catch (err) {
    console.error('[auditLog] Gagal menulis audit log:', err.message);
  }
}

module.exports = { writeAudit };
