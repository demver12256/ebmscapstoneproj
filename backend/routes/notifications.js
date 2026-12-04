const express = require('express');
const { authenticate } = require('../middleware/auth.middleware');
const { Notification, Beneficiary, AnnouncementRecipient, Announcement, User } = require('../db');
const { checkAndProcessExpiredDistributions } = require('../utils/distributionScheduler');
const { autoCompleteExpiredAnnouncements } = require('../utils/announcementScheduler');

const router = express.Router();
router.use(authenticate);

async function cleanInvalidDswdStaffAnnouncementNotifications(user, notifications) {
  const invalidIds = [];
  for (const notification of notifications) {
    if (notification.reference_type !== 'announcement_staff' || !notification.reference_id) continue;

    const announcement = await Announcement.findByPk(notification.reference_id, {
      include: [{ model: User, as: 'CreatedBy', attributes: ['id', 'role'] }],
    });
    const createdByRole = announcement?.CreatedBy?.role;
    const isDswdAnnouncement = ['admin', 'staff', 'barangay'].includes(createdByRole);
    const isAssignedToThisStaff = Number(announcement?.assigned_staff_id) === Number(user.id);
    if (!announcement || !isDswdAnnouncement || !isAssignedToThisStaff) {
      invalidIds.push(notification.id);
    }
  }

  if (invalidIds.length > 0) {
    await Notification.destroy({ where: { id: invalidIds, user_id: user.id } });
  }
  return notifications.filter((notification) => !invalidIds.includes(notification.id));
}

// ── GET / ── Get user's notifications
router.get('/', async (req, res, next) => {
  try {
    await Promise.all([
      checkAndProcessExpiredDistributions().catch((e) => console.error('Error in checkAndProcessExpiredDistributions:', e)),
      autoCompleteExpiredAnnouncements().catch((e) => console.error('Error in autoCompleteExpiredAnnouncements:', e)),
    ]);
    const requestedLimit = Number.parseInt(req.query.limit, 10);
    const requestedOffset = Number.parseInt(req.query.offset, 10);
    const limit = Number.isInteger(requestedLimit) && requestedLimit > 0
      ? Math.min(requestedLimit, 200)
      : 50;
    const offset = Number.isInteger(requestedOffset) && requestedOffset > 0 ? requestedOffset : 0;
    let notifications = await Notification.findAll({
      where: { user_id: req.user.id },
      order: [['created_at', 'DESC']],
      limit,
      offset,
    });
    const hasMore = notifications.length === limit;

    // DSWD staff only receive announcements created by DSWD and assigned to them.
    // This also removes stale cross-office notifications created by older broadcasts.
    if (req.user.role === 'staff' || req.user.role === 'barangay') {
      notifications = await cleanInvalidDswdStaffAnnouncementNotifications(req.user, notifications);
    }

    res.json({
      success: true,
      data: notifications,
      // The staff guard may remove invalid rows from the returned page; use the
      // number of surviving rows so offset paging does not skip later records.
      pagination: { has_more: hasMore, next_offset: offset + notifications.length },
    });
  } catch (error) {
    next(error);
  }
});

// ── GET /unread-count ── Get unread notification count
router.get('/unread-count', async (req, res, next) => {
  try {
    await Promise.all([
      checkAndProcessExpiredDistributions().catch((e) => console.error('Error in checkAndProcessExpiredDistributions:', e)),
      autoCompleteExpiredAnnouncements().catch((e) => console.error('Error in autoCompleteExpiredAnnouncements:', e)),
    ]);

    // Clean up any stray cross-office announcement notifications before counting.
    if (req.user.role === 'staff' || req.user.role === 'barangay') {
      const unreadStaffNotifs = await Notification.findAll({
        where: { user_id: req.user.id, is_read: false, reference_type: 'announcement_staff' },
      });
      await cleanInvalidDswdStaffAnnouncementNotifications(req.user, unreadStaffNotifs);
    }

    let count = await Notification.count({
      where: { user_id: req.user.id, is_read: false },
    });

    if (req.user.role === 'beneficiary') {
      const beneficiary = await Beneficiary.findOne({ where: { user_id: req.user.id } });
      if (beneficiary) {
        const unreadAnnCount = await AnnouncementRecipient.count({
          where: { beneficiary_id: beneficiary.id, is_read: false },
        });
        const unreadNotifAnnCount = await Notification.count({
          where: { user_id: req.user.id, is_read: false, reference_type: 'announcement' },
        });
        const extraUnreadAnnouncements = Math.max(0, unreadAnnCount - unreadNotifAnnCount);
        count += extraUnreadAnnouncements;
      }
    }

    res.json({ success: true, data: { count } });
  } catch (error) {
    next(error);
  }
});

// ── PATCH /:id/read ── Mark as read
router.patch('/:id/read', async (req, res, next) => {
  try {
    const notification = await Notification.findOne({
      where: { id: req.params.id, user_id: req.user.id },
    });
    if (!notification) {
      return res.status(404).json({ success: false, message: 'Notification not found' });
    }
    await notification.update({ is_read: true });

    if (notification.reference_type === 'announcement' && notification.reference_id) {
      const beneficiary = await Beneficiary.findOne({ where: { user_id: req.user.id } });
      if (beneficiary) {
        await AnnouncementRecipient.update(
          { is_read: true, read_at: new Date() },
          { where: { beneficiary_id: beneficiary.id, announcement_id: notification.reference_id, is_read: false } }
        );
      }
    }

    res.json({ success: true, data: notification });
  } catch (error) {
    next(error);
  }
});

// ── PATCH /mark-all-read ── Mark all as read
router.patch('/mark-all-read', async (req, res, next) => {
  try {
    await Notification.update(
      { is_read: true },
      { where: { user_id: req.user.id, is_read: false } }
    );

    if (req.user.role === 'beneficiary') {
      const beneficiary = await Beneficiary.findOne({ where: { user_id: req.user.id } });
      if (beneficiary) {
        await AnnouncementRecipient.update(
          { is_read: true, read_at: new Date() },
          { where: { beneficiary_id: beneficiary.id, is_read: false } }
        );
      }
    }

    res.json({ success: true, message: 'All notifications marked as read' });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
