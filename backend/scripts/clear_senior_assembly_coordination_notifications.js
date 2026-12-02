const { Op } = require('sequelize');
const { Announcement, Notification, sequelize } = require('../db');

const TARGET_TITLE = 'Senior Citizens: Senior Citizen Assembly';
const TARGET_EVENT_DATE = '2026-11-17';

const parseJsonArray = (value) => {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return [];

  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const clearSeniorAssemblyCoordinationNotifications = async () => {
  const candidates = await Announcement.findAll({
    where: {
      title: TARGET_TITLE,
      event_date: TARGET_EVENT_DATE,
    },
    attributes: ['id', 'target_programs'],
    raw: true,
  });

  const matchingAnnouncements = candidates.filter((announcement) =>
    parseJsonArray(announcement.target_programs)
      .some((target) => /senior|pension|osca/i.test(String(target)))
  );

  if (matchingAnnouncements.length !== 1) {
    console.warn(
      `[Senior assembly coordination cleanup] Expected exactly one matching announcement; found ${matchingAnnouncements.length}. No changes made.`
    );
    return { updated: 0, noticesRemoved: 0 };
  }

  const announcement = matchingAnnouncements[0];
  let noticesRemoved = 0;

  await sequelize.transaction(async (transaction) => {
    await Announcement.update(
      { notify_mswdo: false, notify_senior: false, notify_pwd: false },
      { where: { id: announcement.id }, transaction }
    );

    noticesRemoved = await Notification.destroy({
      where: {
        reference_id: announcement.id,
        reference_type: {
          [Op.in]: ['announcement_mswdo', 'announcement_senior', 'announcement_pwd'],
        },
      },
      transaction,
    });
  });

  console.log(
    `[Senior assembly coordination cleanup] Set announcement ${announcement.id} to direct-only; removed ${noticesRemoved} existing office notices.`
  );

  return { updated: 1, noticesRemoved };
};

module.exports = { clearSeniorAssemblyCoordinationNotifications };
