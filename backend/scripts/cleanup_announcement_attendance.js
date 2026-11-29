require('dotenv').config();
const { Op } = require('sequelize');
const {
  connectDatabase,
  Announcement,
  AnnouncementRecipient,
  Attendance,
  sequelize,
} = require('../db');

async function cleanupAnnouncementAttendance(options = {}) {
  try {
    if (options.connect !== false) await connectDatabase();

    let recipientLinksRemoved = 0;
    let attendanceLogsRemoved = 0;

    const recipientLinks = await AnnouncementRecipient.findAll({
      attributes: ['id', 'announcement_id', 'beneficiary_id'],
      raw: true,
    });

    const recipientSetByAnnouncement = new Map();
    for (const link of recipientLinks) {
      if (!recipientSetByAnnouncement.has(link.announcement_id)) {
        recipientSetByAnnouncement.set(link.announcement_id, new Set());
      }
      recipientSetByAnnouncement.get(link.announcement_id).add(Number(link.beneficiary_id));
    }

    const attendanceRows = await Attendance.findAll({
      attributes: ['id', 'announcement_id', 'beneficiary_id'],
      raw: true,
    });

    for (const row of attendanceRows) {
      if (!row.announcement_id) continue;
      const validIds = recipientSetByAnnouncement.get(row.announcement_id);
      if (!validIds || !validIds.has(Number(row.beneficiary_id))) {
        await Attendance.destroy({ where: { id: row.id } });
        attendanceLogsRemoved++;
      }
    }

    const announcements = await Announcement.findAll({ attributes: ['id', 'recipient_count'] });
    for (const announcement of announcements) {
      const recipientCount = await AnnouncementRecipient.count({
        where: { announcement_id: announcement.id },
        distinct: true,
        col: 'beneficiary_id',
      });
      if (Number(announcement.recipient_count) !== recipientCount) {
        await announcement.update({ recipient_count: recipientCount });
      }
    }

    console.log(`Announcement cleanup complete. Attendance logs removed=${attendanceLogsRemoved}, recipient links removed=${recipientLinksRemoved}.`);
    return { attendanceLogsRemoved, recipientLinksRemoved };
  } finally {
    if (options.closeConnection !== false) await sequelize.close();
  }
}

if (require.main === module) {
  cleanupAnnouncementAttendance({ closeConnection: true }).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { cleanupAnnouncementAttendance };
