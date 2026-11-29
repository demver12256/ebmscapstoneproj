require('dotenv').config();
const { Op } = require('sequelize');
const {
  connectDatabase,
  Beneficiary,
  Barangay,
  Announcement,
  AnnouncementRecipient,
  Attendance,
  sequelize,
} = require('../db');

async function clearDummyBeneficiaryAttendance(options = {}) {
  try {
    if (options.connect !== false) await connectDatabase();

    const dummyWhere = {
      [Op.or]: [
        { beneficiary_id_code: { [Op.like]: '1700003735%' } },
        { beneficiary_id_code: { [Op.like]: 'BEN-PWD-%' } },
        { national_id_number: { [Op.like]: 'NAT-LISAP-4PS-%' } },
        { national_id_number: { [Op.like]: 'NAT-4PS-%' } },
        { psa_birth_cert_number: { [Op.like]: 'PSA-LISAP-4PS-%' } },
        { psa_birth_cert_number: { [Op.like]: 'PSA-4PS-%' } },
      ],
    };

    const beneficiaries = await Beneficiary.findAll({
      where: dummyWhere,
      attributes: ['id', 'first_name', 'last_name', 'beneficiary_id_code', 'national_id_number'],
    });

    let recipientLinksRemoved = 0;
    let attendanceLogsRemoved = 0;

    for (const beneficiary of beneficiaries) {
      attendanceLogsRemoved += await Attendance.destroy({
        where: { beneficiary_id: beneficiary.id },
        force: true,
      });
      recipientLinksRemoved += await AnnouncementRecipient.destroy({
        where: { beneficiary_id: beneficiary.id },
        force: true,
      });
    }

    const announcements = await Announcement.findAll({ attributes: ['id', 'recipient_count'] });
    for (const announcement of announcements) {
      const count = await AnnouncementRecipient.count({
        where: { announcement_id: announcement.id },
        distinct: true,
        col: 'beneficiary_id',
      });
      if (Number(announcement.recipient_count) !== count) {
        await announcement.update({ recipient_count: count });
      }
    }

    console.log(`Dummy beneficiary attendance cleanup: beneficiaries=${beneficiaries.length}, recipients removed=${recipientLinksRemoved}, attendance removed=${attendanceLogsRemoved}.`);
    return { beneficiaries: beneficiaries.length, recipientLinksRemoved, attendanceLogsRemoved };
  } finally {
    if (options.closeConnection !== false) await sequelize.close();
  }
}

if (require.main === module) {
  clearDummyBeneficiaryAttendance({ closeConnection: true }).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { clearDummyBeneficiaryAttendance };
