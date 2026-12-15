const crypto = require('crypto');

const PREFIX = 'enc:v1:';

function getAesKey() {
  const secret =
    process.env.LOGBOOK_ENC_KEY ||
    process.env.TOKEN_SECRET ||
    'warga-bicara-logbook-at-rest-v1';
  return crypto.createHash('sha256').update(String(secret)).digest();
}

function encryptAtRest(value) {
  if (value === null || value === undefined || value === '') return value;
  const str = String(value);
  if (str.startsWith(PREFIX)) return str;

  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getAesKey(), iv);
  const encrypted = Buffer.concat([cipher.update(str, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  return `${PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

function decryptAtRest(value) {
  if (typeof value !== 'string' || !value.startsWith(PREFIX)) return value;
  try {
    const parts = value.slice(PREFIX.length).split(':');
    if (parts.length !== 3) return value;
    const [ivB64, tagB64, dataB64] = parts;
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      getAesKey(),
      Buffer.from(ivB64, 'base64')
    );
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(dataB64, 'base64')),
      decipher.final(),
    ]);
    return decrypted.toString('utf8');
  } catch {
    return value;
  }
}

function decryptLogbookDoc(doc) {
  if (!doc || typeof doc !== 'object') return doc;
  return {
    ...doc,
    nama_pihak: decryptAtRest(doc.nama_pihak),
    kronologi: decryptAtRest(doc.kronologi),
    klarifikasi: Array.isArray(doc.klarifikasi)
      ? doc.klarifikasi.map((k) =>
          k && typeof k === 'object'
            ? { ...k, keterangan: decryptAtRest(k.keterangan) }
            : k
        )
      : doc.klarifikasi,
  };
}

module.exports = {
  encryptAtRest,
  decryptAtRest,
  decryptLogbookDoc,
};
