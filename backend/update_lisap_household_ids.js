require('dotenv').config();
const { Op } = require('sequelize');
const { connectDatabase, Beneficiary, Barangay, sequelize } = require('./db');

async function updateLisapHouseholdIds(options = {}) {
  try {
    if (options.connect !== false) await connectDatabase();
    const lisap = await Barangay.findOne({ where: { barangay_name: 'Lisap' } });
    if (!lisap) return { updated: 0, reason: 'Lisap barangay not found' };

    const rows = await Beneficiary.findAll({
      where: {
        barangay_id: lisap.id,
        category: { [Op.like]: '%4Ps%' },
        status: 'Approved',
      },
      order: [['id', 'ASC']],
    });

    let updated = 0;
    for (let i = 0; i < rows.length; i++) {
      const id = String(BigInt('1700003735686') + BigInt(i));
      if (rows[i].beneficiary_id_code === id && rows[i].household_id_number === id) continue;
      await rows[i].update({
        beneficiary_id_code: id,
        household_id_number: id,
      });
      updated++;
    }

    console.log(`Lisap 4Ps household ID normalization complete. Updated ${updated} record(s).`);
    return { updated };
  } finally {
    if (options.closeConnection !== false) await sequelize.close();
  }
}

if (require.main === module) {
  updateLisapHouseholdIds({ closeConnection: true }).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { updateLisapHouseholdIds };
