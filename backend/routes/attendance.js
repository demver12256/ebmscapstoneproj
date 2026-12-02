const express = require('express');
const { Op } = require('sequelize');
const { authenticate } = require('../middleware/auth.middleware');
const { authorize } = require('../middleware/role.middleware');
const { Attendance, Announcement, AnnouncementRecipient, User } = require('../db');
const { parseDateTime } = require('../utils/announcementScheduler');

const router = express.Router();
router.use(authenticate);

const parseAnnouncementTargets = (value) => {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value !== 'string' || !value.trim()) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(String) : [String(parsed)];
  } catch {
    return [value];
  }
};

const isDswdFourPsFdsAnnouncement = (announcement) => {
  if (!['admin', 'staff', 'barangay'].includes(announcement.CreatedBy?.role)) return false;
  const targetText = parseAnnouncementTargets(announcement.target_programs).join(' ');
  const content = `${announcement.title || ''} ${announcement.program || ''} ${announcement.sector || ''} ${targetText}`.toLowerCase();
  return /\b4\s*ps\b|\bfds\b|family development session/.test(content);
};

const isAnnouncementVisibleToSector = (announcement, user) => {
  const targets = parseAnnouncementTargets(announcement.target_programs).map((value) => value.toLowerCase());
  const title = String(announcement.title || '').toLowerCase();
  const creatorRole = announcement.CreatedBy?.role;
  const isAuthor = Number(announcement.created_by_user_id) === Number(user.id);
  const isAssigned = Number(announcement.assigned_staff_id) === Number(user.id);

  if (['senior_citizen_admin', 'senior_citizen_staff'].includes(user.role)) {
    if (/\b4\s*ps\b|\bfds\b|family development session/.test(`${title} ${targets.join(' ')}`)) return false;
    const isSeniorAuthor = ['senior_citizen_admin', 'senior_citizen_staff'].includes(creatorRole);
    const targetMatch = targets.some((target) => target.includes('senior'));
    const titleMatch = title.includes('senior') || title.includes('osca');
    const isNotified = user.role === 'senior_citizen_admin'
      && (Boolean(announcement.notify_senior) || targetMatch || titleMatch);
    return isSeniorAuthor || isAuthor || isAssigned || isNotified;
  }

  if (['pwd_admin', 'pwd_staff'].includes(user.role)) {
    if (isDswdFourPsFdsAnnouncement(announcement)) return false;
    const isPwdAuthor = ['pwd_admin', 'pwd_staff'].includes(creatorRole);
    const targetMatch = targets.some((target) => target.includes('pwd') || target.includes('disabil'));
    const titleMatch = title.includes('pwd') || title.includes('pdao');
    const isNotified = user.role === 'pwd_admin'
      && (Boolean(announcement.notify_pwd) || targetMatch || titleMatch);
    return isPwdAuthor || isAuthor || isAssigned || isNotified;
  }

  return false;
};

router.get('/', authorize('admin', 'staff', 'barangay', 'mswdo_admin', 'senior_citizen_admin', 'senior_citizen_staff', 'pwd_admin', 'pwd_staff'), async (req, res, next) => {
  try {
    const where = {};
    if (req.user.role === 'mswdo_admin') {
      const mswdoAnnouncements = await Announcement.findAll({
        where: { created_by_user_id: req.user.id },
        attributes: ['id'],
      });
      const mswdoAnnIds = mswdoAnnouncements.map((a) => a.id);
      where.announcement_id = mswdoAnnIds;
    } else if (['senior_citizen_admin', 'senior_citizen_staff', 'pwd_admin', 'pwd_staff'].includes(req.user.role)) {
      const announcements = await Announcement.findAll({
        attributes: ['id', 'title', 'target_programs', 'notify_senior', 'notify_pwd', 'assigned_staff_id', 'created_by_user_id'],
        include: [{ model: User, as: 'CreatedBy', attributes: ['id', 'role'] }],
      });
      const visibleAnnouncementIds = announcements
        .filter((announcement) => isAnnouncementVisibleToSector(announcement, req.user))
        .map((announcement) => announcement.id);
      where.announcement_id = { [Op.in]: visibleAnnouncementIds.length ? visibleAnnouncementIds : [-1] };
    }
    const attendance = await Attendance.findAll({ where });
    res.json({ success: true, data: attendance });
  } catch (error) {
    next(error);
  }
});

router.post('/', authorize('admin', 'staff'), async (req, res, next) => {
  try {
    const { beneficiary_id, RFID_number, event_name, attendance_date, announcement_id } = req.body;

    // Verify if linked to an announcement and if that announcement has ended
    let ann = null;
    if (announcement_id) {
      ann = await Announcement.findByPk(announcement_id);
    } else if (event_name) {
      ann = await Announcement.findOne({ where: { title: event_name } });
    }

    if (ann) {
      const recipient = await AnnouncementRecipient.findOne({
        where: { announcement_id: ann.id, beneficiary_id },
      });
      if (!recipient) {
        return res.status(403).json({
          success: false,
          message: 'Hindi kasama ang benepisyaryo sa recipient list ng aktibidad na ito. Walang attendance na itatala.',
        });
      }
      const timeToCheck = ann.end_time || '23:59';
      const expireTime = parseDateTime(ann.event_date, timeToCheck, ann.event_time);
      const isPastEvent = expireTime && new Date() >= expireTime;
      const isPastExpiration = ann.expiration_date && new Date() > parseDateTime(ann.expiration_date, '23:59');
      const isEnded = ann.status === 'completed' || ann.status === 'archived' || isPastEvent || isPastExpiration;

      if (isEnded) {
        if (ann.status !== 'completed' && ann.status !== 'archived') {
          await ann.update({ status: 'completed' });
        }
        return res.status(400).json({
          message: `BAWAL NA ANG ATTENDANCE: Ang aktibidad na "${ann.title}" ay tapos na. Hindi na maaaring magtala ng attendance ang staff.`,
          is_ended: true,
        });
      }
    }

    const exists = await Attendance.findOne({ where: { beneficiary_id, RFID_number, event_name, attendance_date } });
    if (exists) {
      return res.status(409).json({ message: 'Duplicate attendance entry detected' });
    }
    const record = await Attendance.create(req.body);
    res.status(201).json({ success: true, data: record });
  } catch (error) {
    next(error);
  }
});

router.put('/:id', authorize('admin', 'staff'), async (req, res, next) => {
  try {
    await Attendance.update(req.body, { where: { id: req.params.id } });
    const record = await Attendance.findByPk(req.params.id);
    res.json({ success: true, data: record });
  } catch (error) {
    next(error);
  }
});

router.delete('/:id', authorize('admin'), async (req, res, next) => {
  try {
    await Attendance.destroy({ where: { id: req.params.id } });
    res.json({ success: true, message: 'Attendance entry deleted successfully' });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
