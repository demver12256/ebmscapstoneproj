const express = require('express');
const { Op } = require('sequelize');
const { authenticate } = require('../middleware/auth.middleware');
const { authorize } = require('../middleware/role.middleware');
const {
  Announcement,
  AnnouncementRecipient,
  Beneficiary,
  Enrollment,
  Notification,
  SMSNotification,
  AuditLog,
  User,
  BenefitProgram,
  Barangay,
  Attendance,
  sequelize,
} = require('../db');
const { isMswdoRole, isSeniorRole, isPwdRole, getOfficeBrand, getOfficeName } = require('../utils/roles');
const { parseDateTime, autoCompleteExpiredAnnouncements } = require('../utils/announcementScheduler');

const router = express.Router();
router.use(authenticate);

// Helper function to safely parse target_barangays input into an array of numeric IDs
function parseTargetBarangayIds(input) {
  if (!input) return [];
  let bIds = [];
  if (typeof input === 'string') {
    try { bIds = JSON.parse(input); } catch (e) { bIds = [input]; }
  } else if (Array.isArray(input)) {
    bIds = input;
  } else {
    bIds = [input];
  }
  if (!Array.isArray(bIds)) bIds = [bIds];
  return bIds.map(Number).filter(id => !isNaN(id) && id > 0);
}

function isDswdFieldStaff(user) {
  return ['staff', 'barangay'].includes(user?.role);
}

function isFourPsBeneficiary(beneficiary) {
  return /4ps|pantawid/i.test(String(beneficiary?.category || ''));
}

function canDswdStaffAccessAnnouncement(announcement, user) {
  if (!isDswdFieldStaff(user)) return true;
  return Number(announcement?.assigned_staff_id) === Number(user.id);
}

// Helper function to safely parse target_sitios input into an array of non-empty strings
function parseTargetSitios(input) {
  if (!input) return [];
  let sitios = [];
  if (typeof input === 'string') {
    try { sitios = JSON.parse(input); } catch (e) { sitios = [input]; }
  } else if (Array.isArray(input)) {
    sitios = input;
  } else {
    sitios = [input];
  }
  if (!Array.isArray(sitios)) sitios = [sitios];
  return sitios
    .map((s) => String(s || '').trim())
    .filter((s) => s.length > 0);
}

