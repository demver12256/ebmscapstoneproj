require('dotenv').config();
const { Op } = require('sequelize');
const {
  connectDatabase,
  Announcement,
  AnnouncementRecipient,
  Attendance,
  Beneficiary,
  Barangay,
  User,
  sequelize,
} = require('../db');

async function markLisapCentroFabunanFdsPresent(options = {}) {
  try {
    if (options.connect !== false) await connectDatabase();

    const lisap = await Barangay.findOne({ where: { barangay_name: 'Lisap' } });
    if (!lisap) throw new Error('Lisap barangay not found');

    const announcements = await Announcement.findAll({
      where: {
        [Op.or]: [
          { event_date: '2026-11-11', title: { [Op.like]: '%Family Development Session%' } },
          { event_date: '2026-11-11', title: { [Op.like]: '%FDS%' } },
          { title: { [Op.like]: '%Family Development Session%' }, message: { [Op.like]: '%FDS%' } },
        ],
      },
    });
    if (announcements.length === 0) {
      const admin = await User.findOne({ where: { role: 'admin' } });
      if (!admin) throw new Error('Admin user not found');
      const announcement = await Announcement.create({
        title: '4Ps: Family Development Session (FDS)',
        message: 'Buwanang Family Development Session (FDS) para sa lahat ng 4Ps household beneficiaries. Tatalakayin ang responsableng pagiging magulang, kalusugan, nutrisyon, at edukasyon ng mga bata. Mangyaring dalhin ang inyong RFID Beneficiary Card para sa attendance verification.',
        event_date: '2026-11-11',
        event_time: '08:00',
        end_time: '17:00',
        venue: 'Barangay Covered Court',
        status: 'completed',
        publish_date: new Date('2026-11-11T08:00:00'),
        expiration_date: '2026-11-11',
        target_programs: ['4Ps Household Beneficiaries'],
        target_barangays: [lisap.id],
        target_sitios: ['Centro', 'Fabunan'],
        created_by_user_id: admin.id,
        recipient_count: 0,
      });
      announcements.push(announcement);
    }

    const beneficiaries = await Beneficiary.findAll({
      where: {
        barangay_id: lisap.id,
        category: { [Op.like]: '%4Ps%' },
        sitio: { [Op.in]: ['Centro', 'Fabunan'] },
        status: 'Approved',
      },
      include: [{ model: User, attributes: ['id'] }],
      order: [['id', 'ASC']],
    });

    let recipientsCreated = 0;
    let attendancesCreated = 0;

    for (const announcement of announcements) {
      for (const beneficiary of beneficiaries) {
        const [recipient, recipientCreated] = await AnnouncementRecipient.findOrCreate({
          where: {
            announcement_id: announcement.id,
            beneficiary_id: beneficiary.id,
          },
          defaults: {
            announcement_id: announcement.id,
            beneficiary_id: beneficiary.id,
            user_id: beneficiary.user_id,
            is_read: true,
            read_at: new Date(),
            attendance_status: 'Present',
            scanned_at: new Date(`${announcement.event_date}T08:00:00`),
            notification_sent: true,
            sms_sent: false,
          },
        });
        if (recipientCreated) recipientsCreated++;
        else if (recipient.attendance_status !== 'Present') {
          await recipient.update({
            attendance_status: 'Present',
            scanned_at: new Date(`${announcement.event_date}T08:00:00`),
          });
        }

        const existingAttendance = await Attendance.findOne({
          where: { announcement_id: announcement.id, beneficiary_id: beneficiary.id },
        });
        if (!existingAttendance) {
          await Attendance.create({
            beneficiary_id: beneficiary.id,
            RFID_number: beneficiary.RFID_number || beneficiary.beneficiary_id_code,
            event_name: announcement.title,
            announcement_id: announcement.id,
            attendance_date: announcement.event_date,
            time_in: '08:00',
            status: 'Present',
            remarks: 'Marked present for Lisap Centro/Fabunan FDS record.',
          });
          attendancesCreated++;
        } else if (existingAttendance.status !== 'Present') {
          await existingAttendance.update({
            status: 'Present',
            attendance_date: announcement.event_date,
            time_in: '08:00',
          });
        }
      }

      const recipientCount = await AnnouncementRecipient.count({
        where: { announcement_id: announcement.id },
        distinct: true,
        col: 'beneficiary_id',
      });
      await announcement.update({ recipient_count: recipientCount, status: 'completed' });
    }

    console.log(`Centro/Fabunan FDS present complete: beneficiaries=${beneficiaries.length}, recipients created=${recipientsCreated}, attendance created=${attendancesCreated}.`);
    return { beneficiaries: beneficiaries.length, recipientsCreated, attendancesCreated };
  } finally {
    if (options.closeConnection !== false) await sequelize.close();
  }
}

if (require.main === module) {
  markLisapCentroFabunanFdsPresent({ closeConnection: true }).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { markLisapCentroFabunanFdsPresent };
