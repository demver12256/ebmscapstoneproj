require('dotenv').config();
const { Op } = require('sequelize');
const { connectDatabase, Beneficiary, Barangay, Announcement, AnnouncementRecipient, Attendance, sequelize } = require('../db');

async function audit() {
  await connectDatabase();

  const lisap = await Barangay.findOne({ where: { barangay_name: 'Lisap' } });
  if (!lisap) {
    console.log('Lisap barangay not found');
    await sequelize.close();
    return;
  }

  const beneficiaries = await Beneficiary.findAll({
    where: {
      barangay_id: lisap.id,
      category: { [Op.like]: '%4Ps%' },
    },
    attributes: ['id', 'first_name', 'last_name', 'household_id_number', 'beneficiary_id_code', 'createdAt', 'approval_date', 'approved_at'],
  });

  const ids = beneficiaries.map((b) => b.id);
  const links = await AnnouncementRecipient.findAll({
    where: { beneficiary_id: { [Op.in]: ids.length ? ids : [0] } },
    include: [{ model: Announcement, attributes: ['id', 'title', 'event_date', 'createdAt'] }],
  });

  console.log(`Lisap 4Ps beneficiaries=${beneficiaries.length}`);
  console.log(`Announcement recipient links=${links.length}`);
  for (const link of links) {
    const b = beneficiaries.find((x) => x.id === link.beneficiary_id);
    console.log(JSON.stringify({
      beneficiary: b?.first_name + ' ' + b?.last_name,
      householdId: b?.household_id_number || b?.beneficiary_id_code,
      announcementId: link.announcement_id,
      title: link.Announcement?.title,
      attendanceStatus: link.attendance_status,
      linkCreatedAt: link.createdAt,
    }));
  }

  await sequelize.close();
}

audit().catch(async (error) => {
  console.error(error);
  await sequelize.close();
  process.exitCode = 1;
});
