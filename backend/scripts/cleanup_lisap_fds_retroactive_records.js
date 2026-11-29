require('dotenv').config();
const { Op } = require('sequelize');
const {
  connectDatabase,
  Announcement,
  AnnouncementRecipient,
  Attendance,
  Beneficiary,
  Barangay,
  sequelize,
} = require('../db');

async function cleanupLisapFdsRetroactiveRecords(options = {}) {
  try {
    if (options.connect !== false) await connectDatabase();

    const lisap = await Barangay.findOne({ where: { barangay_name: 'Lisap' } });
    if (!lisap) return { recipientLinksRemoved: 0, attendanceLogsRemoved: 0 };

    const announcements = await Announcement.findAll({
      where: {
        [Op.or]: [
          { title: { [Op.like]: '%Family Development Session%' } },
          { title: { [Op.like]: '%FDS%' } },
        ],
        [Op.or]: [
          { event_date: '2026-11-11' },
          { title: { [Op.like]: '%Family Development Session%' } },
        ],
      },
      attributes: ['id', 'title', 'event_date', 'createdAt'],
    });

    let recipientLinksRemoved = 0;
    let attendanceLogsRemoved = 0;

    for (const announcement of announcements) {
      if (String(announcement.event_date) !== '2026-11-11') continue;

      const beneficiaries = await Beneficiary.findAll({
        where: {
          barangay_id: lisap.id,
          category: { [Op.like]: '%4Ps%' },
          sitio: { [Op.in]: ['Centro', 'Fabunan'] },
        },
        attributes: ['id', 'createdAt', 'approval_date', 'approved_at'],
      });

      for (const beneficiary of beneficiaries) {
        const approvalCutoff = beneficiary.approved_at || beneficiary.approval_date || beneficiary.createdAt || null;
        if (!approvalCutoff) continue;

        const cutoff = new Date(approvalCutoff);
        const announcementCreated = new Date(announcement.createdAt);

        if (cutoff > announcementCreated) {
          await Attendance.destroy({
            where: { announcement_id: announcement.id, beneficiary_id: beneficiary.id },
          });
          const linkCount = await AnnouncementRecipient.destroy({
            where: { announcement_id: announcement.id, beneficiary_id: beneficiary.id },
          });
          recipientLinksRemoved += linkCount;
          attendanceLogsRemoved++;
        }
      }

      const recipientCount = await AnnouncementRecipient.count({
        where: { announcement_id: announcement.id },
        distinct: true,
        col: 'beneficiary_id',
      });
      await announcement.update({ recipient_count: recipientCount });
    }

    console.log(`Cleanup complete. Recipient links removed=${recipientLinksRemoved}, attendance logs removed=${attendanceLogsRemoved}.`);
    return { recipientLinksRemoved, attendanceLogsRemoved };
  } finally {
    if (options.closeConnection !== false) await sequelize.close();
  }
}

if (require.main === module) {
  cleanupLisapFdsRetroactiveRecords({ closeConnection: true }).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { cleanupLisapFdsRetroactiveRecords };