function normalizeSitioName(val) {
  return String(val || '')
    .trim()
    .toLowerCase()
    .replace(/^(sitio|purok|brgy\.?|barangay)\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function beneficiaryMatchesSitios(beneficiary, targetSitiosInput) {
  const targetSitios = parseTargetSitios(targetSitiosInput);
  if (targetSitios.length === 0) return true; // Empty means all sitios in the target barangay(s)

  const benSitioRaw = String(beneficiary?.sitio || '').trim().toLowerCase();
  if (!benSitioRaw) return false;

  const benSitioNorm = normalizeSitioName(benSitioRaw);
  return targetSitios.some((target) => {
    const tRaw = String(target || '').trim().toLowerCase();
    const tNorm = normalizeSitioName(tRaw);
    if (!tRaw) return false;
    return benSitioRaw === tRaw || (benSitioNorm && tNorm && benSitioNorm === tNorm);
  });
}

function getBeneficiaryAnnouncementCutoff(beneficiary) {
  const value = beneficiary?.approved_at || beneficiary?.approval_date || beneficiary?.createdAt || beneficiary?.created_at;
  if (!value) return null;

  const timestamp = new Date(value).getTime();
  return Number.isFinite(timestamp) ? timestamp : null;
}

function announcementPredatesBeneficiary(announcement, cutoff) {
  if (cutoff === null || !announcement) return false;

  const timestamps = [
    announcement.publish_date,
    announcement.beneficiary_visibility_at,
    announcement.createdAt || announcement.created_at,
  ]
    .filter(Boolean)
    .map((value) => new Date(value).getTime())
    .filter(Number.isFinite);

  if (timestamps.length === 0) return true;
  return Math.max(...timestamps) < cutoff;
}

function announcementWasReissuedAfter(announcement, cutoff) {
  if (cutoff === null || !announcement?.beneficiary_visibility_at) return false;

  const timestamp = new Date(announcement.beneficiary_visibility_at).getTime();
  return Number.isFinite(timestamp) && timestamp >= cutoff;
}

async function removeHistoricalAnnouncementRecords(beneficiary, userId, recipientLinks, cutoff) {
  if (cutoff === null) return new Set();

  const historicalLinks = recipientLinks.filter((link) =>
    announcementPredatesBeneficiary(link.Announcement, cutoff)
  );
  if (historicalLinks.length === 0) return new Set();

  const recipientIds = historicalLinks.map((link) => link.id);
  const announcementIds = [...new Set(
    historicalLinks.map((link) => link.announcement_id || link.Announcement?.id).filter(Boolean)
  )];

  await AnnouncementRecipient.destroy({ where: { id: recipientIds } });

  if (announcementIds.length > 0) {
    await Attendance.destroy({
      where: { beneficiary_id: beneficiary.id, announcement_id: announcementIds },
    });
    await Notification.destroy({
      where: {
        user_id: userId,
        reference_type: { [Op.in]: ['announcement', 'announcement_absence'] },
        reference_id: { [Op.in]: announcementIds },
      },
    });
  }

  return new Set(recipientIds);
}

function isAnnouncementForSenior(a, userRole = null, userId = null) {
  const isAuthor = (userId && a.created_by_user_id === userId) || ['senior_citizen_admin', 'senior_citizen_staff'].includes(a.CreatedBy?.role);
  if (isAuthor) return true;
  if (userId && a.assigned_staff_id === userId) return true;
  // External notification from DSWD/MSWDO: STRICTLY for Senior Citizen Admin only (NOT Senior Staff)
  if (userRole === 'senior_citizen_admin') {
    if (Boolean(a.notify_senior)) return true;
    let targets = [];
    if (typeof a.target_programs === 'string') {
      try { targets = JSON.parse(a.target_programs); } catch (e) { targets = [a.target_programs]; }
    } else if (Array.isArray(a.target_programs)) {
      targets = a.target_programs;
    }
    const textMatches = targets.some((t) => String(t).toLowerCase().includes('senior'));
    if (textMatches) return true;
    const titleLower = (a.title || '').toLowerCase();
    if (titleLower.includes('senior') || titleLower.includes('osca')) return true;
  }
  return false;
}

function isDswdFourPsFdsAnnouncement(a) {
  const creatorRole = a.CreatedBy?.role;
  if (!['admin', 'staff', 'barangay'].includes(creatorRole)) return false;

  let targetPrograms = a.target_programs || [];
  if (typeof targetPrograms === 'string') {
    try { targetPrograms = JSON.parse(targetPrograms); } catch (e) { targetPrograms = [targetPrograms]; }
  }
  const targetText = Array.isArray(targetPrograms) ? targetPrograms.join(' ') : String(targetPrograms || '');
  const text = `${a.title || ''} ${a.program || ''} ${a.sector || ''} ${targetText}`.toLowerCase();
  return /\b4\s*ps\b|\bfds\b|family development session/.test(text);
}

function isAnnouncementForPwd(a, userRole = null, userId = null) {
  // DSWD 4Ps/FDS notices should not be routed into the PWD announcement workspace,
  // even when an old record still has notify_pwd enabled.
  if (isDswdFourPsFdsAnnouncement(a)) return false;
  const isAuthor = (userId && a.created_by_user_id === userId) || ['pwd_admin', 'pwd_staff'].includes(a.CreatedBy?.role);
  if (isAuthor) return true;
  if (userId && a.assigned_staff_id === userId) return true;
  // External notification from DSWD/MSWDO: STRICTLY for PWD Admin only (NOT PWD Staff)
  if (userRole === 'pwd_admin') {
    if (Boolean(a.notify_pwd)) return true;
    let targets = [];
    if (typeof a.target_programs === 'string') {
      try { targets = JSON.parse(a.target_programs); } catch (e) { targets = [a.target_programs]; }
    } else if (Array.isArray(a.target_programs)) {
      targets = a.target_programs;
    }
    const textMatches = targets.some((t) => {
      const s = String(t).toLowerCase();
      return s.includes('pwd') || s.includes('disabil');
    });
    if (textMatches) return true;
    const titleLower = (a.title || '').toLowerCase();
    if (titleLower.includes('pwd') || titleLower.includes('pdao') || titleLower.includes('disabilit')) return true;
  }
  return false;
}

// Helper function to find target matching beneficiaries directly by Barangay, Category & optional Sitio (Approved beneficiaries)
async function getMatchingBeneficiaries(targetCategoriesOrPrograms, barangayIdsInput, targetSitiosInput = []) {
  let catList = [];
  if (typeof targetCategoriesOrPrograms === 'string') {
    try { catList = JSON.parse(targetCategoriesOrPrograms); } catch (e) { catList = [targetCategoriesOrPrograms]; }
  } else if (Array.isArray(targetCategoriesOrPrograms)) {
    catList = targetCategoriesOrPrograms;
  }

  let categories = [];
  let programIds = [];
  catList.forEach(item => {
    if (typeof item === 'number' || (!isNaN(item) && !isNaN(parseFloat(item)) && String(Number(item)) === String(item))) {
      programIds.push(Number(item));
    } else if (typeof item === 'string') {
      categories.push(item);
    }
  });

  // Only resolve categories from program IDs if NO direct string categories were provided
  if (categories.length === 0 && programIds.length > 0) {
    const progs = await BenefitProgram.findAll({
      where: { id: programIds },
      attributes: ['eligibility_category', 'category'],
      raw: true,
    });
    progs.forEach(p => {
      if (p.eligibility_category) categories.push(p.eligibility_category);
      if (p.category) categories.push(p.category);
    });
  }

  let bIds = parseTargetBarangayIds(barangayIdsInput);

  if (bIds.length === 0) {
    return [];
  }

  // Build category match filters strictly based on selected category names
  const categoryConditions = [];
  categories.forEach(cat => {
    const norm = String(cat).toLowerCase();
    if (norm.includes('4ps')) {
      categoryConditions.push({ category: { [Op.like]: '%4Ps%' } });
      categoryConditions.push({ category: { [Op.like]: '%Pantawid%' } });
    } else if (norm.includes('senior')) {
      categoryConditions.push({ category: { [Op.like]: '%Senior%' } });
    } else if (norm.includes('pwd') || norm.includes('disabil')) {
      categoryConditions.push({ category: { [Op.like]: '%PWD%' } });
      categoryConditions.push({ category: { [Op.like]: '%Disabilit%' } });
    } else if (cat) {
      categoryConditions.push({ category: { [Op.like]: `%${cat}%` } });
    }
  });

  // DIRECT QUERY: Find all active (Approved) beneficiaries per barangay and category
  const whereClause = {
    status: 'Approved',
    barangay_id: { [Op.in]: bIds },
  };

  if (categoryConditions.length > 0) {
    whereClause[Op.or] = categoryConditions;
  }

  const matchingBeneficiaries = await Beneficiary.findAll({
    where: whereClause,
    include: [
      {
        model: User,
        attributes: ['id', 'email', 'contact_number', 'first_name', 'last_name'],
      },
      {
        model: Barangay,
        attributes: ['id', 'barangay_name'],
      },
    ],
  });

  const parsedSitios = parseTargetSitios(targetSitiosInput);
  if (parsedSitios.length > 0) {
    return matchingBeneficiaries.filter((b) => beneficiaryMatchesSitios(b, parsedSitios));
  }

  return matchingBeneficiaries;
}

// Helper to dispatch notifications for an announcement (Beneficiaries + Barangay Staff)
async function dispatchAnnouncementNotifications(announcement, adminUserId, { forceResendSms = false } = {}) {
  const creatorUser = announcement.CreatedBy
    || (adminUserId ? await User.findByPk(adminUserId).catch(() => null) : null)
    || (announcement.created_by_user_id ? await User.findByPk(announcement.created_by_user_id).catch(() => null) : null);
  const matchingBeneficiaries = await getMatchingBeneficiaries(
    announcement.target_programs,
    announcement.target_barangays,
    announcement.target_sitios
  );

  const previousAnnouncementSms = matchingBeneficiaries.length > 0
    ? await SMSNotification.findAll({
      where: {
        announcement_id: announcement.id,
        notification_type: 'announcement',
        beneficiary_id: { [Op.in]: matchingBeneficiaries.map((beneficiary) => beneficiary.id) },
      },
      attributes: ['beneficiary_id', 'status'],
      order: [['created_at', 'DESC'], ['id', 'DESC']],
    })
    : [];
  const latestSmsStatusByBeneficiary = new Map();
  previousAnnouncementSms.forEach((sms) => {
    const beneficiaryId = Number(sms.beneficiary_id);
    if (!latestSmsStatusByBeneficiary.has(beneficiaryId)) {
      latestSmsStatusByBeneficiary.set(beneficiaryId, sms.status);
    }
  });

  const matchingBeneficiaryIds = matchingBeneficiaries.map(b => b.id);
  const matchingUserIds = matchingBeneficiaries.map(b => b.user_id).filter(Boolean);

  // Clean up any old recipient links & in-app notifications for beneficiaries who no longer match
  await AnnouncementRecipient.destroy({
    where: {
      announcement_id: announcement.id,
      beneficiary_id: { [Op.notIn]: matchingBeneficiaryIds.length > 0 ? matchingBeneficiaryIds : [0] },
    },
  });

  await Notification.destroy({
    where: {
      reference_id: announcement.id,
      reference_type: 'announcement',
      user_id: { [Op.notIn]: matchingUserIds.length > 0 ? matchingUserIds : [0] },
    },
  });

  if (matchingBeneficiaries.length === 0) {
    await announcement.update({ recipient_count: 0 });
  } else {
    // Prepare AnnouncementRecipient records (deduplicated by beneficiary_id)
    const recipientRecords = [];
    const inAppNotifications = [];
    const smsNotifications = [];

    for (const b of matchingBeneficiaries) {
      recipientRecords.push({
        announcement_id: announcement.id,
        beneficiary_id: b.id,
        user_id: b.user_id,
        is_read: false,
        attendance_status: 'Pending',
        notification_sent: true,
        sms_sent: false,
      });

      const formattedTime = `${announcement.event_time || ''}${announcement.end_time ? ` - ${announcement.end_time}` : ''}`.trim();
      const schedText = announcement.event_date ? `Date: ${announcement.event_date}${formattedTime ? ` at ${formattedTime}` : ''}` : '';
      const venueText = announcement.venue ? `Venue: ${announcement.venue}` : '';
      const smsDetails = [schedText, venueText].filter(Boolean).join(' | ');
      const fullAnnouncementMessage = String(announcement.message || '').trim();

      inAppNotifications.push({
        user_id: b.user_id,
        title: announcement.title,
        message: `${fullAnnouncementMessage}${schedText ? `\n\n📅 ${schedText}` : ''}${announcement.venue ? `\n📍 Venue: ${announcement.venue}` : ''}`,
        type: 'announcement',
        reference_id: announcement.id,
        reference_type: 'announcement',
        is_read: false,
      });

      const contactNumber = b.contact_number || b.User?.contact_number;
      const latestSmsStatus = latestSmsStatusByBeneficiary.get(Number(b.id));
      const shouldQueueSms = !latestSmsStatus || (forceResendSms && latestSmsStatus !== 'queued');
      if (contactNumber && shouldQueueSms) {
        smsNotifications.push({
          announcement_id: announcement.id,
          notification_type: 'announcement',
          beneficiary_id: b.id,
          phone_number: contactNumber,
          message: `[${getOfficeBrand(creatorUser || announcement)} ANNOUNCEMENT] ${announcement.title}: ${fullAnnouncementMessage}${smsDetails ? `\n${smsDetails}` : ''}`,
          status: 'queued',
        });
      }
    }

    // Bulk create using findOrCreate pattern
    for (const record of recipientRecords) {
      const [recipient, created] = await AnnouncementRecipient.findOrCreate({
        where: {
          announcement_id: record.announcement_id,
          beneficiary_id: record.beneficiary_id,
        },
        defaults: record,
      });

      if (!created) {
        await recipient.update({ is_read: false, read_at: null });
      }
    }

    if (inAppNotifications.length > 0) {
      await Notification.bulkCreate(inAppNotifications, { ignoreDuplicates: true });
    }

    if (smsNotifications.length > 0) {
      await SMSNotification.bulkCreate(smsNotifications, { ignoreDuplicates: true });
    }

    const recipientCount = matchingBeneficiaries.length;
    await announcement.update({ recipient_count: recipientCount });
  }

  // NOTIFY ONLY ASSIGNED BARANGAY STAFF (NOT ADMIN)
  const targetBarangayIds = parseTargetBarangayIds(announcement.target_barangays);
  
  // CRITICAL: Only notify barangay staff assigned to EXACTLY the target barangays
  // Staff from other barangays MUST NOT receive notifications
  const staffUsers = targetBarangayIds.length > 0 ? await User.findAll({
    where: {
      role: { [Op.in]: ['staff','barangay'] }, // Exclude 'admin' role
      status: 'active',
      barangay_id: { 
        [Op.in]: targetBarangayIds, // Only staff whose barangay_id matches target barangays
        [Op.ne]: null, // Exclude users with null barangay_id
      },
    },
  }) : [];

  const targetStaffUserIds = staffUsers.map((s) => s.id);
  const preservedStaffIds = [...targetStaffUserIds];
  if (announcement.assigned_staff_id) {
    preservedStaffIds.push(Number(announcement.assigned_staff_id));
  }

  // Clean up any stale notifications for staff members whose barangays are NO LONGER targeted and who are NOT the assigned facilitator
  await Notification.destroy({
    where: {
      reference_id: announcement.id,
      reference_type: 'announcement_staff',
      user_id: { [Op.notIn]: preservedStaffIds.length > 0 ? preservedStaffIds : [0] },
    },
  });

  const staffNotifications = staffUsers.map((staff) => ({
    user_id: staff.id,
    title: `📢 Activity Assigned: ${announcement.title}`,
    message: `A new announcement/activity has been scheduled for ${announcement.event_date || 'upcoming date'} at ${announcement.venue || 'designated venue'}. You are responsible for facilitating RFID attendance for targeted beneficiaries.`,
    type: 'system',
    reference_id: announcement.id,
    reference_type: 'announcement_staff',
    is_read: false,
  }));

  if (staffNotifications.length > 0) {
    await Notification.bulkCreate(staffNotifications, { ignoreDuplicates: true });
    
    // Log staff notification details for verification
    console.log(`[ANNOUNCEMENT ${announcement.id}] Notified ${staffUsers.length} staff for barangays: ${targetBarangayIds.join(', ')}`);
    staffUsers.forEach(s => {
      console.log(`  → Staff ID ${s.id}: ${s.first_name} ${s.last_name} (Barangay ID: ${s.barangay_id})`);
    });
  }

  // Ensure the assigned facilitator (MSWDO staff, Senior staff, PWD staff, or assigned barangay staff) receives their notification
  if (announcement.assigned_staff_id) {
    const assignedStaffId = Number(announcement.assigned_staff_id);
    const existingAssignedNotif = await Notification.findOne({
      where: {
        user_id: assignedStaffId,
        reference_id: announcement.id,
        reference_type: 'announcement_staff',
      },
    });
    if (!existingAssignedNotif) {
      await Notification.create({
        user_id: assignedStaffId,
        title: `📋 Na-assign Ka para sa Attendance: ${announcement.title}`,
        message: `Ikaw ang na-assign na mag-assist ng attendance para sa aktibidad na "${announcement.title}" sa ${announcement.event_date || 'nakatakdang petsa'}${announcement.venue ? ` sa ${announcement.venue}` : ''}. Gamitin ang Attendance Scanner sa iyong portal dashboard.`,
        type: 'announcement',
        reference_id: announcement.id,
        reference_type: 'announcement_staff',
        is_read: false,
      });
      console.log(`[ANNOUNCEMENT ${announcement.id}] Successfully created assignment notification for staff ID ${assignedStaffId}`);
    }
  }

  // OPTIONAL: NOTIFY MSWDO ADMIN IF notify_mswdo IS ENABLED (STRICTLY ADMIN ONLY, NOT STAFF)
  let mswdoCount = 0;
  const creatorAgency = ['senior_citizen_admin', 'senior_citizen_staff'].includes(creatorUser?.role)
    ? 'OSCA'
    : (['pwd_admin', 'pwd_staff'].includes(creatorUser?.role)
      ? 'PDAO'
      : (['mswdo_admin', 'mswdo_staff'].includes(creatorUser?.role) ? 'MSWDO' : 'DSWD'));

  if (announcement.notify_mswdo) {
    const mswdoUsers = await User.findAll({
      where: {
        role: 'mswdo_admin',
        status: 'active',
        id: { [Op.ne]: creatorUser?.id || 0 },
      },
      attributes: ['id', 'first_name', 'last_name', 'email'],
    });

    const mswdoNotifications = mswdoUsers.map((mswdo) => ({
      user_id: mswdo.id,
      title: `📢 MSWDO Notice: ${announcement.title}`,
      message: `${creatorAgency} has published a new activity: "${announcement.title}" scheduled for ${announcement.event_date || 'upcoming date'} at ${announcement.venue || 'designated venue'}.`,
      type: 'system',
      reference_id: announcement.id,
      reference_type: 'announcement_mswdo',
      is_read: false,
    }));

    if (mswdoNotifications.length > 0) {
      await Notification.bulkCreate(mswdoNotifications, { ignoreDuplicates: true });
      mswdoCount = mswdoNotifications.length;
      console.log(`[ANNOUNCEMENT ${announcement.id}] Notified ${mswdoCount} MSWDO administrators.`);
    }
  } else {
    // If notify_mswdo is disabled, clean up any previous MSWDO notices
    await Notification.destroy({
      where: {
        reference_id: announcement.id,
        reference_type: 'announcement_mswdo',
      },
    });
  }

  // Notify OSCA only when the creator selects the inter-office coordination option.
  const shouldNotifySenior = Boolean(announcement.notify_senior);

  let seniorCount = 0;
  if (shouldNotifySenior) {
    const seniorUsers = await User.findAll({
      where: {
        role: 'senior_citizen_admin',
        status: 'active',
        id: { [Op.ne]: creatorUser?.id || 0 },
      },
      attributes: ['id', 'first_name', 'last_name', 'email'],
    });

    const seniorNotifications = seniorUsers.map((senior) => ({
      user_id: senior.id,
      title: `📢 OSCA / Senior Citizen Notice: ${announcement.title}`,
      message: `${creatorAgency} has published a new activity: "${announcement.title}" scheduled for ${announcement.event_date || 'upcoming date'} at ${announcement.venue || 'designated venue'}.`,
      type: 'system',
      reference_id: announcement.id,
      reference_type: 'announcement_senior',
      is_read: false,
    }));

    if (seniorNotifications.length > 0) {
      await Notification.bulkCreate(seniorNotifications, { ignoreDuplicates: true });
      seniorCount = seniorNotifications.length;
      console.log(`[ANNOUNCEMENT ${announcement.id}] Notified ${seniorCount} Senior Citizen administrators.`);
    }
  } else {
    await Notification.destroy({
      where: {
        reference_id: announcement.id,
        reference_type: 'announcement_senior',
      },
    });
  }

  // Notify PDAO only when the creator selects the inter-office coordination option.
  const shouldNotifyPwd = Boolean(announcement.notify_pwd);

  let pwdCount = 0;
  if (shouldNotifyPwd) {
    const pwdUsers = await User.findAll({
      where: {
        role: 'pwd_admin',
        status: 'active',
        id: { [Op.ne]: creatorUser?.id || 0 },
      },
      attributes: ['id', 'first_name', 'last_name', 'email'],
    });

    const pwdNotifications = pwdUsers.map((pwd) => ({
      user_id: pwd.id,
      title: `📢 PDAO / PWD Notice: ${announcement.title}`,
      message: `${creatorAgency} has published a new activity: "${announcement.title}" scheduled for ${announcement.event_date || 'upcoming date'} at ${announcement.venue || 'designated venue'}.`,
      type: 'system',
      reference_id: announcement.id,
      reference_type: 'announcement_pwd',
      is_read: false,
    }));

    if (pwdNotifications.length > 0) {
      await Notification.bulkCreate(pwdNotifications, { ignoreDuplicates: true });
      pwdCount = pwdNotifications.length;
      console.log(`[ANNOUNCEMENT ${announcement.id}] Notified ${pwdCount} PWD administrators.`);
    }
  } else {
    await Notification.destroy({
      where: {
        reference_id: announcement.id,
        reference_type: 'announcement_pwd',
      },
    });
  }

  // Audit log entry
  const extraNotices = [];
  if (mswdoCount > 0) extraNotices.push(`${mswdoCount} MSWDO`);
  if (seniorCount > 0) extraNotices.push(`${seniorCount} Senior Admin`);
  if (pwdCount > 0) extraNotices.push(`${pwdCount} PWD Admin`);
  const extraNoticeStr = extraNotices.length > 0 ? `, ${extraNotices.join(', ')} notified` : '';

  await AuditLog.create({
    user_id: adminUserId,
    action: `PUBLISHED_ANNOUNCEMENT: "${announcement.title}" (${matchingBeneficiaries.length} beneficiaries, ${staffUsers.length} staff notified${extraNoticeStr})`,
    module: 'Announcements',
    timestamp: new Date(),
  });

  return matchingBeneficiaries.length;
}

// Reconcile recipients when an admin explicitly edits a completed announcement.
// Completed events should not be re-dispatched to every beneficiary, but newly
// eligible beneficiaries still need a recipient record so the update is visible
// in their account and in the admin attendance log.
async function syncEditedCompletedAnnouncementRecipients(announcement) {
  const originalRecipients = await AnnouncementRecipient.findAll({
    where: { announcement_id: announcement.id },
    attributes: ['beneficiary_id'],
  });
  const originalBeneficiaryIds = originalRecipients.map((recipient) => recipient.beneficiary_id);
  const matchingBeneficiaries = await Beneficiary.findAll({
    where: {
      id: { [Op.in]: originalBeneficiaryIds.length ? originalBeneficiaryIds : [0] },
      status: 'Approved',
    },
  });

  await Notification.destroy({
    where: {
      reference_id: announcement.id,
      reference_type: 'announcement',
      user_id: { [Op.notIn]: matchingUserIds.length ? matchingUserIds : [0] },
    },
  });

  await announcement.update({ recipient_count: originalBeneficiaryIds.length });

  if (newlyAddedBeneficiaries.length > 0) {
    const formattedTime = `${announcement.event_time || ''}${announcement.end_time ? ` - ${announcement.end_time}` : ''}`.trim();
    const scheduleText = announcement.event_date
      ? `\n\n📅 ${announcement.event_date}${formattedTime ? ` at ${formattedTime}` : ''}`
      : '';

    await Notification.bulkCreate(
      newlyAddedBeneficiaries.filter((beneficiary) => beneficiary.user_id).map((beneficiary) => ({
        user_id: beneficiary.user_id,
        title: announcement.title,
        message: `${announcement.message}${scheduleText}${announcement.venue ? `\n📍 Venue: ${announcement.venue}` : ''}`,
        type: 'announcement',
        reference_id: announcement.id,
        reference_type: 'announcement',
        is_read: false,
      })),
      { ignoreDuplicates: true }
    );
  }

  return matchingBeneficiaries.length;
}

// ── GET /preview-count ── Preview matching beneficiary count & available sitios (Admin/Staff/Barangay)
router.get('/preview-count', authorize('admin', 'staff', 'barangay'), async (req, res, next) => {
  try {
    const { target_programs, target_categories, target_barangays, target_sitios } = req.query;
    let catsInput = target_categories || target_programs;
    let barangaysInput = target_barangays;
    if (isDswdFieldStaff(req.user)) {
      if (!req.user.barangay_id) {
        return res.status(403).json({ success: false, message: 'Walang naka-assign na Barangay sa iyong staff account.' });
      }
      catsInput = ['4Ps Household Beneficiaries'];
      barangaysInput = [Number(req.user.barangay_id)];
    }
    if (isSeniorRole(req.user.role)) {
      catsInput = ['Senior Citizens (Social Pension)'];
    } else if (isPwdRole(req.user.role)) {
      catsInput = ['Persons with Disabilities (PWD)'];
    }
    const allBarangayMatches = await getMatchingBeneficiaries(catsInput, barangaysInput, []);

    const sitioMap = new Map();
    allBarangayMatches.forEach((b) => {
      const rawSitio = String(b.sitio || '').trim();
      if (!rawSitio) return;
      const key = normalizeSitioName(rawSitio) || rawSitio.toLowerCase();
      if (!sitioMap.has(key)) {
        sitioMap.set(key, { sitio: rawSitio, count: 0 });
      }
      sitioMap.get(key).count += 1;
    });

    const bIds = parseTargetBarangayIds(barangaysInput);
    if (bIds.length > 0) {
      const allBrgyWhere = { status: 'Approved', barangay_id: { [Op.in]: bIds } };
      if (isDswdFieldStaff(req.user)) {
        allBrgyWhere[Op.or] = [
          { category: { [Op.like]: '%4Ps%' } },
          { category: { [Op.like]: '%Pantawid%' } },
        ];
      }
      const allBrgyApproved = await Beneficiary.findAll({
        where: allBrgyWhere,
        attributes: ['sitio'],
        raw: true,
      });
      allBrgyApproved.forEach((b) => {
        const rawSitio = String(b.sitio || '').trim();
        if (!rawSitio) return;
        const key = normalizeSitioName(rawSitio) || rawSitio.toLowerCase();
        if (!sitioMap.has(key)) {
          sitioMap.set(key, { sitio: rawSitio, count: 0 });
        }
      });
    }

    const availableSitios = Array.from(sitioMap.values()).sort((a, b) => a.sitio.localeCompare(b.sitio));
    const scopedBarangayMatches = isDswdFieldStaff(req.user)
      ? allBarangayMatches.filter(isFourPsBeneficiary)
      : allBarangayMatches;
    const matches = scopedBarangayMatches.filter((b) => beneficiaryMatchesSitios(b, target_sitios));

    const previewBeneficiaries = matches.map((b) => ({
      id: b.id,
      beneficiary_id_code: b.beneficiary_id_code || `BEN-${b.id}`,
      first_name: b.first_name || b.User?.first_name || '',
      middle_name: b.middle_name || '',
      last_name: b.last_name || b.User?.last_name || '',
      full_name: `${b.first_name || b.User?.first_name || ''} ${b.last_name || b.User?.last_name || ''}`.trim(),
      category: b.category || 'N/A',
      barangay_id: b.barangay_id,
      barangay_name: b.Barangay?.barangay_name || 'N/A',
      sitio: b.sitio || '',
      contact_number: b.contact_number || b.User?.contact_number || '',
      rfid_number: b.rfid_number || '',
    }));

    res.json({
      success: true,
      count: matches.length,
      available_sitios: availableSitios,
      beneficiaries: previewBeneficiaries,
    });
  } catch (error) {
    next(error);
  }
});

// ── GET /my-attendance ── Beneficiary Meeting Attendance History & Summary Stats
router.get('/my-attendance', authorize('beneficiary'), async (req, res, next) => {
  try {
    await autoCompleteExpiredAnnouncements();

    const beneficiary = await Beneficiary.findOne({
      where: { user_id: req.user.id },
      include: [
        { model: Barangay, attributes: ['id', 'barangay_name'] },
        { model: User, attributes: ['id', 'first_name', 'last_name', 'email', 'contact_number'] },
      ],
    });

    if (!beneficiary) {
      return res.status(404).json({ success: false, message: 'Beneficiary profile not found' });
    }

    const beneficiaryAnnouncementCutoff = getBeneficiaryAnnouncementCutoff(beneficiary);

    // Auto-link any published or completed announcements targeting this beneficiary
    const publishedAnnouncements = await Announcement.findAll({
      where: { status: { [Op.in]: ['published', 'completed'] } },
    });

    const benCategory = (beneficiary.category || '').toLowerCase();

    for (const ann of publishedAnnouncements) {
      if (announcementPredatesBeneficiary(ann, beneficiaryAnnouncementCutoff)) continue;

      let targetBarangays = [];
      if (typeof ann.target_barangays === 'string') {
        try { targetBarangays = JSON.parse(ann.target_barangays); } catch (e) { targetBarangays = [ann.target_barangays]; }
      } else if (Array.isArray(ann.target_barangays)) {
        targetBarangays = ann.target_barangays;
      }
      targetBarangays = targetBarangays.map(Number).filter(Boolean);

      let targetPrograms = [];
      if (typeof ann.target_programs === 'string') {
        try { targetPrograms = JSON.parse(ann.target_programs); } catch (e) { targetPrograms = [ann.target_programs]; }
      } else if (Array.isArray(ann.target_programs)) {
        targetPrograms = ann.target_programs;
      }

      let matchesCategory = false;
      if (targetPrograms.length === 0) {
        matchesCategory = true;
      } else {
        matchesCategory = targetPrograms.some(cat => {
          const normCat = String(cat).toLowerCase();
          if (normCat.includes('4ps')) return benCategory.includes('4ps');
          if (normCat.includes('senior')) return benCategory.includes('senior');
          if (normCat.includes('pwd') || normCat.includes('disabil')) return benCategory.includes('pwd') || benCategory.includes('disabil');
          return benCategory.includes(normCat);
        });
      }

      const matchesBarangay =
        targetBarangays.length === 0 ||
        (beneficiary.barangay_id && targetBarangays.includes(Number(beneficiary.barangay_id)));

      const matchesSitio = beneficiaryMatchesSitios(beneficiary, ann.target_sitios);

      // Do not create recipient or attendance records retroactively. A beneficiary
      // is recorded only when the announcement was dispatched/reissued for them.
    }

    // Fetch all recipient links with announcement details and staff scanner info
    const recipientLinks = await AnnouncementRecipient.findAll({
      where: { beneficiary_id: beneficiary.id },
      include: [
        {
          model: Announcement,
          include: [
            {
              model: User,
              as: 'CreatedBy',
              attributes: ['id', 'first_name', 'last_name', 'email'],
            },
          ],
        },
        {
          model: User,
          as: 'ScannedByStaff',
          attributes: ['id', 'first_name', 'last_name'],
        },
      ],
      order: [['created_at', 'DESC']],
    });

    const historicalRecipientIds = await removeHistoricalAnnouncementRecords(
      beneficiary,
      req.user.id,
      recipientLinks,
      beneficiaryAnnouncementCutoff
    );

    const records = [];
    for (const r of recipientLinks) {
      if (historicalRecipientIds.has(r.id)) continue;
      if (!r.Announcement || !['published', 'completed'].includes(r.Announcement.status)) continue;

      let targetBarangays = [];
      if (typeof r.Announcement.target_barangays === 'string') {
        try { targetBarangays = JSON.parse(r.Announcement.target_barangays); } catch (e) { targetBarangays = [r.Announcement.target_barangays]; }
      } else if (Array.isArray(r.Announcement.target_barangays)) {
        targetBarangays = r.Announcement.target_barangays;
      }
      targetBarangays = targetBarangays.map(Number).filter(Boolean);

      let targetPrograms = [];
      if (typeof r.Announcement.target_programs === 'string') {
        try { targetPrograms = JSON.parse(r.Announcement.target_programs); } catch (e) { targetPrograms = [r.Announcement.target_programs]; }
      } else if (Array.isArray(r.Announcement.target_programs)) {
        targetPrograms = r.Announcement.target_programs;
      }

      const matchesBarangay =
        targetBarangays.length === 0 ||
        (beneficiary.barangay_id && targetBarangays.includes(Number(beneficiary.barangay_id)));

      let matchesCategory = false;
      if (targetPrograms.length === 0) {
        matchesCategory = true;
      } else {
        matchesCategory = targetPrograms.some(cat => {
          const normCat = String(cat).toLowerCase();
          if (normCat.includes('4ps')) return benCategory.includes('4ps');
          if (normCat.includes('senior')) return benCategory.includes('senior');
          if (normCat.includes('pwd') || normCat.includes('disabil')) return benCategory.includes('pwd') || benCategory.includes('disabil');
          return benCategory.includes(normCat);
        });
      }

      const matchesSitio = beneficiaryMatchesSitios(beneficiary, r.Announcement.target_sitios);

      if (matchesBarangay && matchesCategory && matchesSitio) {
        const item = r.Announcement.toJSON();
        item.attendance_status = r.attendance_status; // 'Pending' | 'Present' | 'Absent'
        item.scanned_at = r.scanned_at;
        item.is_read = r.is_read;
        item.read_at = r.read_at;
        item.recipient_id = r.id;
        item.ScannedByStaff = r.ScannedByStaff ? {
          id: r.ScannedByStaff.id,
          first_name: r.ScannedByStaff.first_name,
          last_name: r.ScannedByStaff.last_name,
        } : null;
        records.push(item);
      }
    }

    // Compute stats
    const totalMeetings = records.length;
    const presentCount = records.filter(rec => rec.attendance_status === 'Present').length;
    const absentCount = records.filter(rec => rec.attendance_status === 'Absent').length;
    const pendingCount = records.filter(rec => rec.attendance_status === 'Pending').length;
    const concludedCount = presentCount + absentCount;
    const complianceRate = concludedCount > 0 ? Math.round((presentCount / concludedCount) * 100) : 100;

    res.json({
      success: true,
      data: {
        beneficiary: {
          id: beneficiary.id,
          first_name: beneficiary.first_name,
          last_name: beneficiary.last_name,
          RFID_number: beneficiary.RFID_number,
          beneficiary_id_code: beneficiary.beneficiary_id_code,
          category: beneficiary.category,
          status: beneficiary.status,
          barangay: beneficiary.Barangay?.barangay_name || 'N/A',
        },
        stats: {
          total_meetings: totalMeetings,
          present_count: presentCount,
          absent_count: absentCount,
          pending_count: pendingCount,
          compliance_rate: complianceRate,
        },
        records,
      },
    });
  } catch (error) {
    next(error);
  }
});

// ── GET / ── List announcements
router.get('/', async (req, res, next) => {
  try {
    await autoCompleteExpiredAnnouncements();
    if (req.user.role === 'beneficiary') {
      // Find beneficiary record
      let beneficiary = await Beneficiary.findOne({ where: { user_id: req.user.id } });
      if (!beneficiary) {
        return res.json({ success: true, data: [] });
      }

      const beneficiaryAnnouncementCutoff = getBeneficiaryAnnouncementCutoff(beneficiary);

      // Sync category from active enrollment if available
      try {
        const activeEnrollment = await Enrollment.findOne({
          where: { beneficiary_id: beneficiary.id, status: 'active' },
          include: [{ model: BenefitProgram }],
          order: [['created_at', 'DESC']],
        });

        if (activeEnrollment && activeEnrollment.BenefitProgram) {
          const prog = activeEnrollment.BenefitProgram;
          const progCat = prog.eligibility_category || prog.category;
          if (progCat) {
            let stdCat = progCat;
            const lower = progCat.toLowerCase();
            if (lower.includes('4ps')) stdCat = '4Ps Household Beneficiaries';
            else if (lower.includes('senior')) stdCat = 'Senior Citizens (Social Pension)';
            else if (lower.includes('pwd') || lower.includes('disabil')) stdCat = 'Persons with Disabilities (PWD)';

            if (beneficiary.category !== stdCat) {
              await beneficiary.update({ category: stdCat });
              beneficiary.category = stdCat;
            }
          }
        }
      } catch (e) {
        console.error('Error syncing beneficiary category:', e);
      }

      // Auto-link any published or completed announcements targeting this beneficiary's barangay/category/sitio
      const publishedAnnouncements = await Announcement.findAll({
        where: { status: { [Op.in]: ['published', 'completed'] } },
      });

      for (const ann of publishedAnnouncements) {
        if (announcementPredatesBeneficiary(ann, beneficiaryAnnouncementCutoff)) continue;

        let targetBarangays = [];
        if (typeof ann.target_barangays === 'string') {
          try { targetBarangays = JSON.parse(ann.target_barangays); } catch (e) { targetBarangays = [ann.target_barangays]; }
        } else if (Array.isArray(ann.target_barangays)) {
          targetBarangays = ann.target_barangays;
        }
        targetBarangays = targetBarangays.map(Number).filter(Boolean);

        // Check category match
        let targetPrograms = [];
        if (typeof ann.target_programs === 'string') {
          try { targetPrograms = JSON.parse(ann.target_programs); } catch (e) { targetPrograms = [ann.target_programs]; }
        } else if (Array.isArray(ann.target_programs)) {
          targetPrograms = ann.target_programs;
        }

        let matchesCategory = false;
        if (targetPrograms.length === 0) {
          matchesCategory = true;
        } else {
          const benCategory = (beneficiary.category || '').toLowerCase();
          matchesCategory = targetPrograms.some(cat => {
            const normCat = String(cat).toLowerCase();
            if (normCat.includes('4ps')) return benCategory.includes('4ps');
            if (normCat.includes('senior')) return benCategory.includes('senior');
            if (normCat.includes('pwd') || normCat.includes('disabil')) return benCategory.includes('pwd') || benCategory.includes('disabil');
            return benCategory.includes(normCat);
          });
        }

        const matchesBarangay =
          targetBarangays.length === 0 ||
          (beneficiary.barangay_id && targetBarangays.includes(Number(beneficiary.barangay_id)));

        const matchesSitio = beneficiaryMatchesSitios(beneficiary, ann.target_sitios);

        // No retroactive recipient creation here. Only announcement dispatch
        // or explicit reissue should create a recipient and attendance record.
      }

      // Get recipient links for this beneficiary
      const recipientLinks = await AnnouncementRecipient.findAll({
        where: { beneficiary_id: beneficiary.id },
        include: [
          {
            model: Announcement,
            include: [
              {
                model: User,
                as: 'CreatedBy',
                attributes: ['id', 'first_name', 'last_name', 'email'],
              },
            ],
          },
        ],
        order: [['created_at', 'DESC']],
      });

      const historicalRecipientIds = await removeHistoricalAnnouncementRecords(
        beneficiary,
        req.user.id,
        recipientLinks,
        beneficiaryAnnouncementCutoff
      );

      const benCategory = (beneficiary.category || '').toLowerCase();
      const validAnnouncements = [];
      const invalidRecipientIds = [];
      const invalidAnnouncementIds = [];

      for (const r of recipientLinks) {
        if (historicalRecipientIds.has(r.id)) continue;
        if (!r.Announcement || !['published', 'completed'].includes(r.Announcement.status)) continue;

        let targetBarangays = [];
        if (typeof r.Announcement.target_barangays === 'string') {
          try { targetBarangays = JSON.parse(r.Announcement.target_barangays); } catch (e) { targetBarangays = [r.Announcement.target_barangays]; }
        } else if (Array.isArray(r.Announcement.target_barangays)) {
          targetBarangays = r.Announcement.target_barangays;
        }
        targetBarangays = targetBarangays.map(Number).filter(Boolean);

        let targetPrograms = [];
        if (typeof r.Announcement.target_programs === 'string') {
          try { targetPrograms = JSON.parse(r.Announcement.target_programs); } catch (e) { targetPrograms = [r.Announcement.target_programs]; }
        } else if (Array.isArray(r.Announcement.target_programs)) {
          targetPrograms = r.Announcement.target_programs;
        }

        const matchesBarangay =
          targetBarangays.length === 0 ||
          (beneficiary.barangay_id && targetBarangays.includes(Number(beneficiary.barangay_id)));

        let matchesCategory = false;
        if (targetPrograms.length === 0) {
          matchesCategory = true;
        } else {
          matchesCategory = targetPrograms.some(cat => {
            const normCat = String(cat).toLowerCase();
            if (normCat.includes('4ps')) return benCategory.includes('4ps');
            if (normCat.includes('senior')) return benCategory.includes('senior');
            if (normCat.includes('pwd') || normCat.includes('disabil')) return benCategory.includes('pwd') || benCategory.includes('disabil');
            return benCategory.includes(normCat);
          });
        }

        const matchesSitio = beneficiaryMatchesSitios(beneficiary, r.Announcement.target_sitios);

        if (matchesBarangay && matchesCategory && matchesSitio) {
          const plain = r.Announcement.toJSON();
          plain.is_reissued_for_beneficiary = announcementWasReissuedAfter(
            r.Announcement,
            beneficiaryAnnouncementCutoff
          );
          plain.is_read = r.is_read;
          plain.read_at = r.read_at;
          plain.attendance_status = r.attendance_status;
          plain.scanned_at = r.scanned_at;
          plain.recipient_id = r.id;
          validAnnouncements.push(plain);
        } else {
          invalidRecipientIds.push(r.id);
          invalidAnnouncementIds.push(r.Announcement.id);
        }
      }

      // Cleanup any non-matching recipient links and in-app notifications
      if (invalidRecipientIds.length > 0) {
        await AnnouncementRecipient.destroy({ where: { id: invalidRecipientIds } });
        await Notification.destroy({
          where: {
            user_id: req.user.id,
            reference_type: 'announcement',
            reference_id: invalidAnnouncementIds,
          },
        });
      }

      return res.json({ success: true, data: validAnnouncements });
    }

    // Admin & Staff view
    const { program_id, barangay_id, priority, status, search } = req.query;
    const where = {};

    if (priority) where.priority = priority;
    if (status) where.status = status;

    if (search) {
      where[Op.or] = [
        { title: { [Op.like]: `%${search}%` } },
        { message: { [Op.like]: `%${search}%` } },
        { venue: { [Op.like]: `%${search}%` } },
      ];
    }

    // Two-way agency isolation: identify all MSWDO users
    const mswdoUsers = await User.findAll({ where: { role: { [Op.in]: ['mswdo_admin', 'senior_citizen_admin', 'pwd_admin', 'mswdo_staff', 'senior_citizen_staff', 'pwd_staff'] } }, attributes: ['id'] });
    const mswdoUserIds = mswdoUsers.map(u => u.id);

    // Filter MSWDO / Senior / PWD view at DB level: strictly sees announcements created by their agency, assigned to staff, or where the specific admin was notified
    if (isMswdoRole(req.user.role) || req.user.role === 'mswdo_admin' || req.user.role === 'mswdo_staff') {
      where[Op.and] = where[Op.and] || [];
      const orConditions = [
        { created_by_user_id: { [Op.in]: mswdoUserIds.length ? mswdoUserIds : [-1] } },
        { assigned_staff_id: req.user.id },
      ];
      if (req.user.role === 'mswdo_admin') {
        orConditions.push({ notify_mswdo: true });
      }
      if (req.user.role === 'senior_citizen_admin') {
        orConditions.push({ notify_senior: true });
        orConditions.push(sequelize.where(sequelize.cast(sequelize.col('Announcement.target_programs'), 'CHAR'), { [Op.like]: '%Senior%' }));
        orConditions.push({ title: { [Op.like]: '%Senior%' } });
        orConditions.push({ title: { [Op.like]: '%OSCA%' } });
      }
      if (req.user.role === 'pwd_admin') {
        orConditions.push({ notify_pwd: true });
        orConditions.push(sequelize.where(sequelize.cast(sequelize.col('Announcement.target_programs'), 'CHAR'), { [Op.like]: '%PWD%' }));
        orConditions.push(sequelize.where(sequelize.cast(sequelize.col('Announcement.target_programs'), 'CHAR'), { [Op.like]: '%Disabilit%' }));
        orConditions.push({ title: { [Op.like]: '%PWD%' } });
        orConditions.push({ title: { [Op.like]: '%PDAO%' } });
      }
      where[Op.and].push({
        [Op.or]: orConditions
      });
    } else if (req.user.role === 'admin' || req.user.role === 'staff' || req.user.role === 'barangay') {
      // DSWD Admin sees DSWD announcements; field staff see only events assigned to them.
      where[Op.and] = where[Op.and] || [];
      where[Op.and].push({
        created_by_user_id: { [Op.notIn]: mswdoUserIds.length ? mswdoUserIds : [-1] },
      });
      if (isDswdFieldStaff(req.user)) {
        where[Op.and].push({
          assigned_staff_id: req.user.id,
        });
      }
    }

    let announcements = await Announcement.findAll({
      where,
      include: [
        {
          model: User,
          as: 'CreatedBy',
          attributes: ['id', 'first_name', 'last_name', 'email', 'role', 'barangay_id'],
        },
        {
          model: User,
          as: 'AssignedStaff',
          attributes: ['id', 'first_name', 'last_name', 'email', 'role'],
        },
        {
          model: AnnouncementRecipient,
          as: 'Recipients',
          attributes: ['id', 'attendance_status', 'is_read'],
        },
      ],
      order: [['created_at', 'DESC']],
    });

    // In-memory filter for JSON target_programs and target_barangays if provided
    if (program_id) {
      const pIdNum = Number(program_id);
      announcements = announcements.filter((a) =>
        Array.isArray(a.target_programs) && a.target_programs.map(Number).includes(pIdNum)
      );
    }

    if (barangay_id) {
      const bIdNum = Number(barangay_id);
      announcements = announcements.filter((a) =>
        parseTargetBarangayIds(a.target_barangays).includes(bIdNum)
      );
    }

    // Query barangay filter only narrows results; the DB scope above limits staff to their events.
    if (barangay_id) {
      const bIdNum = Number(barangay_id);
      announcements = announcements.filter((a) =>
        parseTargetBarangayIds(a.target_barangays).includes(bIdNum)
      );
    }

    // Filter view for Senior / PWD / MSWDO roles (STRICT: Inter-office notices received by ADMIN ONLY, never staff)
    if (isSeniorRole(req.user.role)) {
      announcements = announcements.filter((a) => isAnnouncementForSenior(a, req.user.role, req.user.id));
    } else if (isPwdRole(req.user.role)) {
      announcements = announcements.filter((a) => isAnnouncementForPwd(a, req.user.role, req.user.id));
    } else if (isMswdoRole(req.user.role) || req.user.role === 'mswdo_admin' || req.user.role === 'mswdo_staff') {
      announcements = announcements.filter((a) => {
        const isAuthor = a.created_by_user_id === req.user.id || a.CreatedBy?.id === req.user.id;
        const isAssigned = a.assigned_staff_id === req.user.id;
        const isMswdoAgency = ['mswdo_admin', 'senior_citizen_admin', 'pwd_admin', 'mswdo_staff', 'senior_citizen_staff', 'pwd_staff'].includes(a.CreatedBy?.role);
        const isNotified = req.user.role === 'mswdo_admin' && Boolean(a.notify_mswdo);
        return isAuthor || isAssigned || isMswdoAgency || isNotified;
      });
    }

    // Attach present_count summary and auto-complete if 100% attended
    const formatted = await Promise.all(announcements.map(async (a) => {
      const plain = a.toJSON();
      const recipients = plain.Recipients || [];
      const totalRecipients = plain.recipient_count || recipients.length;
      plain.recipient_count = totalRecipients;
      plain.present_count = recipients.filter((r) => r.attendance_status === 'Present').length;
      plain.absent_count = recipients.filter((r) => r.attendance_status === 'Absent').length;
      plain.pending_count = recipients.filter((r) => r.attendance_status === 'Pending').length;

      // Auto-complete if all expected recipients have attended (100% attendance)
      if (a.status === 'published' && totalRecipients > 0 && plain.present_count >= totalRecipients) {
        await a.update({ status: 'completed' });
        plain.status = 'completed';
      }

      return plain;
    }));

    res.json({ success: true, data: formatted });
  } catch (error) {
    next(error);
  }
});

// ── GET /:id ── Get single announcement details & attendance summary
router.get('/:id', async (req, res, next) => {
  try {
    const announcement = await Announcement.findByPk(req.params.id, {
      include: [
        {
          model: User,
          as: 'CreatedBy',
          attributes: ['id', 'first_name', 'last_name', 'email', 'role'],
        },
        {
          model: AnnouncementRecipient,
          as: 'Recipients',
          include: [
            {
              model: Beneficiary,
              as: 'Beneficiary',
              attributes: ['id', 'first_name', 'last_name', 'contact_number', 'RFID_number', 'beneficiary_id_code', 'profile_picture', 'category'],
              include: [
                { model: Barangay, attributes: ['id', 'barangay_name'] },
                { model: User, attributes: ['contact_number'] },
              ],
            },
            {
              model: User,
              as: 'ScannedByStaff',
              attributes: ['id', 'first_name', 'last_name'],
            },
          ],
        },
      ],
    });

    if (!announcement) {
      return res.status(404).json({ success: false, message: 'Announcement not found' });
    }

    if (isDswdFieldStaff(req.user) && !canDswdStaffAccessAnnouncement(announcement, req.user)) {
      return res.status(403).json({ success: false, message: 'Access denied: Hindi naka-assign sa iyo ang announcement na ito.' });
    }

    let visibleBeneficiaryRecipient = null;
    if (req.user.role === 'beneficiary') {
      const beneficiary = await Beneficiary.findOne({ where: { user_id: req.user.id } });
      const cutoff = getBeneficiaryAnnouncementCutoff(beneficiary);
      const ownRecipient = beneficiary && (announcement.Recipients || []).find(
        (recipient) => Number(recipient.beneficiary_id) === Number(beneficiary.id)
      );

      if (!beneficiary || announcementPredatesBeneficiary(announcement, cutoff) || !ownRecipient) {
        return res.status(404).json({ success: false, message: 'Announcement not found' });
      }

      visibleBeneficiaryRecipient = ownRecipient;
    }

    // Two-way isolation check: DSWD Admin cannot view MSWDO announcements
    const mswdoUsers = await User.findAll({ where: { role: 'mswdo_admin' }, attributes: ['id'] });
    const mswdoUserIds = mswdoUsers.map(u => u.id);
    const isMswdoAuthor = mswdoUserIds.includes(announcement.created_by_user_id);

    if (req.user.role === 'admin' && isMswdoAuthor) {
      return res.status(403).json({
        success: false,
        message: 'Access denied: DSWD Admin cannot view MSWDO announcements.',
      });
    }

    // Security check: Office notification access (Strictly for notified ADMIN ONLY, never staff)
    if (isSeniorRole(req.user.role)) {
      const isAuthor = announcement.created_by_user_id === req.user.id || announcement.CreatedBy?.id === req.user.id || ['senior_citizen_admin', 'senior_citizen_staff'].includes(announcement.CreatedBy?.role);
      const isAssigned = announcement.assigned_staff_id === req.user.id;
      const isNotified = req.user.role === 'senior_citizen_admin' && Boolean(announcement.notify_senior);
      const isTargeted = isAnnouncementForSenior(announcement, req.user.role, req.user.id);
      if (!isAuthor && !isAssigned && !isNotified && !isTargeted) {
        return res.status(403).json({
          success: false,
          message: 'Access denied: Senior Citizen Admin was not notified for this announcement.',
        });
      }
    } else if (isPwdRole(req.user.role)) {
      const isAuthor = announcement.created_by_user_id === req.user.id || announcement.CreatedBy?.id === req.user.id || ['pwd_admin', 'pwd_staff'].includes(announcement.CreatedBy?.role);
      const isAssigned = announcement.assigned_staff_id === req.user.id;
      const isNotified = req.user.role === 'pwd_admin' && Boolean(announcement.notify_pwd);
      const isTargeted = isAnnouncementForPwd(announcement, req.user.role, req.user.id);
      if (isDswdFourPsFdsAnnouncement(announcement) || (!isAuthor && !isAssigned && !isNotified && !isTargeted)) {
        return res.status(403).json({
          success: false,
          message: 'Access denied: PWD Admin was not notified for this announcement.',
        });
      }
    } else if (isMswdoRole(req.user.role) || req.user.role === 'mswdo_admin' || req.user.role === 'mswdo_staff') {
      const isAuthor = announcement.created_by_user_id === req.user.id || announcement.CreatedBy?.id === req.user.id;
      const isAssigned = announcement.assigned_staff_id === req.user.id;
      const isMswdoAgency = ['mswdo_admin', 'senior_citizen_admin', 'pwd_admin', 'mswdo_staff', 'senior_citizen_staff', 'pwd_staff'].includes(announcement.CreatedBy?.role);
      const isNotified = req.user.role === 'mswdo_admin' && Boolean(announcement.notify_mswdo);
      if (!isAuthor && !isAssigned && !isMswdoAgency && !isNotified) {
        return res.status(403).json({
          success: false,
          message: 'Access denied: MSWDO was not notified for this announcement.',
        });
      }
    }

    // A direct staff assignment grants access to facilitate the event, even if it targets
    // a barangay outside the staff member's default barangay assignment.
    if (isDswdFieldStaff(req.user) && Number(announcement.assigned_staff_id) !== Number(req.user.id)) {
      const userBarangayId = req.user.barangay_id ? Number(req.user.barangay_id) : null;
      const targetIds = parseTargetBarangayIds(announcement.target_barangays);
      if (!userBarangayId || (targetIds.length > 0 && !targetIds.includes(userBarangayId))) {
        return res.status(403).json({
          success: false,
          message: 'Access denied: Ang aktibidad na ito ay nakalaan para sa ibang barangay.',
        });
      }
    }

    const announcementSms = await SMSNotification.findAll({
      where: { announcement_id: announcement.id, notification_type: 'announcement' },
      attributes: ['beneficiary_id', 'status', 'sent_at', 'failure_reason', 'createdAt'],
      order: [['createdAt', 'DESC'], ['id', 'DESC']],
    });
    const absenceSms = await SMSNotification.findAll({
      where: { announcement_id: announcement.id, notification_type: 'announcement_absence' },
      attributes: ['beneficiary_id', 'status', 'sent_at', 'failure_reason', 'createdAt'],
      order: [['createdAt', 'DESC'], ['id', 'DESC']],
    });
    const latestSmsByBeneficiary = new Map();
    const latestAbsenceSmsByBeneficiary = new Map();
    announcementSms.forEach((sms) => {
      const beneficiaryId = Number(sms.beneficiary_id);
      if (!latestSmsByBeneficiary.has(beneficiaryId)) {
        latestSmsByBeneficiary.set(beneficiaryId, sms.toJSON());
      }
    });
    absenceSms.forEach((sms) => {
      const beneficiaryId = Number(sms.beneficiary_id);
      if (!latestAbsenceSmsByBeneficiary.has(beneficiaryId)) {
        latestAbsenceSmsByBeneficiary.set(beneficiaryId, sms.toJSON());
      }
    });

    const plain = announcement.toJSON();
    if (visibleBeneficiaryRecipient) {
      plain.Recipients = [visibleBeneficiaryRecipient.toJSON()];
    }
    // For MSWDO Admin: if not author and not notified, strip the beneficiary attendance Recipients list
    if (isMswdoRole(req.user.role) || req.user.role === 'mswdo_admin' || req.user.role === 'mswdo_staff') {
      const isAuthor = announcement.created_by_user_id === req.user.id || announcement.CreatedBy?.id === req.user.id;
      const isNotified = (req.user.role === 'mswdo_admin' && Boolean(announcement.notify_mswdo)) ||
                         (req.user.role === 'senior_citizen_admin' && Boolean(announcement.notify_senior)) ||
                         (req.user.role === 'pwd_admin' && Boolean(announcement.notify_pwd));
      if (!isAuthor && !isNotified) {
        plain.Recipients = [];
      }
    }

    // Never expose senior/PWD recipient records to DSWD field staff, including
    // older announcements that may have been created before category scoping.
    if (isDswdFieldStaff(req.user)) {
      plain.Recipients = (plain.Recipients || []).filter((recipient) =>
        isFourPsBeneficiary(recipient.Beneficiary)
      );
    }

    const recipients = (plain.Recipients || []).map((recipient) => {
      const sms = latestSmsByBeneficiary.get(Number(recipient.beneficiary_id));
      const absenceSmsRecord = latestAbsenceSmsByBeneficiary.get(Number(recipient.beneficiary_id));
      const hasMobileNumber = Boolean(
        recipient.Beneficiary?.contact_number || recipient.Beneficiary?.User?.contact_number
      );
      return {
        ...recipient,
        sms_status: sms?.status || (hasMobileNumber ? 'not_queued' : 'no_mobile'),
        sms_sent_at: sms?.sent_at || null,
        sms_failure_reason: sms?.failure_reason || null,
        absence_sms_status: absenceSmsRecord?.status || (
          recipient.attendance_status === 'Absent' ? (hasMobileNumber ? 'not_queued' : 'no_mobile') : 'not_applicable'
        ),
        absence_sms_sent_at: absenceSmsRecord?.sent_at || null,
        absence_sms_failure_reason: absenceSmsRecord?.failure_reason || null,
      };
    });
    plain.Recipients = recipients;
    const totalExpectedRecipients = isDswdFieldStaff(req.user)
      ? recipients.length
      : (announcement.recipient_count || recipients.length);
    plain.recipient_count = totalExpectedRecipients;
    plain.present_count = recipients.filter((r) => r.attendance_status === 'Present').length;
    plain.absent_count = recipients.filter((r) => r.attendance_status === 'Absent').length;
    plain.pending_count = recipients.filter((r) => r.attendance_status === 'Pending').length;
    plain.attendance_percentage = totalExpectedRecipients > 0 ? Math.round((plain.present_count / totalExpectedRecipients) * 100) : 0;

    // Auto-complete if 100% of expected beneficiaries attended
    if (announcement.status === 'published' && totalExpectedRecipients > 0 && plain.present_count >= totalExpectedRecipients) {
      await announcement.update({ status: 'completed' });
      plain.status = 'completed';
    }
    plain.sms_summary = {
      queued: recipients.filter((recipient) => recipient.sms_status === 'queued').length,
      accepted: recipients.filter((recipient) => recipient.sms_status === 'sent').length,
      failed: recipients.filter((recipient) => recipient.sms_status === 'failed').length,
      no_mobile: recipients.filter((recipient) => recipient.sms_status === 'no_mobile').length,
      not_queued: recipients.filter((recipient) => recipient.sms_status === 'not_queued').length,
    };
    plain.absence_sms_summary = {
      queued: recipients.filter((recipient) => recipient.absence_sms_status === 'queued').length,
      accepted: recipients.filter((recipient) => recipient.absence_sms_status === 'sent').length,
      failed: recipients.filter((recipient) => recipient.absence_sms_status === 'failed').length,
      no_mobile: recipients.filter((recipient) => recipient.absence_sms_status === 'no_mobile').length,
      not_queued: recipients.filter((recipient) => recipient.absence_sms_status === 'not_queued').length,
    };

    res.json({ success: true, data: plain });
  } catch (error) {
    next(error);
  }
});

// ── POST / ── Create announcement (Admin/Staff/Barangay)
router.post('/', authorize('admin', 'staff', 'barangay'), async (req, res, next) => {
  try {
    const {
      title,
      message,
      event_date,
      event_time,
      end_time,
      venue,
      priority = 'Medium',
      status = 'published',
      expiration_date,
      target_programs = [],
      target_barangays = [],
      target_sitios = [],
      notify_mswdo = false,
      notify_senior = false,
      notify_pwd = false,
    } = req.body;

    if (!title || !message) {
      return res.status(400).json({ success: false, message: 'Title and description message are required' });
    }

    let targetCatsOrProgs = req.body.target_categories || target_programs;
    if (isSeniorRole(req.user.role)) {
      targetCatsOrProgs = ['Senior Citizens (Social Pension)'];
    } else if (isPwdRole(req.user.role)) {
      targetCatsOrProgs = ['Persons with Disabilities (PWD)'];
    } else if (isDswdFieldStaff(req.user)) {
      targetCatsOrProgs = ['4Ps Household Beneficiaries'];
    }
    if (!Array.isArray(targetCatsOrProgs) || targetCatsOrProgs.length === 0) {
      return res.status(400).json({ success: false, message: 'At least one target category must be selected' });
    }

    const isBarangayStaff = req.user.role === 'staff' || req.user.role === 'barangay';
    let parsedBarangays = parseTargetBarangayIds(target_barangays);

    if (isBarangayStaff) {
      if (!req.user.barangay_id) {
        return res.status(400).json({
          success: false,
          message: 'Walang naka-assign na Barangay sa iyong Staff account. Makipag-ugnayan sa DSWD Admin.',
        });
      }
      // Strictly lock Barangay Staff announcement to their own assigned barangay
      parsedBarangays = [Number(req.user.barangay_id)];
    }

    if (parsedBarangays.length === 0) {
      return res.status(400).json({ success: false, message: 'At least one target barangay must be selected' });
    }

    const parsedSitios = parseTargetSitios(target_sitios);

    // Barangay Staff announcements require DSWD Admin approval before being published
    const finalStatus = isBarangayStaff
      ? (status === 'draft' ? 'draft' : 'pending_approval')
      : status;

    const previewMatches = await getMatchingBeneficiaries(targetCatsOrProgs, parsedBarangays, parsedSitios);

    const announcement = await Announcement.create({
      title,
      message,
      event_date: event_date || null,
      event_time: event_time || null,
      end_time: end_time || null,
      venue: venue || null,
      priority,
      status: finalStatus,
      publish_date: new Date(),
      expiration_date: expiration_date || null,
      target_programs: targetCatsOrProgs,
      target_barangays: parsedBarangays,
      target_sitios: parsedSitios,
      notify_mswdo: (req.user.role === 'admin' && notify_mswdo !== undefined) ? !!notify_mswdo : false,
      notify_senior: ['admin', 'mswdo_admin'].includes(req.user.role) && !!notify_senior,
      notify_pwd: ['admin', 'mswdo_admin'].includes(req.user.role) && !!notify_pwd,
      // DSWD field staff own and facilitate announcements they submit for approval.
      assigned_staff_id: isBarangayStaff
        ? Number(req.user.id)
        : (req.body.assigned_staff_id ? Number(req.body.assigned_staff_id) : null),
      created_by_user_id: req.user.id,
      recipient_count: previewMatches.length,
      view_count: 0,
    });

    if (announcement.assigned_staff_id && Number(announcement.assigned_staff_id) !== Number(req.user.id)) {
      Notification.create({
        user_id: announcement.assigned_staff_id,
        title: `📋 Na-assign Ka para sa Attendance: ${announcement.title}`,
        message: `Ikaw ang na-assign na mag-assist ng attendance para sa aktibidad na "${announcement.title}" sa ${announcement.event_date || 'nakatakdang petsa'}${announcement.venue ? ` sa ${announcement.venue}` : ''}. Gamitin ang Attendance Scanner sa iyong portal dashboard.`,
        type: 'announcement',
        reference_id: announcement.id,
        reference_type: 'announcement_staff',
        is_read: false,
      }).catch(err => console.error('Error notifying assigned staff:', err.message));
    }

    if (finalStatus === 'published') {
      await dispatchAnnouncementNotifications(announcement, req.user.id);
    } else if (finalStatus === 'pending_approval') {
      let brgyLabel = 'Barangay';
      try {
        const staffBrgy = await Barangay.findByPk(req.user.barangay_id);
        if (staffBrgy?.barangay_name) {
          brgyLabel = `Barangay ${staffBrgy.barangay_name}`;
        }
        const dswdAdmins = await User.findAll({
          where: { role: 'admin', status: 'active' },
          attributes: ['id'],
        });
        if (dswdAdmins.length > 0) {
          await Notification.bulkCreate(
            dswdAdmins.map((adminUser) => ({
              user_id: adminUser.id,
              title: `⏳ For Approval (${brgyLabel}): ${announcement.title}`,
              message: `[BARANGAY STAFF REQUEST] Si ${req.user.first_name || 'Staff'} ${req.user.last_name || ''} ng ${brgyLabel} ay gumawa ng announcement na "${announcement.title}" (${previewMatches.length} target beneficiaries). Mangyaring i-review at i-approve sa Announcements page upang ma-publish.`,
              type: 'system',
              reference_id: announcement.id,
              reference_type: 'announcement_staff',
              is_read: false,
            })),
            { ignoreDuplicates: true }
          );
        }
      } catch (notifErr) {
        console.error('Failed to notify DSWD Admins of pending staff announcement:', notifErr.message);
      }

      await AuditLog.create({
        user_id: req.user.id,
        action: `SUBMITTED_ANNOUNCEMENT_FOR_APPROVAL: "${announcement.title}" (${brgyLabel})`,
        module: 'Announcements',
        timestamp: new Date(),
      });
    } else {
      await AuditLog.create({
        user_id: req.user.id,
        action: `CREATED_ANNOUNCEMENT_DRAFT: "${announcement.title}"`,
        module: 'Announcements',
        timestamp: new Date(),
      });
    }

    const fullAnnouncement = await Announcement.findByPk(announcement.id, {
      include: [
        {
          model: User,
          as: 'CreatedBy',
          attributes: ['id', 'first_name', 'last_name', 'email', 'role', 'barangay_id'],
        },
      ],
    });

    res.status(201).json({ success: true, data: fullAnnouncement });
  } catch (error) {
    next(error);
  }
});

// ── POST /:id/scan-rfid ── Barangay Staff RFID Attendance Scan
router.post('/:id/scan-rfid', authorize('admin', 'staff', 'barangay'), async (req, res, next) => {
  try {
    const RFID_number = req.body.RFID_number || req.body.rfid_number || req.body.code || req.body.qr_code;
    if (!RFID_number) {
      return res.status(400).json({ success: false, message: 'RFID number or QR code is required' });
    }

    const announcement = await Announcement.findByPk(req.params.id, {
      include: [{ model: User, as: 'CreatedBy' }]
    });
    if (!announcement) {
      return res.status(404).json({ success: false, message: 'Announcement activity not found' });
    }

    if (isDswdFieldStaff(req.user) && !canDswdStaffAccessAnnouncement(announcement, req.user)) {
      return res.status(403).json({ success: false, message: 'Access denied: Hindi naka-assign sa iyo ang announcement na ito.' });
    }

    // Check if announcement has ended or is completed
    const timeToCheck = announcement.end_time || '23:59';
    const expireTime = parseDateTime(announcement.event_date, timeToCheck, announcement.event_time);
    const isPastEvent = expireTime && new Date() >= expireTime;
    const isPastExpiration = announcement.expiration_date && new Date() > parseDateTime(announcement.expiration_date, '23:59');
    const serverReceivedAt = new Date();
    const capturedAt = req.body.offline_captured_at ? new Date(req.body.offline_captured_at) : null;
    const startTime = announcement.event_time || '00:00';
    const eventStart = parseDateTime(announcement.event_date, startTime, startTime);
    const capturedWithinEvent = Boolean(
      capturedAt &&
      !Number.isNaN(capturedAt.getTime()) &&
      eventStart &&
      expireTime &&
      capturedAt.getTime() >= eventStart.getTime() - 5 * 60 * 1000 &&
      capturedAt.getTime() <= expireTime.getTime() + 5 * 60 * 1000 &&
      capturedAt.getTime() <= serverReceivedAt.getTime() + 60 * 1000 &&
      capturedAt.getTime() >= serverReceivedAt.getTime() - 72 * 60 * 60 * 1000 &&
      (!announcement.expiration_date || capturedAt <= parseDateTime(announcement.expiration_date, '23:59'))
    );
    const isEnded = announcement.status === 'completed' || announcement.status === 'archived' || isPastEvent || isPastExpiration;

    if (isEnded && !(capturedWithinEvent && announcement.status !== 'archived')) {
      if (announcement.status !== 'completed' && announcement.status !== 'archived') {
        await announcement.update({ status: 'completed' });
      }
      return res.status(400).json({
        success: false,
        message: `BAWAL NA ANG ATTENDANCE: Ang aktibidad na "${announcement.title}" ay tapos na. Hindi na maaaring magtala ng attendance ang staff.`,
        is_ended: true,
      });
    }

    // Find beneficiary by RFID, QR pass token, or Beneficiary ID code
    const rawInput = RFID_number.trim();
    const parsedQrToken = Beneficiary.parseQrInput ? Beneficiary.parseQrInput(rawInput) : null;
    const beneficiaryIdentifierWhere = {
      [Op.or]: [
        { RFID_number: rawInput },
        { beneficiary_id_code: rawInput },
        ...(parsedQrToken ? [{ qr_token: parsedQrToken }] : []),
        { qr_token: rawInput },
      ],
    };
    const beneficiaryWhere = { [Op.and]: [beneficiaryIdentifierWhere] };
    if (['staff', 'barangay'].includes(req.user.role)) {
      beneficiaryWhere[Op.and].push(
        {
          [Op.or]: [
            { category: { [Op.like]: '%4Ps%' } },
            { category: { [Op.like]: '%Pantawid%' } },
          ],
        },
        { category: { [Op.notLike]: '%Senior%' } },
        { category: { [Op.notLike]: '%PWD%' } },
        { category: { [Op.notLike]: '%Disabilit%' } },
      );
    }
    const beneficiary = await Beneficiary.findOne({
      where: beneficiaryWhere,
      include: [
        { model: Barangay, attributes: ['id', 'barangay_name'] },
        { model: User, attributes: ['id', 'email', 'contact_number'] },
      ],
    });

    if (!beneficiary) {
      return res.status(404).json({
        success: false,
        message: `RFID card / QR Pass / ID "${RFID_number}" is not registered in the system.`,
      });
    }

    // Verify if beneficiary is on the announcement recipient list (fetch all matching rows to deduplicate if needed)
    const recipientRows = await AnnouncementRecipient.findAll({
      where: {
        announcement_id: announcement.id,
        beneficiary_id: beneficiary.id,
      },
      order: [
        ['scanned_at', 'ASC'],
        ['id', 'ASC'],
      ],
    });

    if (!recipientRows || recipientRows.length === 0) {
      return res.status(400).json({
        success: false,
        message: `REJECTED: Beneficiary ${beneficiary.first_name} ${beneficiary.last_name} (${beneficiary.Barangay?.barangay_name || 'N/A'}) is not included in this selected announcement activity.`,
        beneficiary: {
          id: beneficiary.id,
          first_name: beneficiary.first_name,
          last_name: beneficiary.last_name,
          barangay_name: beneficiary.Barangay?.barangay_name,
        },
      });
    }

    // Prefer any row already marked Present, otherwise the primary row
    const recipient = recipientRows.find((r) => r.attendance_status === 'Present') || recipientRows[0];

    // Remove any accidental duplicate AnnouncementRecipient rows for the same beneficiary in this announcement
    if (recipientRows.length > 1) {
      const duplicateRecipientIds = recipientRows
        .filter((r) => r.id !== recipient.id)
        .map((r) => r.id);
      if (duplicateRecipientIds.length > 0) {
        await AnnouncementRecipient.destroy({ where: { id: duplicateRecipientIds } });
      }
    }

    // Also check if an Attendance log already exists for this beneficiary + announcement
    const existingAttendances = await Attendance.findAll({
      where: {
        announcement_id: announcement.id,
        beneficiary_id: beneficiary.id,
      },
      order: [['id', 'ASC']],
    });

    if (existingAttendances.length > 1) {
      const extraAttIds = existingAttendances.slice(1).map((a) => a.id);
      await Attendance.destroy({ where: { id: extraAttIds } });
    }

    const existingAttendance = existingAttendances[0] || null;
    const isAlreadyPresent = recipient.attendance_status === 'Present' || Boolean(existingAttendance);
    const scanTime = capturedWithinEvent ? capturedAt : serverReceivedAt;
    const scanDate = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(scanTime);
    const scanClock = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Manila', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    }).format(scanTime);
    const usedOfflineCapture = capturedWithinEvent && serverReceivedAt.getTime() - capturedAt.getTime() > 2 * 60 * 1000;

    // Check if already marked present (whether first scanned via RFID or QR Code)
    if (isAlreadyPresent) {
      const recordedScanTime = recipient.scanned_at || existingAttendance?.createdAt || scanTime;
      // Repair an incomplete earlier write: the recipient was marked present, but its attendance row was not created.
      if (!existingAttendance) {
        await Attendance.create({
          beneficiary_id: beneficiary.id,
          RFID_number: beneficiary.RFID_number || RFID_number,
          event_name: announcement.title,
          announcement_id: announcement.id,
          scanned_by_staff_id: req.user.id,
          attendance_date: scanDate,
          time_in: scanClock,
          status: 'Present',
          remarks: `Recovered during scan retry by Staff ID ${req.user.id}`,
        });
      }
      if (recipient.attendance_status !== 'Present') {
        await recipient.update({
          attendance_status: 'Present',
          scanned_at: recordedScanTime,
        });
      }

      const totalRecipients = await AnnouncementRecipient.count({
        where: { announcement_id: announcement.id },
        distinct: true,
        col: 'beneficiary_id',
      });
      const presentCount = await AnnouncementRecipient.count({
        where: { announcement_id: announcement.id, attendance_status: 'Present' },
        distinct: true,
        col: 'beneficiary_id',
      });

      const formattedScanTime = recordedScanTime
        ? new Date(recordedScanTime).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
        : 'kanina';

      return res.status(200).json({
        success: true,
        already_present: true,
        duplicate: true,
        message: `NAKAPAG-ATTENDANCE NA: Si ${beneficiary.first_name} ${beneficiary.last_name} (${beneficiary.beneficiary_id_code || 'N/A'}) ay nakapag-attendance na sa aktibidad na ito kaninang ${formattedScanTime}. Hindi na kailangang i-scan ulit ang RFID o QR Code.`,
        beneficiary: {
          id: beneficiary.id,
          first_name: beneficiary.first_name,
          last_name: beneficiary.last_name,
          RFID_number: beneficiary.RFID_number,
          beneficiary_id_code: beneficiary.beneficiary_id_code,
          profile_photo: beneficiary.profile_picture || beneficiary.profile_photo,
          category: beneficiary.category,
          barangay_name: beneficiary.Barangay?.barangay_name,
          scanned_at: recordedScanTime,
        },
        stats: {
          total_expected: totalRecipients,
          total_present: presentCount,
          total_absent: Math.max(0, totalRecipients - presentCount),
          percentage: totalRecipients > 0 ? Math.round((presentCount / totalRecipients) * 100) : 0,
        },
      });
    }

    // Record attendance (first time for this beneficiary in this announcement)
    const now = scanTime;
    await recipient.update({
      attendance_status: 'Present',
      scanned_at: now,
      scanned_by_staff_id: req.user.id,
    });

    // Create single log in Attendance table
    await Attendance.create({
      beneficiary_id: beneficiary.id,
      RFID_number: beneficiary.RFID_number || RFID_number,
      event_name: announcement.title,
      announcement_id: announcement.id,
      scanned_by_staff_id: req.user.id,
      attendance_date: scanDate,
      time_in: scanClock,
      status: 'Present',
      remarks: usedOfflineCapture
        ? `Client-reported offline scan captured at ${capturedAt.toISOString()} and synced at ${serverReceivedAt.toISOString()} by Staff ID ${req.user.id}`
        : `Scanned by Staff ID ${req.user.id} (${req.user.first_name} ${req.user.last_name})`,
    });

    // Log to Audit Trail
    await AuditLog.create({
      user_id: req.user.id,
      action: `${usedOfflineCapture ? 'OFFLINE_' : ''}RFID_ATTENDANCE_PRESENT: Scanned ${beneficiary.first_name} ${beneficiary.last_name} (${beneficiary.beneficiary_id_code}) for "${announcement.title}"`,
      module: 'Attendance',
      timestamp: serverReceivedAt,
    });

    // Fetch updated attendance stats
    const totalRecipients = await AnnouncementRecipient.count({
      where: { announcement_id: announcement.id },
      distinct: true,
      col: 'beneficiary_id',
    });
    const presentCount = await AnnouncementRecipient.count({
      where: { announcement_id: announcement.id, attendance_status: 'Present' },
      distinct: true,
      col: 'beneficiary_id',
    });

    const isAllAttended = totalRecipients > 0 && presentCount >= totalRecipients;
    let currentStatus = announcement.status;
    if (isAllAttended && announcement.status === 'published') {
      currentStatus = 'completed';
      await announcement.update({ status: 'completed' });
      await AuditLog.create({
        user_id: req.user.id,
        action: `AUTO_COMPLETED_ANNOUNCEMENT: "${announcement.title}" - Lahat ng ${presentCount}/${totalRecipients} benepisyaryo ay nakapag-attend na.`,
        module: 'Attendance',
        timestamp: now,
      });
    }

    res.json({
      success: true,
      already_present: false,
      duplicate: false,
      message: isAllAttended
        ? `SUCCESS: Attendance recorded for ${beneficiary.first_name} ${beneficiary.last_name}! Kumpleto na ang lahat ng dadalo (100%), awtomatikong naging Completed ang aktibidad.`
        : `SUCCESS: Attendance recorded for ${beneficiary.first_name} ${beneficiary.last_name}!`,
      announcement_status: currentStatus,
      is_completed: isAllAttended || currentStatus === 'completed',
      beneficiary: {
        id: beneficiary.id,
        first_name: beneficiary.first_name,
        last_name: beneficiary.last_name,
        RFID_number: beneficiary.RFID_number,
        beneficiary_id_code: beneficiary.beneficiary_id_code,
        profile_photo: beneficiary.profile_picture || beneficiary.profile_photo,
        category: beneficiary.category,
        barangay_name: beneficiary.Barangay?.barangay_name,
        scanned_at: now,
      },
      stats: {
        total_expected: totalRecipients,
        total_present: presentCount,
        total_absent: Math.max(0, totalRecipients - presentCount),
        percentage: totalRecipients > 0 ? Math.round((presentCount / totalRecipients) * 100) : 0,
      },
    });
  } catch (error) {
    next(error);
  }
});

// ── GET /:id/attendance-stats ── Real-time Stats & Attendee/Absentee List
router.get('/:id/attendance-stats', async (req, res, next) => {
  try {
    const announcement = await Announcement.findByPk(req.params.id, {
      include: [{ model: User, as: 'CreatedBy' }]
    });
    if (!announcement) {
      return res.status(404).json({ success: false, message: 'Announcement not found' });
    }

    if (isDswdFieldStaff(req.user) && !canDswdStaffAccessAnnouncement(announcement, req.user)) {
      return res.status(403).json({ success: false, message: 'Access denied: Hindi naka-assign sa iyo ang announcement na ito.' });
    }

    // Security check: MSWDO Admin can access attendance stats for announcements created by MSWDO or where notify_mswdo is true
    if (isMswdoRole(req.user.role) || req.user.role === 'mswdo_admin' || req.user.role === 'mswdo_staff') {
      const isAuthor = announcement.created_by_user_id === req.user.id || announcement.CreatedBy?.id === req.user.id;
      const isMswdoAgency = ['mswdo_admin', 'senior_citizen_admin', 'pwd_admin', 'mswdo_staff', 'senior_citizen_staff', 'pwd_staff'].includes(announcement.CreatedBy?.role);
      const isNotified = (req.user.role === 'mswdo_admin' && Boolean(announcement.notify_mswdo)) ||
                         (req.user.role === 'senior_citizen_admin' && Boolean(announcement.notify_senior)) ||
                         (req.user.role === 'pwd_admin' && Boolean(announcement.notify_pwd));
      const isAssigned = announcement.assigned_staff_id === req.user.id;
      if (!isAuthor && !isNotified && !isAssigned && !isMswdoAgency) {
        return res.status(403).json({
          success: false,
          message: 'Access denied: You do not have permission to access attendance stats for this announcement.',
        });
      }
    }

    let rawRecipients = await AnnouncementRecipient.findAll({
      where: { announcement_id: announcement.id },
      include: [
        {
          model: Beneficiary,
          as: 'Beneficiary',
          attributes: ['id', 'first_name', 'last_name', 'contact_number', 'RFID_number', 'beneficiary_id_code', 'category', 'profile_picture'],
          include: [{ model: Barangay, attributes: ['id', 'barangay_name'] }],
        },
        {
          model: User,
          as: 'ScannedByStaff',
          attributes: ['id', 'first_name', 'last_name'],
        },
      ],
      order: [['scanned_at', 'DESC'], ['id', 'ASC']],
    });

    if (isDswdFieldStaff(req.user)) {
      rawRecipients = rawRecipients.filter((recipient) => isFourPsBeneficiary(recipient.Beneficiary));
    }

    // Deduplicate recipients per beneficiary_id (prefer 'Present' record if duplicates exist)
    const seenBeneficiaries = new Map();
    const duplicateIdsToDelete = [];
    for (const rec of rawRecipients) {
      const bKey = Number(rec.beneficiary_id);
      if (!seenBeneficiaries.has(bKey)) {
        seenBeneficiaries.set(bKey, rec);
      } else {
        const existing = seenBeneficiaries.get(bKey);
        if (existing.attendance_status !== 'Present' && rec.attendance_status === 'Present') {
          duplicateIdsToDelete.push(existing.id);
          seenBeneficiaries.set(bKey, rec);
        } else {
          duplicateIdsToDelete.push(rec.id);
        }
      }
    }
    if (duplicateIdsToDelete.length > 0) {
      await AnnouncementRecipient.destroy({ where: { id: duplicateIdsToDelete } });
    }

    const recipients = Array.from(seenBeneficiaries.values());
    const attendanceRows = await Attendance.findAll({
      where: { announcement_id: announcement.id },
      attributes: ['beneficiary_id', 'time_in', 'attendance_date'],
      raw: true,
    });
    const timeInByBeneficiary = new Map(attendanceRows.map((row) => [Number(row.beneficiary_id), row.time_in]));

    const presentList = recipients
      .filter((r) => r.attendance_status === 'Present')
      .map((r) => {
        const plain = typeof r.toJSON === 'function' ? r.toJSON() : { ...r };
        const timeIn = timeInByBeneficiary.get(Number(r.beneficiary_id));
        if (timeIn) {
          const [hourText, minute = '00'] = String(timeIn).split(':');
          const hour = Number(hourText);
          const ampm = hour >= 12 ? 'PM' : 'AM';
          const hour12 = hour % 12 || 12;
          plain.scanned_at_display = `${announcement.event_date || '11/17/2026'}, ${hour12}:${minute} ${ampm}`;
        }
        return plain;
      });
    const absentList = recipients.filter((r) => r.attendance_status !== 'Present');

    const totalExpected = recipients.length;
    const totalPresent = presentList.length;
    const totalAbsent = absentList.length;
    const percentage = totalExpected > 0 ? Math.round((totalPresent / totalExpected) * 100) : 0;

    let currentStatus = announcement.status;
    if (announcement.status === 'published' && totalExpected > 0 && totalPresent >= totalExpected) {
      currentStatus = 'completed';
      await announcement.update({ status: 'completed' });
    }

    res.json({
      success: true,
      data: {
        announcement_id: announcement.id,
        title: announcement.title,
        event_date: announcement.event_date,
        venue: announcement.venue,
        status: currentStatus,
        stats: {
          total_expected: totalExpected,
          total_present: totalPresent,
          total_absent: totalAbsent,
          percentage,
        },
        present_attendees: presentList,
        absentees: absentList,
      },
    });
  } catch (error) {
    next(error);
  }
});

// ── POST /:id/complete ── Auto-complete activity and notify absent beneficiaries
router.post('/:id/complete', authorize('admin', 'staff', 'barangay'), async (req, res, next) => {
  try {
    const announcement = await Announcement.findByPk(req.params.id, {
      include: [{ model: User, as: 'CreatedBy' }]
    });
    if (!announcement) {
      return res.status(404).json({ success: false, message: 'Announcement not found' });
    }

    if (isDswdFieldStaff(req.user) && !canDswdStaffAccessAnnouncement(announcement, req.user)) {
      return res.status(403).json({ success: false, message: 'Access denied: Hindi naka-assign sa iyo ang announcement na ito.' });
    }

    let staffRecipientIds = null;
    if (isDswdFieldStaff(req.user)) {
      const assignedRecipients = await AnnouncementRecipient.findAll({
        where: { announcement_id: announcement.id },
        attributes: ['id'],
        include: [{ model: Beneficiary, as: 'Beneficiary', attributes: ['category'] }],
      });
      staffRecipientIds = assignedRecipients
        .filter((recipient) => isFourPsBeneficiary(recipient.Beneficiary))
        .map((recipient) => recipient.id);
      if (staffRecipientIds.length === 0) {
        return res.status(403).json({ success: false, message: 'Walang 4Ps beneficiaries na naka-assign sa announcement na ito.' });
      }
    }

    // Update only authorized recipients for DSWD field staff.
    const recipientScope = staffRecipientIds ? { id: { [Op.in]: staffRecipientIds } } : {};
    const absentCount = await AnnouncementRecipient.update(
      { attendance_status: 'Absent' },
      { 
        where: { 
          announcement_id: announcement.id,
          attendance_status: 'Pending',
          ...recipientScope,
        } 
      }
    );

    // Get all absent beneficiaries
    const absentRecipients = await AnnouncementRecipient.findAll({
      where: { 
        announcement_id: announcement.id,
        attendance_status: 'Absent',
        ...recipientScope,
      },
      include: [
        {
          model: Beneficiary,
          as: 'Beneficiary',
          include: [
            { model: User, attributes: ['id', 'email', 'contact_number'] },
            { model: Barangay, attributes: ['barangay_name'] }
          ],
        },
      ],
    });

    // Send notifications to absent beneficiaries
    const inAppNotifications = [];
    const smsNotifications = [];

    for (const recipient of absentRecipients) {
      const b = recipient.Beneficiary;
      if (!b) continue;

      const existingNotif = b.User
        ? await Notification.findOne({
            where: {
              user_id: b.User.id,
              reference_id: announcement.id,
              reference_type: 'announcement_absence',
            },
          })
        : null;

      if (b.User && !existingNotif) {
        inAppNotifications.push({
          user_id: b.User.id,
          title: `Paunawa: Hindi Naka-attend sa ${announcement.title}`,
          message: `Ikaw ay naitalang HINDI NAKADALO (Absent) sa aktibidad na "${announcement.title}" noong ${announcement.event_date || 'N/A'}${announcement.event_time ? ` (${announcement.event_time})` : ''}. Mangyaring makipag-ugnayan sa ${getOfficeName(announcement.CreatedBy || req.user || announcement)} o sa inyong Barangay Staff kung may balidong dahilan.`,
          type: 'announcement_absence',
          reference_id: announcement.id,
          reference_type: 'announcement_absence',
          is_read: false,
        });
      }

      // SMS notification (if contact number available)
      const contactNumber = b.contact_number || b.User?.contact_number;
      const existingAbsenceSms = await SMSNotification.findOne({
        where: {
          announcement_id: announcement.id,
          notification_type: 'announcement_absence',
          beneficiary_id: b.id,
        },
        attributes: ['id'],
      });
      if (contactNumber && !existingAbsenceSms) {
        const timePart = announcement.event_time
          ? ` (${announcement.event_time}${announcement.end_time ? ` - ${announcement.end_time}` : ''})`
          : '';
        const venuePart = announcement.venue ? ` sa ${announcement.venue}` : '';
        smsNotifications.push({
          announcement_id: announcement.id,
          notification_type: 'announcement_absence',
          beneficiary_id: b.id,
          phone_number: contactNumber,
          message: `[${getOfficeBrand(announcement.CreatedBy || req.user || announcement)}] Ikaw ay naitalang HINDI NAKADALO (Absent) sa aktibidad na "${announcement.title}" noong ${announcement.event_date || 'N/A'}${timePart}${venuePart}. Mangyaring makipag-ugnayan sa ${getOfficeName(announcement.CreatedBy || req.user || announcement)} o sa inyong Barangay Staff kung may balidong dahilan.`,
          status: 'queued',
        });
      }
    }

    // Bulk insert notifications
    if (inAppNotifications.length > 0) {
      await Notification.bulkCreate(inAppNotifications);
    }
    if (smsNotifications.length > 0) {
      await SMSNotification.bulkCreate(smsNotifications);
    }

    // Update announcement status to completed
    await announcement.update({ status: 'completed' });

    // Log to audit trail
    await AuditLog.create({
      user_id: req.user.id,
      action: `COMPLETED_ACTIVITY: "${announcement.title}" - Marked ${absentCount[0]} beneficiaries as absent, created ${inAppNotifications.length} in-app notifications, and queued ${smsNotifications.length} SMS messages`,
      module: 'Announcements',
      timestamp: new Date(),
    });

    res.json({
      success: true,
      message: `Activity completed. ${absentCount[0]} beneficiaries marked as absent; SMS messages were queued for dispatch.`,
      data: {
        total_absent: absentRecipients.length,
        notifications_sent: inAppNotifications.length,
        sms_queued: smsNotifications.length,
      },
    });
  } catch (error) {
    next(error);
  }
});

// ── GET /:id/export ── Export Full Attendance Report (JSON/CSV Dataset for PDF/Excel)
router.get('/:id/export', authorize('admin', 'staff', 'barangay'), async (req, res, next) => {
  try {
    const announcement = await Announcement.findByPk(req.params.id, {
      include: [{ model: User, as: 'CreatedBy', attributes: ['id', 'first_name', 'last_name'] }],
    });
    if (!announcement) {
      return res.status(404).json({ success: false, message: 'Announcement not found' });
    }

    if (isDswdFieldStaff(req.user) && !canDswdStaffAccessAnnouncement(announcement, req.user)) {
      return res.status(403).json({ success: false, message: 'Access denied: Hindi naka-assign sa iyo ang announcement na ito.' });
    }

    // Security check: MSWDO Admin can export attendance for announcements created by MSWDO or where notify_mswdo is true
    if (isMswdoRole(req.user.role) || req.user.role === 'mswdo_admin' || req.user.role === 'mswdo_staff') {
      const isAuthor = announcement.created_by_user_id === req.user.id || announcement.CreatedBy?.id === req.user.id;
      const isMswdoAgency = ['mswdo_admin', 'senior_citizen_admin', 'pwd_admin', 'mswdo_staff', 'senior_citizen_staff', 'pwd_staff'].includes(announcement.CreatedBy?.role);
      const isNotified = (req.user.role === 'mswdo_admin' && Boolean(announcement.notify_mswdo)) ||
                         (req.user.role === 'senior_citizen_admin' && Boolean(announcement.notify_senior)) ||
                         (req.user.role === 'pwd_admin' && Boolean(announcement.notify_pwd));
      const isAssigned = announcement.assigned_staff_id === req.user.id;
      if (!isAuthor && !isNotified && !isAssigned && !isMswdoAgency) {
        return res.status(403).json({
          success: false,
          message: 'Access denied: You do not have permission to export attendance for this announcement.',
        });
      }
    }

    let recipients = await AnnouncementRecipient.findAll({
      where: { announcement_id: announcement.id },
      include: [
        {
          model: Beneficiary,
          as: 'Beneficiary',
          include: [
            { model: Barangay, attributes: ['barangay_name'] },
            { model: User, attributes: ['contact_number'] },
          ],
        },
        {
          model: User,
          as: 'ScannedByStaff',
          attributes: ['first_name', 'last_name'],
        },
      ],
      order: [['attendance_status', 'ASC'], ['scanned_at', 'ASC']],
    });

    if (isDswdFieldStaff(req.user)) {
      recipients = recipients.filter((recipient) => isFourPsBeneficiary(recipient.Beneficiary));
    }

    const announcementSms = await SMSNotification.findAll({
      where: { announcement_id: announcement.id, notification_type: 'announcement' },
      attributes: ['beneficiary_id', 'status', 'createdAt'],
      order: [['createdAt', 'DESC'], ['id', 'DESC']],
    });
    const absenceSms = await SMSNotification.findAll({
      where: { announcement_id: announcement.id, notification_type: 'announcement_absence' },
      attributes: ['beneficiary_id', 'status', 'createdAt'],
      order: [['createdAt', 'DESC'], ['id', 'DESC']],
    });
    const latestSmsStatusByBeneficiary = new Map();
    const latestAbsenceSmsStatusByBeneficiary = new Map();
    announcementSms.forEach((sms) => {
      const beneficiaryId = Number(sms.beneficiary_id);
      if (!latestSmsStatusByBeneficiary.has(beneficiaryId)) {
        latestSmsStatusByBeneficiary.set(beneficiaryId, sms.status);
      }
    });
    absenceSms.forEach((sms) => {
      const beneficiaryId = Number(sms.beneficiary_id);
      if (!latestAbsenceSmsStatusByBeneficiary.has(beneficiaryId)) {
        latestAbsenceSmsStatusByBeneficiary.set(beneficiaryId, sms.status);
      }
    });

    await AuditLog.create({
      user_id: req.user.id,
      action: `GENERATED_ATTENDANCE_REPORT: "${announcement.title}"`,
      module: 'Reports',
      timestamp: new Date(),
    });

    const reportRows = recipients.map((r, index) => ({
      row_number: index + 1,
      beneficiary_id_code: r.Beneficiary?.beneficiary_id_code || 'N/A',
      beneficiary_name: `${r.Beneficiary?.first_name || ''} ${r.Beneficiary?.last_name || ''}`,
      barangay: r.Beneficiary?.Barangay?.barangay_name || 'N/A',
      rfid_number: r.Beneficiary?.RFID_number || 'N/A',
      contact_number: r.Beneficiary?.contact_number || 'N/A',
      attendance_status: r.attendance_status,
      sms_status: latestSmsStatusByBeneficiary.get(Number(r.beneficiary_id)) || (
        r.Beneficiary?.contact_number || r.Beneficiary?.User?.contact_number ? 'not_queued' : 'no_mobile'
      ),
      absence_sms_status: latestAbsenceSmsStatusByBeneficiary.get(Number(r.beneficiary_id)) || (
        r.attendance_status === 'Absent'
          ? (r.Beneficiary?.contact_number || r.Beneficiary?.User?.contact_number ? 'not_queued' : 'no_mobile')
          : 'not_applicable'
      ),
      scanned_at: r.scanned_at ? (() => { const raw = String(r.scanned_at); const match = raw.match(/^(\d{4}-\d{2}-\d{2})T?(\d{2}):(\d{2})/); if (!match) return raw; const [, date, hourText, minute] = match; const hour = Number(hourText); const ampm = hour >= 12 ? 'PM' : 'AM'; const hour12 = hour % 12 || 12; const [year, month, day] = date.split('-'); return `${month}/${day}/${year}, ${hour12}:${minute} ${ampm}`; })() : '—',
      facilitated_by: r.ScannedByStaff ? `${r.ScannedByStaff.first_name} ${r.ScannedByStaff.last_name}` : '—',
    }));

    res.json({
      success: true,
      event: {
        id: announcement.id,
        title: announcement.title,
        status: announcement.status,
        event_date: announcement.event_date,
        event_time: announcement.event_time,
        venue: announcement.venue,
        created_by: `${announcement.CreatedBy?.first_name || ''} ${announcement.CreatedBy?.last_name || ''}`,
      },
      summary: {
        total_recipients: recipients.length,
        total_present: recipients.filter((r) => r.attendance_status === 'Present').length,
        total_absent: recipients.filter((r) => r.attendance_status === 'Absent').length,
        total_pending: recipients.filter((r) => r.attendance_status === 'Pending').length,
      },
      report: reportRows,
    });
  } catch (error) {
    next(error);
  }
});

// ── PUT /:id ── Edit/Update announcement (Admin/Staff/Barangay)
router.put('/:id', authorize('admin', 'staff', 'barangay'), async (req, res, next) => {
  try {
    const announcement = await Announcement.findByPk(req.params.id, {
      include: [{ model: User, as: 'CreatedBy' }]
    });
    if (!announcement) {
      return res.status(404).json({ success: false, message: 'Announcement not found' });
    }

    const {
      title,
      message,
      event_date,
      event_time,
      end_time,
      venue,
      priority,
      status,
      expiration_date,
      target_programs,
      target_categories,
      target_barangays,
      target_sitios,
      notify_mswdo,
      notify_senior,
      notify_pwd,
    } = req.body;

    const isBarangayStaff = req.user.role === 'staff' || req.user.role === 'barangay';
    if (isBarangayStaff) {
      if (!canDswdStaffAccessAnnouncement(announcement, req.user)) {
        return res.status(403).json({
          success: false,
          message: 'Access denied: Hindi naka-assign sa iyo ang announcement na ito.',
        });
      }
      const userBarangayId = req.user.barangay_id ? Number(req.user.barangay_id) : null;
      const existingBarangays = parseTargetBarangayIds(announcement.target_barangays);
      if (!userBarangayId || !existingBarangays.includes(userBarangayId)) {
        return res.status(403).json({
          success: false,
          message: 'Access denied: Maaari mo lamang i-update ang announcement na para sa iyong Barangay.',
        });
      }
      // If staff is editing content (not archiving), they must be the creator and cannot self-publish
      const isOnlyStatusArchive = status === 'archived' && title === undefined && message === undefined;
      if (!isOnlyStatusArchive && Number(announcement.created_by_user_id) !== Number(req.user.id)) {
        return res.status(403).json({
          success: false,
          message: 'Access denied: Ang DSWD Admin lamang ang maaaring mag-edit ng announcement na ito.',
        });
      }
    }

    const previousStatus = announcement.status;
    let targetCatsOrProgs = target_categories || target_programs || announcement.target_programs;
    if (isSeniorRole(req.user.role)) {
      targetCatsOrProgs = ['Senior Citizens (Social Pension)'];
    } else if (isPwdRole(req.user.role)) {
      targetCatsOrProgs = ['Persons with Disabilities (PWD)'];
    } else if (isDswdFieldStaff(req.user)) {
      targetCatsOrProgs = ['4Ps Household Beneficiaries'];
    }

    if (req.user.role === 'mswdo_admin') {
      const existingHas4Ps = Array.isArray(announcement.target_programs) && announcement.target_programs.some(cat => String(cat).toLowerCase().includes('4ps'));
      const newHas4Ps = Array.isArray(targetCatsOrProgs) && targetCatsOrProgs.some(cat => String(cat).toLowerCase().includes('4ps'));
      if (existingHas4Ps || newHas4Ps) {
        return res.status(403).json({ success: false, message: 'Access denied: MSWDO Admin cannot modify 4Ps announcements' });
      }
    }

    let updatedBarangays = target_barangays !== undefined 
      ? parseTargetBarangayIds(target_barangays) 
      : parseTargetBarangayIds(announcement.target_barangays);

    if (isBarangayStaff && req.user.barangay_id) {
      updatedBarangays = [Number(req.user.barangay_id)];
    }

    const updatedSitios = target_sitios !== undefined
      ? parseTargetSitios(target_sitios)
      : parseTargetSitios(announcement.target_sitios);

    let nextStatus = status ?? announcement.status;
    if (isBarangayStaff) {
      if (status === 'archived') {
        nextStatus = 'archived';
      } else if (status === 'draft') {
        nextStatus = 'draft';
      } else {
        // Staff edits require DSWD Admin approval
        nextStatus = 'pending_approval';
      }
    }

    const previewMatches = await getMatchingBeneficiaries(targetCatsOrProgs, updatedBarangays, updatedSitios);

    await announcement.update({
      title: title ?? announcement.title,
      message: message ?? announcement.message,
      event_date: event_date !== undefined ? event_date : announcement.event_date,
      event_time: event_time !== undefined ? event_time : announcement.event_time,
      end_time: end_time !== undefined ? end_time : announcement.end_time,
      venue: venue !== undefined ? venue : announcement.venue,
      priority: priority ?? announcement.priority,
      status: nextStatus,
      expiration_date: expiration_date !== undefined ? expiration_date : announcement.expiration_date,
      target_programs: targetCatsOrProgs,
      target_barangays: updatedBarangays,
      target_sitios: updatedSitios,
      recipient_count: nextStatus === 'pending_approval' ? previewMatches.length : announcement.recipient_count,
      beneficiary_visibility_at: new Date(),
      notify_mswdo: (req.user.role === 'admin' && notify_mswdo !== undefined) ? !!notify_mswdo : announcement.notify_mswdo,
      notify_senior: ['admin', 'mswdo_admin'].includes(req.user.role) && notify_senior !== undefined ? !!notify_senior : announcement.notify_senior,
      notify_pwd: ['admin', 'mswdo_admin'].includes(req.user.role) && notify_pwd !== undefined ? !!notify_pwd : announcement.notify_pwd,
      assigned_staff_id: isBarangayStaff
        ? Number(req.user.id)
        : (req.body.assigned_staff_id !== undefined
            ? (req.body.assigned_staff_id ? Number(req.body.assigned_staff_id) : null)
            : announcement.assigned_staff_id),
    });

    if (announcement.status === 'published') {
      if (previousStatus !== 'published') {
        await announcement.update({ publish_date: new Date() });
      }
      await dispatchAnnouncementNotifications(announcement, req.user.id);
    } else if (announcement.status === 'completed') {
      await syncEditedCompletedAnnouncementRecipients(announcement);
    } else {
      await AuditLog.create({
        user_id: req.user.id,
        action: `UPDATED_ANNOUNCEMENT: "${announcement.title}"`,
        module: 'Announcements',
        timestamp: new Date(),
      });
    }

    const updated = await Announcement.findByPk(announcement.id, {
      include: [{ model: User, as: 'CreatedBy', attributes: ['id', 'first_name', 'last_name', 'email', 'role', 'barangay_id'] }],
    });

    res.json({ success: true, data: updated });
  } catch (error) {
    next(error);
  }
});

// ── PATCH /:id/approve ── DSWD Admin approves & publishes a Barangay Staff announcement
router.patch('/:id/approve', authorize('admin'), async (req, res, next) => {
  try {
    const announcement = await Announcement.findByPk(req.params.id, {
      include: [{ model: User, as: 'CreatedBy', attributes: ['id', 'first_name', 'last_name', 'role', 'barangay_id'] }],
    });
    if (!announcement) {
      return res.status(404).json({ success: false, message: 'Announcement not found' });
    }

    await announcement.update({
      status: 'published',
      publish_date: new Date(),
      beneficiary_visibility_at: new Date(),
    });

    const recipientCount = await dispatchAnnouncementNotifications(announcement, req.user.id);

    // Notify the Barangay Staff creator that their announcement was approved
    if (announcement.created_by_user_id && Number(announcement.created_by_user_id) !== Number(req.user.id)) {
      try {
        await Notification.create({
          user_id: announcement.created_by_user_id,
          title: `✅ Approved & Published: ${announcement.title}`,
          message: `Inaprubahan na ng DSWD Admin ang iyong announcement na "${announcement.title}". Naipadala na ang abiso at SMS sa ${recipientCount} na benepisyaryo ng iyong barangay.`,
          type: 'system',
          reference_id: announcement.id,
          reference_type: 'announcement_staff',
          is_read: false,
        });
      } catch (notifErr) {
        console.error('Failed to notify staff creator of announcement approval:', notifErr.message);
      }
    }

    await AuditLog.create({
      user_id: req.user.id,
      action: `APPROVED_STAFF_ANNOUNCEMENT: "${announcement.title}" (${recipientCount} beneficiaries notified)`,
      module: 'Announcements',
      timestamp: new Date(),
    });

    const updated = await Announcement.findByPk(announcement.id, {
      include: [{ model: User, as: 'CreatedBy', attributes: ['id', 'first_name', 'last_name', 'email', 'role', 'barangay_id'] }],
    });

    res.json({
      success: true,
      message: `Announcement approved and published! (${recipientCount} beneficiaries notified)`,
      data: updated,
    });
  } catch (error) {
    next(error);
  }
});

// ── PATCH /:id/reject ── DSWD Admin rejects a Barangay Staff announcement
router.patch('/:id/reject', authorize('admin'), async (req, res, next) => {
  try {
    const announcement = await Announcement.findByPk(req.params.id, {
      include: [{ model: User, as: 'CreatedBy' }]
    });
    if (!announcement) {
      return res.status(404).json({ success: false, message: 'Announcement not found' });
    }

    const reason = String(req.body?.reason || '').trim();
    await announcement.update({
      status: 'rejected',
    });

    if (announcement.created_by_user_id && Number(announcement.created_by_user_id) !== Number(req.user.id)) {
      try {
        await Notification.create({
          user_id: announcement.created_by_user_id,
          title: `❌ Disapproved Announcement: ${announcement.title}`,
          message: `Hindi inaprubahan ng DSWD Admin ang iyong announcement na "${announcement.title}".${reason ? ` Dahilan: ${reason}` : ' Maaari mo itong i-edit at i-submit muli.'}`,
          type: 'system',
          reference_id: announcement.id,
          reference_type: 'announcement_staff',
          is_read: false,
        });
      } catch (notifErr) {
        console.error('Failed to notify staff creator of announcement rejection:', notifErr.message);
      }
    }

    await AuditLog.create({
      user_id: req.user.id,
      action: `REJECTED_STAFF_ANNOUNCEMENT: "${announcement.title}"${reason ? ` (${reason})` : ''}`,
      module: 'Announcements',
      timestamp: new Date(),
    });

    const updated = await Announcement.findByPk(announcement.id, {
      include: [{ model: User, as: 'CreatedBy', attributes: ['id', 'first_name', 'last_name', 'email', 'role', 'barangay_id'] }],
    });

    res.json({
      success: true,
      message: 'Announcement marked as Rejected and Barangay Staff notified.',
      data: updated,
    });
  } catch (error) {
    next(error);
  }
});

// ── PATCH /:id/resend ── Resend announcement notifications (Admin only)
router.patch('/:id/resend', authorize('admin'), async (req, res, next) => {
  try {
    const announcement = await Announcement.findByPk(req.params.id, {
      include: [{ model: User, as: 'CreatedBy' }]
    });
    if (!announcement) {
      return res.status(404).json({ success: false, message: 'Announcement not found' });
    }

    await announcement.update({ beneficiary_visibility_at: new Date() });
    const recipientCount = await dispatchAnnouncementNotifications(announcement, req.user.id, { forceResendSms: true });

    res.json({
      success: true,
      message: `Announcement notifications resent successfully to ${recipientCount} beneficiaries and assigned Barangay Staff`,
      recipient_count: recipientCount,
    });
  } catch (error) {
    next(error);
  }
});

// ── PATCH /:id/read ── Mark announcement as read (Beneficiary)
router.patch('/:id/read', async (req, res, next) => {
  try {
    const announcement = await Announcement.findByPk(req.params.id, {
      include: [{ model: User, as: 'CreatedBy' }]
    });
    if (!announcement) {
      return res.status(404).json({ success: false, message: 'Announcement not found' });
    }

    const beneficiary = await Beneficiary.findOne({ where: { user_id: req.user.id } });
    if (!beneficiary) {
      return res.status(404).json({ success: false, message: 'Beneficiary profile not found' });
    }

    const recipient = await AnnouncementRecipient.findOne({
      where: {
        announcement_id: announcement.id,
        beneficiary_id: beneficiary.id,
      },
    });

    if (recipient) {
      if (!recipient.is_read) {
        await recipient.update({ is_read: true, read_at: new Date() });
        await announcement.increment('view_count');

        await Notification.update(
          { is_read: true },
          {
            where: {
              user_id: req.user.id,
              reference_id: announcement.id,
              reference_type: { [Op.in]: ['announcement', 'announcement_staff', 'announcement_mswdo'] },
            },
          }
        );

        await AuditLog.create({
          user_id: req.user.id,
          action: `VIEWED_ANNOUNCEMENT: "${announcement.title}"`,
          module: 'Announcements',
          timestamp: new Date(),
        });
      }
    }

    res.json({ success: true, message: 'Announcement marked as read' });
  } catch (error) {
    next(error);
  }
});

// ── DELETE /:id ── Delete announcement (Admin only)
router.delete('/:id', authorize('admin'), async (req, res, next) => {
  try {
    const announcement = await Announcement.findByPk(req.params.id, {
      include: [{ model: User, as: 'CreatedBy' }]
    });
    if (!announcement) {
      return res.status(404).json({ success: false, message: 'Announcement not found' });
    }

    const title = announcement.title;

    // Clean up all related notifications & recipients
    await Notification.destroy({
      where: {
        reference_id: req.params.id,
        reference_type: { [Op.in]: ['announcement', 'announcement_staff', 'announcement_mswdo', 'announcement_absence'] },
      },
    });
    await AnnouncementRecipient.destroy({
      where: { announcement_id: req.params.id },
    });

    await announcement.destroy();

    await AuditLog.create({
      user_id: req.user.id,
      action: `DELETED_ANNOUNCEMENT: "${title}"`,
      module: 'Announcements',
      timestamp: new Date(),
    });

    res.json({ success: true, message: 'Announcement deleted successfully' });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
