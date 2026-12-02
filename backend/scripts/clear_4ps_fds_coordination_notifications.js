const { Op } = require('sequelize');
const { Announcement, Notification, sequelize } = require('../db');

const TARGET_TITLE = '4Ps: Family Development Session (FDS)';
const TARGET_EVENT_DATE = '2026-11-11';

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

const clear4PsFdsCoordinationNotifications = async () => {
  const candidates = await Announcement.findAll({
    where: {
      title: TARGET_TITLE,
      event_date: TARGET_EVENT_DATE,
    },
    attributes: ['id', 'target_programs', 'target_sitios', 'notify_senior', 'notify_pwd'],
    raw: true,
  });

  const matchingAnnouncements = candidates.filter((announcement) => {
    const programs = parseJsonArray(announcement.target_programs)
      .map((value) => String(value).toLowerCase());
    const sitios = parseJsonArray(announcement.target_sitios)
      .map((value) => String(value).toLowerCase());

    return programs.some((program) => program.includes('4ps'))
      && ['centro', 'fabunan'].every((sitio) => sitios.includes(sitio));
  });

  if (matchingAnnouncements.length !== 1) {
    console.warn(
      `[4Ps FDS coordination cleanup] Expected exactly one matching announcement; found ${matchingAnnouncements.length}. No changes made.`
    );
    return { updated: 0, noticesRemoved: 0 };
  }

  const announcement = matchingAnnouncements[0];
  let noticesRemoved = 0;

  await sequelize.transaction(async (transaction) => {
    await Announcement.update(
      { notify_senior: false, notify_pwd: false },
      { where: { id: announcement.id }, transaction }
    );

    noticesRemoved = await Notification.destroy({
      where: {
        reference_id: announcement.id,
        reference_type: { [Op.in]: ['announcement_senior', 'announcement_pwd'] },
      },
      transaction,
    });
  });

  console.log(
    `[4Ps FDS coordination cleanup] Disabled OSCA/PWD notices for announcement ${announcement.id}; removed ${noticesRemoved} existing notices.`
  );

  return { updated: 1, noticesRemoved };
};

module.exports = { clear4PsFdsCoordinationNotifications };
