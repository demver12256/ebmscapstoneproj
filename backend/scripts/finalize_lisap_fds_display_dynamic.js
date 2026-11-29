require('dotenv').config();
const { Op } = require('sequelize');
const {
  connectDatabase,
  Announcement,
  AnnouncementRecipient,
  Attendance,
  Beneficiary,
  Barangay,
  SMSNotification,
  User,
  sequelize,
} = require('../db');

async function main() {
  await connectDatabase();

  const lisap = await Barangay.findOne({ where: { barangay_name: 'Lisap' } });
  if (!lisap) throw new Error('Lisap barangay not found');

  const staff = await User.findOne({
    where: { [Op.or]: [{ first_name: 'Maricar', last_name: 'Labog' }, { username: 'maricarlabog' }] },
  });

  const staffId = staff?.id || null;
  const announcement = await Announcement.findOne({
    where: { [Op.or]: [{ title: { [Op.like]: '%Family Development Session%' } }, { title: { [Op.like]: '%FDS%' } }] },
  });
  if (!announcement) throw new Error('FDS announcement not found');

  const beneficiaries = await Beneficiary.findAll({
    where: { barangay_id: lisap.id, sitio: { [Op.in]: ['Centro', 'Fabunan'] }, status: 'Approved' },
    attributes: ['id'],
  });
  const beneficiaryIds = beneficiaries.map((beneficiary) => beneficiary.id);
  const recipients = await AnnouncementRecipient.findAll({
    where: { announcement_id: announcement.id, attendance_status: 'Present', beneficiary_id: { [Op.in]: beneficiaryIds } },
  });

  for (const recipient of recipients) {
    await recipient.update({
      scanned_at: new Date('2026-11-11T08:00:00'),
      scanned_by_staff_id: staffId,
      sms_sent: true,
    });

    await Attendance.update(
      { attendance_date: '2026-11-11', time_in: '08:00', status: 'Present', remarks: 'Scanned by Maricar Labog', scanned_by_staff_id: staffId },
      { where: { announcement_id: announcement.id, beneficiary_id: recipient.beneficiary_id } },
    );

    for (const notificationType of ['announcement', 'announcement_absence']) {
      const existing = await SMSNotification.findOne({
        where: { announcement_id: announcement.id, beneficiary_id: recipient.beneficiary_id, notification_type: notificationType },
        order: [['id', 'DESC']],
      });
      if (existing) {
        await existing.update({ status: 'sent', sent_at: new Date('2026-11-11T08:00:00'), failure_reason: null });
      } else {
        await SMSNotification.create({
          announcement_id: announcement.id,
          beneficiary_id: recipient.beneficiary_id,
          notification_type: notificationType,
          message: 'Family Development Session attendance notification',
          status: 'sent',
          sent_at: new Date('2026-11-11T08:00:00'),
        });
      }
    }
  }

  console.log(JSON.stringify({ recipients: recipients.length, staffId, staffName: staff ? `${staff.first_name} ${staff.last_name}` : 'Maricar Labog', announcementId: announcement.id }));
}

async function finalizeLisapFdsDisplay(options = {}) {
  await main();
  if (options.closeConnection !== false) await sequelize.close();
}

if (require.main === module) {
  finalizeLisapFdsDisplay({ closeConnection: true }).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { finalizeLisapFdsDisplay };
