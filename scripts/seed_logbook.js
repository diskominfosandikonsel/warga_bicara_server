require('dotenv').config({ path: require('path').resolve(__dirname, '../.env') });
const uniqid = require('uniqid');
const { getCollection } = require('../db/mongodb/controller');
const { connectDB, closeDB } = require('../db/mongodb/connection');

const ASN_GROUPS = [
  {
    uraian: 'Logbook - Pelapor UKPBJ',
    kode_role: 'LB_PELAPOR',
    tipe: 'ASN',
    urutan: 10,
    logbookPerm: { readx: 1, addx: 1, updatex: 1, deletex: 0 },
  },
  {
    uraian: 'Logbook - UKI',
    kode_role: 'LB_UKI',
    tipe: 'ASN',
    urutan: 11,
    logbookPerm: { readx: 1, addx: 0, updatex: 1, deletex: 0 },
  },
  {
    uraian: 'Logbook - Kepala UKPBJ',
    kode_role: 'LB_KEPALA_UKPBJ',
    tipe: 'ASN',
    urutan: 12,
    logbookPerm: { readx: 1, addx: 1, updatex: 1, deletex: 0 },
  },
  {
    uraian: 'Logbook - Inspektorat',
    kode_role: 'LB_INSPEKTORAT',
    tipe: 'ASN',
    urutan: 13,
    logbookPerm: { readx: 1, addx: 0, updatex: 0, deletex: 0 },
  },
];

async function upsertMenu(menuCol, { route, uraian, parent, icon, icon_color, multiple, defaultUrutan }) {
  const existing = await menuCol.findOne({ route });
  if (existing) {
    console.log(`  [menu] sudah ada: ${uraian} (${route}) -> id=${existing.id}`);
    return existing;
  }

  let urutan = defaultUrutan;
  if (urutan == null) {
    const last = await menuCol.find({ parent }).sort({ urutan: -1 }).limit(1).toArray();
    urutan = last.length > 0 && typeof last[0].urutan === 'number' ? last[0].urutan + 1 : 1;
  }

  const doc = {
    id: uniqid(),
    uraian,
    multiple: Boolean(multiple),
    parent: parent || null,
    icon: icon || 'bi bi-circle',
    text_color: '',
    icon_color: icon_color || 'text-primary',
    route,
    urutan,
  };
  await menuCol.insertOne(doc);
  console.log(`  [menu] dibuat: ${uraian} (${route}) -> id=${doc.id}`);
  return doc;
}

async function upsertMenuPermission(klpListCol, menuKlpId, menuId, perm) {
  const existing = await klpListCol.findOne({
    menu_klp_id: menuKlpId,
    menu_id: menuId,
  });
  if (existing) {
    await klpListCol.updateOne(
      { _id: existing._id },
      {
        $set: {
          readx: perm.readx,
          addx: perm.addx,
          updatex: perm.updatex,
          deletex: perm.deletex,
        },
      }
    );
    return;
  }
  await klpListCol.insertOne({
    id: uniqid(),
    menu_id: menuId,
    menu_klp_id: menuKlpId,
    readx: perm.readx,
    addx: perm.addx,
    updatex: perm.updatex,
    deletex: perm.deletex,
  });
}

async function main() {
  const db = await connectDB();
  const menuCol = await getCollection('menu');
  const klpCol = await getCollection('menu_klp');
  const klpListCol = await getCollection('menu_klp_list');

  console.log('1. Menyiapkan menu Logbook Digital & Akses ASN...');
  const dataMasterMenu = await menuCol.findOne({
    uraian: { $regex: /^data\s*master$/i },
    parent: null,
  });

  const logbookMenu = await upsertMenu(menuCol, {
    route: '/Logbook',
    uraian: 'Logbook Digital',
    parent: null,
    icon: 'bi bi-journal-check',
    icon_color: 'text-primary',
    multiple: false,
    defaultUrutan: null,
  });

  const aksesAsnMenu = await upsertMenu(menuCol, {
    route: '/AksesAsn',
    uraian: 'Akses ASN',
    parent: dataMasterMenu ? dataMasterMenu.id : null,
    icon: 'bi bi-person-badge',
    icon_color: 'text-primary',
    multiple: false,
    defaultUrutan: null,
  });

  console.log('2. Menyiapkan kelompok user (Administrator + 4 kelompok Logbook ASN)...');
  const adminGroup = await klpCol.findOne({
    uraian: { $regex: /^administrator$/i },
  });
  if (adminGroup) {
    await klpCol.updateOne(
      { _id: adminGroup._id },
      { $set: { kode_role: 'SUPER_ADMIN' } }
    );
    console.log(`  [menu_klp] update Administrator (id=${adminGroup.id}) -> kode_role=SUPER_ADMIN`);
    const fullPerm = { readx: 1, addx: 1, updatex: 1, deletex: 1 };
    await upsertMenuPermission(klpListCol, adminGroup.id, logbookMenu.id, fullPerm);
    await upsertMenuPermission(klpListCol, adminGroup.id, aksesAsnMenu.id, fullPerm);
  } else {
    console.warn('  [PERINGATAN] Kelompok "Administrator" tidak ditemukan di menu_klp.');
  }

  for (const grp of ASN_GROUPS) {
    let existing = await klpCol.findOne({ kode_role: grp.kode_role });
    if (!existing) {
      existing = await klpCol.findOne({ uraian: grp.uraian });
    }

    if (existing) {
      await klpCol.updateOne(
        { _id: existing._id },
        { $set: { kode_role: grp.kode_role, tipe: grp.tipe } }
      );
      console.log(`  [menu_klp] sudah ada: ${existing.uraian} (${grp.kode_role}) -> id=${existing.id}`);
    } else {
      existing = {
        id: uniqid(),
        uraian: grp.uraian,
        kode_role: grp.kode_role,
        tipe: grp.tipe,
        urutan: grp.urutan,
      };
      await klpCol.insertOne(existing);
      console.log(`  [menu_klp] dibuat: ${grp.uraian} (${grp.kode_role}) -> id=${existing.id}`);
    }

    await upsertMenuPermission(klpListCol, existing.id, logbookMenu.id, grp.logbookPerm);
  }

  console.log('3. Menyiapkan index koleksi lb_akses & lb_audit_log...');
  const lbAksesCol = db.collection('lb_akses');
  await lbAksesCol.createIndex({ nip: 1 }, { unique: true });

  const lbAuditCol = db.collection('lb_audit_log');
  await lbAuditCol.createIndex({ created_at: -1 });
  await lbAuditCol.createIndex({ nip: 1 });
  await lbAuditCol.createIndex({ action: 1 });

  console.log('Selesai.');
  await closeDB();
  process.exit(0);
}

main().catch((err) => {
  console.error('Seed gagal:', err);
  process.exit(1);
});
