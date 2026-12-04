const express = require('express');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const { Op } = require('sequelize');
const { authenticate } = require('../middleware/auth.middleware');
const { authorize } = require('../middleware/role.middleware');
const { Beneficiary, Barangay, User, BeneficiaryDocument, AuditLog, SMSNotification, Notification, Message, AnnouncementRecipient, Announcement, Attendance, DistributionTransaction, DistributionEvent, BenefitProgram, Enrollment } = require('../db');
const { isMswdoRole, MSWDO_CATEGORY_FILTER, isMswdoCategory, isSeniorRole, isPwdRole, getOfficeBrand } = require('../utils/roles');
const QRCode = require('qrcode');
const { fillBeneficiaryDummyDetails, generateDummyContactNumber, generateDummyBirthdate, inferDummySex } = require('../utils/dummyBeneficiaryData');
const { populateAllBlankBeneficiaries } = require('../scripts/populate_blank_beneficiary_details');

const PWD_DISABILITY_TYPES = [
  'Deaf / Hard of Hearing',
  'Intellectual Disability',
  'Learning Disability',
  'Mental Disability',
  'Physical Disability',
  'Psychosocial Disability',
  'Speech and Language Impairment',
  'Visual Disability',
  'Cancer',
  'Rare Disease',
];
const PWD_PRIVATE_FIELDS = ['type_of_disability', 'specific_disability', 'disability_cause'];
const isDswdStaffRole = (role) => ['staff', 'barangay'].includes(role);
const is4PsBeneficiaryCategory = (category) => /4ps|pantawid/i.test(String(category || ''));
const isSeniorBeneficiaryCategory = (category) => /senior/i.test(String(category || '')) && !is4PsBeneficiaryCategory(category);
const isPwdBeneficiaryCategory = (category) => /pwd|disabilit/i.test(String(category || '')) && !is4PsBeneficiaryCategory(category);
const isMswdoStaffBeneficiaryCategory = (category) =>
  isSeniorBeneficiaryCategory(category) || isPwdBeneficiaryCategory(category);
const rejectNon4PsBeneficiaryForDswdStaff = (req, res, beneficiary) => {
  if (isDswdStaffRole(req.user?.role) && !is4PsBeneficiaryCategory(beneficiary?.category)) {
    res.status(403).json({
      success: false,
      message: 'Access denied: DSWD staff can only access 4Ps beneficiaries.',
    });
    return true;
  }
  return false;
};
const rejectOutOfSectorBeneficiaryForStaff = (req, res, beneficiary) => {
  const role = req.user?.role;
  const category = beneficiary?.category;
  let allowed = true;

  if (role === 'mswdo_staff') allowed = isMswdoStaffBeneficiaryCategory(category);
  else if (role === 'senior_citizen_staff') allowed = isSeniorBeneficiaryCategory(category);
  else if (role === 'pwd_staff') allowed = isPwdBeneficiaryCategory(category);

  if (!allowed) {
    res.status(403).json({
      success: false,
      message: role === 'mswdo_staff'
        ? 'MSWDO staff can only access Senior Citizen and PWD beneficiaries.'
        : role === 'senior_citizen_staff'
          ? 'Senior Citizen staff can only access Senior Citizen beneficiaries.'
          : 'PWD staff can only access PWD beneficiaries.',
    });
    return true;
  }
  return false;
};
const isRepeatedRfidValue = (value) => {
  const code = String(value || '').trim();
  if (!code || code.length % 2 !== 0) return false;
  const halfLength = code.length / 2;
  return code.slice(0, halfLength) === code.slice(halfLength);
};
const serializeBeneficiaryForRole = (beneficiary, role) => {
  const data = beneficiary?.toJSON ? beneficiary.toJSON() : { ...beneficiary };
  if (!isPwdRole(role) && role !== 'admin') PWD_PRIVATE_FIELDS.forEach((field) => delete data[field]);
  return data;
};

// Helper to check if staff user is restricted by their assigned barangay
const isBarangayRestricted = (reqUser, targetBarangayId) => {
  if (['staff', 'barangay', 'mswdo_staff', 'senior_citizen_staff', 'pwd_staff'].includes(reqUser?.role) && reqUser?.barangay_id) {
    if (!targetBarangayId || Number(targetBarangayId) !== Number(reqUser.barangay_id)) {
      return true;
    }
  }
  return false;
};

const getNextBeneficiaryIdCode = async (prefix, year, includeHouseholdNumber = false) => {
  const pattern = `${prefix}-${year}-%`;
  const where = includeHouseholdNumber
    ? {
        [Op.or]: [
          { beneficiary_id_code: { [Op.like]: pattern } },
          { household_id_number: { [Op.like]: pattern } },
        ],
      }
    : { beneficiary_id_code: { [Op.like]: pattern } };
  const existing = await Beneficiary.findAll({
    where,
    attributes: ['beneficiary_id_code', 'household_id_number'],
    raw: true,
  });
  const usedSuffixes = new Set();
  const suffixPattern = new RegExp(`^${prefix}-${year}-(\\d+)$`);

  for (const row of existing) {
    for (const code of [row.beneficiary_id_code, row.household_id_number]) {
      const match = String(code || '').match(suffixPattern);
      if (match) usedSuffixes.add(Number(match[1]));
    }
  }

  let suffix = 1;
  while (usedSuffixes.has(suffix)) suffix += 1;
  return `${prefix}-${year}-${String(suffix).padStart(4, '0')}`;
};

const router = express.Router();
router.use(authenticate);

// Configure multer for file uploads
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = path.join(__dirname, '../uploads/documents');
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
    cb(null, uniqueSuffix + path.extname(file.originalname));
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB limit
  fileFilter: (req, file, cb) => {
    const allowedMimes = [
      'application/pdf', 
      'application/msword', // .doc
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document', // .docx
      'image/jpeg', 
      'image/jpg', 
      'image/png',
      'image/webp'
    ];
    if (allowedMimes.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Invalid file type. Only PDF, Word (DOC/DOCX), JPG, JPEG, PNG, and WEBP are allowed.'));
    }
  }
});

// Official Barangay Beneficiary List: Return only 'Approved' beneficiaries
router.get('/', authorize('admin', 'staff', 'barangay', 'mswdo_admin', 'mswdo_staff', 'senior_citizen_admin', 'senior_citizen_staff', 'pwd_admin', 'pwd_staff'), async (req, res, next) => {
  try {
    const where = {};
    const { category, barangay_id } = req.query;

    if (['staff', 'barangay', 'mswdo_staff', 'senior_citizen_staff', 'pwd_staff'].includes(req.user.role) && req.user.barangay_id) {
      where.barangay_id = req.user.barangay_id;
      console.log(`[Beneficiaries] Scoped to staff assigned barangay_id=${req.user.barangay_id}`);
    } else if (barangay_id) {
      where.barangay_id = barangay_id;
      console.log(`[Beneficiaries] Fetching for ${req.user.role}: barangay_id=${barangay_id}`);
    } else {
      console.log(`[Beneficiaries] Fetching for ${req.user.role}: all barangays`);
    }
    where.status = 'Approved';
    if (isSeniorRole(req.user.role)) {
      where.category = { [Op.like]: '%Senior%' };
    } else if (isPwdRole(req.user.role)) {
      where[Op.or] = [
        { category: { [Op.like]: '%PWD%' } },
        { category: { [Op.like]: '%Disabilit%' } }
      ];
    } else if (category) {
      const lowerCat = String(category).toLowerCase();
      if (lowerCat.includes('senior')) {
        where.category = { [Op.like]: '%Senior%' };
      } else if (lowerCat.includes('pwd') || lowerCat.includes('disabilit')) {
        where[Op.or] = [
          { category: { [Op.like]: '%PWD%' } },
          { category: { [Op.like]: '%Disabilit%' } }
        ];
      } else if (lowerCat.includes('4ps') || lowerCat.includes('pantawid')) {
        where[Op.or] = [
          { category: { [Op.like]: '%4Ps%' } },
          { category: { [Op.like]: '%Pantawid%' } }
        ];
      } else {
        where.category = { [Op.like]: `%${category}%` };
      }
    }
    if (req.user.role === 'mswdo_staff') {
      where[Op.and] = [
        ...(where[Op.and] || []),
        { [Op.or]: MSWDO_CATEGORY_FILTER[Op.or] },
      ];
    }
    // Enforce strict sector boundaries even if older/imported records have a mixed
    // category label such as "4Ps / PWD".
    if (['mswdo_staff', 'senior_citizen_staff', 'pwd_staff'].includes(req.user.role)) {
      where[Op.and] = [
        ...(where[Op.and] || []),
        { category: { [Op.notLike]: '%4Ps%' } },
        { category: { [Op.notLike]: '%Pantawid%' } },
      ];
    }
    if (isDswdStaffRole(req.user.role)) {
      where[Op.and] = [
        ...(where[Op.and] || []),
        {
          [Op.or]: [
            { category: { [Op.like]: '%4Ps%' } },
            { category: { [Op.like]: '%Pantawid%' } },
          ],
        },
        { category: { [Op.notLike]: '%Senior%' } },
        { category: { [Op.notLike]: '%PWD%' } },
        { category: { [Op.notLike]: '%Disabilit%' } },
      ];
    }
    const beneficiaries = await Beneficiary.findAll({ where, include: [Barangay, User] });
    console.log(`[Beneficiaries] Found ${beneficiaries.length} records`);

    // Auto-patch any blank beneficiary details on the fly
    for (const b of beneficiaries) {
      const patch = fillBeneficiaryDummyDetails(b);
      if (Object.keys(patch).length > 0) {
        try {
          await b.update(patch);
          Object.assign(b, patch);
          if (patch.contact_number && b.User && (!b.User.phone_number || !b.User.phone_number.trim())) {
            await b.User.update({ phone_number: patch.contact_number });
            b.User.phone_number = patch.contact_number;
          }
        } catch (patchErr) {
          // ignore individual update errors
        }
      }
    }

    res.json({ success: true, data: beneficiaries.map((beneficiary) => serializeBeneficiaryForRole(beneficiary, req.user.role)) });
  } catch (error) {
    next(error);
  }
});

// Admin endpoint to manually trigger populating all blank details
router.post('/populate-dummy-details', authorize('admin', 'mswdo_admin', 'senior_citizen_admin', 'pwd_admin'), async (req, res, next) => {
  try {
    const result = await populateAllBlankBeneficiaries();
    res.json(result);
  } catch (error) {
    next(error);
  }
});

// Directly create an approved beneficiary (Admin & Staff) - Bypasses Pending Review
router.post('/', authorize('admin', 'staff', 'barangay', 'mswdo_admin', 'mswdo_staff', 'senior_citizen_admin', 'senior_citizen_staff', 'pwd_admin', 'pwd_staff'), async (req, res, next) => {
  try {
    const {
      first_name,
      last_name,
      middle_name,
      sex = 'Other',
      birthdate = '2000-01-01',
      barangay_id,
      category,
      contact_number,
      address,
      sitio,
      household_id_number,
      user_id,
      ip_classification,
      type_of_disability,
      specific_disability,
      disability_cause
    } = req.body;

    if (!first_name || !last_name) {
      return res.status(400).json({ success: false, message: 'First name and last name are required.' });
    }

    const normalizedCategory = category || (
      isSeniorRole(req.user.role) ? 'Senior Citizens (Social Pension)' :
      isPwdRole(req.user.role) ? 'Persons with Disabilities (PWD)' :
      '4Ps Household Beneficiaries'
    );
    if (isDswdStaffRole(req.user.role) && !is4PsBeneficiaryCategory(normalizedCategory)) {
      return res.status(403).json({
        success: false,
        message: 'Access denied: DSWD staff can only register 4Ps beneficiaries.',
      });
    }
    if (isSeniorRole(req.user.role) && !isSeniorBeneficiaryCategory(normalizedCategory)) {
      return res.status(403).json({ success: false, message: 'Senior Citizen staff can only register Senior Citizen beneficiaries.' });
    }
    if (isPwdRole(req.user.role) && !isPwdBeneficiaryCategory(normalizedCategory)) {
      return res.status(403).json({ success: false, message: 'PWD staff can only register PWD beneficiaries.' });
    }
    if (req.user.role === 'mswdo_staff' && !isMswdoStaffBeneficiaryCategory(normalizedCategory)) {
      return res.status(403).json({ success: false, message: 'MSWDO staff can only register Senior Citizen or PWD beneficiaries.' });
    }
    const isPwdBeneficiary = /pwd|disabilit/i.test(normalizedCategory);
    const normalizedDisabilityType = type_of_disability ? String(type_of_disability).trim() : '';
    if (isPwdBeneficiary && normalizedDisabilityType && !PWD_DISABILITY_TYPES.includes(normalizedDisabilityType)) {
      return res.status(400).json({ success: false, message: 'Invalid PWD disability category.' });
    }
    const is4Ps = normalizedCategory.toLowerCase().includes('4ps');
    const currentYear = new Date().getFullYear();
    let customId;

    if (is4Ps) {
      const trimmedHh = household_id_number ? String(household_id_number).trim() : null;
      if (trimmedHh) {
        const existing = await Beneficiary.findOne({
          where: {
            [Op.or]: [{ household_id_number: trimmedHh }, { beneficiary_id_code: trimmedHh }]
          }
        });
        if (existing) {
          return res.status(409).json({ success: false, message: 'Ang 4Ps Household Number / Beneficiary ID na ito ay nakatala na sa sistema.' });
        }
        customId = trimmedHh;
      } else {
        const count = await Beneficiary.count({ where: { beneficiary_id_code: { [Op.like]: `4PS-${currentYear}-%` } } });
        let seq = count + 1;
        customId = `4PS-${currentYear}-${String(seq).padStart(4, '0')}`;
        while (await Beneficiary.findOne({ where: { [Op.or]: [{ beneficiary_id_code: customId }, { household_id_number: customId }] } })) {
          seq++;
          customId = `4PS-${currentYear}-${String(seq).padStart(4, '0')}`;
        }
      }
    } else {
      const count = await Beneficiary.count({ where: { beneficiary_id_code: { [Op.like]: `BEN-${currentYear}-%` } } });
      let seq = count + 1;
      customId = `BEN-${currentYear}-${String(seq).padStart(4, '0')}`;
      while (await Beneficiary.findOne({ where: { beneficiary_id_code: customId } })) {
        seq++;
        customId = `BEN-${currentYear}-${String(seq).padStart(4, '0')}`;
      }
    }

    let resolvedBarangayId = (['staff', 'barangay', 'mswdo_staff', 'senior_citizen_staff', 'pwd_staff'].includes(req.user.role) && req.user.barangay_id)
      ? req.user.barangay_id
      : (barangay_id || req.user.barangay_id);
    if (!resolvedBarangayId) {
      const firstBrgy = await Barangay.findOne({ order: [['id', 'ASC']] });
      resolvedBarangayId = firstBrgy ? firstBrgy.id : 37;
    }

    const qrToken = Beneficiary.generateQrToken ? Beneficiary.generateQrToken() : require('crypto').randomBytes(16).toString('hex').toUpperCase();
    const resolvedIpClassification = String(ip_classification || '').trim().toUpperCase() === 'IP' ? 'IP' : 'Non-IP';
    const finalContact = (contact_number && String(contact_number).trim() !== '')
      ? String(contact_number).trim()
      : generateDummyContactNumber();
    const finalSitio = (sitio && String(sitio).trim() !== '') ? String(sitio).trim() : 'Centro';
    const resolvedAddress = address || finalSitio || 'Centro, Bongabong, Oriental Mindoro';
    const finalSex = (sex && sex !== 'Other' && String(sex).trim() !== '') ? sex : inferDummySex(first_name);
    const finalBirthdate = (birthdate && birthdate !== '2000-01-01' && String(birthdate).trim() !== '') ? birthdate : generateDummyBirthdate();

    const beneficiary = await Beneficiary.create({
      user_id: user_id || null,
      first_name,
      last_name,
      middle_name,
      sex: finalSex,
      birthdate: finalBirthdate,
      barangay_id: resolvedBarangayId,
      category: normalizedCategory,
      ip_classification: resolvedIpClassification,
      contact_number: finalContact,
      sitio: finalSitio,
      address: resolvedAddress,
      status: 'Approved',
      household_id_number: is4Ps ? customId : null,
      beneficiary_id_code: customId,
      type_of_disability: isPwdBeneficiary ? normalizedDisabilityType || null : null,
      specific_disability: isPwdBeneficiary && specific_disability ? String(specific_disability).trim() : null,
      disability_cause: isPwdBeneficiary && disability_cause ? String(disability_cause).trim() : null,
      approval_date: new Date(),
      approved_at: new Date(),
      approving_staff_id: req.user.id,
      qr_token: qrToken,
      qr_generated_at: new Date()
    });

    try {
      await AuditLog.create({
        user_id: req.user.id,
        action: `Directly created and approved beneficiary ${first_name} ${last_name}. Assigned ${is4Ps ? 'Household Number' : 'Beneficiary ID'}: ${customId}`,
        module: 'Beneficiary Management'
      });
    } catch (auditErr) {
      console.error('[AUDIT LOG ERROR]', auditErr);
    }

    res.status(201).json({
      success: true,
      message: 'Matagumpay na nalikha at direktang naaprubahan ang benepisyaryo! Hindi na ito dadaan sa pending review.',
      data: beneficiary
    });
  } catch (error) {
    next(error);
  }
});

// Admin & Staff Applications list: Return registrations strictly by sector category
// Senior Citizen Admin / Staff -> Senior Citizens applications only
// PWD Admin / Staff -> Persons with Disabilities (PWD) applications only
// DSWD Admin / Staff / Barangay -> 4Ps applications only
router.get('/applications', authorize('admin', 'staff', 'barangay', 'senior_citizen_admin', 'senior_citizen_staff', 'pwd_admin', 'pwd_staff'), async (req, res, next) => {
  try {
    const where = {
      status: {
        [Op.ne]: 'Approved'
      }
    };

    if (['staff', 'barangay', 'senior_citizen_staff', 'pwd_staff'].includes(req.user.role) && req.user.barangay_id) {
      where.barangay_id = req.user.barangay_id;
      console.log(`[Applications] Scoped to staff assigned barangay_id=${req.user.barangay_id}`);
    } else if (req.query.barangay_id) {
      where.barangay_id = req.query.barangay_id;
    }

    if (['senior_citizen_admin', 'senior_citizen_staff'].includes(req.user.role)) {
      where[Op.and] = [
        { category: { [Op.like]: '%Senior%' } },
        { category: { [Op.notLike]: '%4Ps%' } },
        { category: { [Op.notLike]: '%Pantawid%' } }
      ];
      console.log('[Applications] Senior Citizen Admin filter: Senior only');
    } else if (['pwd_admin', 'pwd_staff'].includes(req.user.role)) {
      where[Op.and] = [
        {
          [Op.or]: [
            { category: { [Op.like]: '%PWD%' } },
            { category: { [Op.like]: '%Disabilit%' } },
          ]
        },
        { category: { [Op.notLike]: '%4Ps%' } },
        { category: { [Op.notLike]: '%Pantawid%' } }
      ];
      console.log('[Applications] PWD Admin filter: PWD only');
    } else {
      // DSWD Admin & DSWD Staff: strictly 4Ps applications only
      where[Op.and] = [
        {
          [Op.or]: [
            { category: { [Op.like]: '%4Ps%' } },
            { category: { [Op.like]: '%Pantawid%' } }
          ]
        },
        { category: { [Op.notLike]: '%Senior%' } },
        { category: { [Op.notLike]: '%PWD%' } },
        { category: { [Op.notLike]: '%Disabilit%' } }
      ];
      console.log('[Applications] DSWD Admin/Staff filter: 4Ps applications only');
    }

    const applications = await Beneficiary.findAll({
      where,
      include: [Barangay, User, { model: BeneficiaryDocument, as: 'Documents' }],
      order: [['updated_at', 'DESC']]
    });
    res.json({ success: true, data: applications.map((beneficiary) => serializeBeneficiaryForRole(beneficiary, req.user.role)) });
  } catch (error) {
    next(error);
  }
});

// Get currently logged-in beneficiary profile and documents
router.get('/me', authorize('beneficiary'), async (req, res, next) => {
  try {
    console.log('[GET /me] Request from user:', req.user.id);
    const { checkAndProcessExpiredDistributions } = require('../utils/distributionScheduler');
    await checkAndProcessExpiredDistributions();
    
    const { Enrollment, BenefitProgram, DistributionTransaction, DistributionEvent } = require('../db');
    
    if (!req.user || !req.user.id) {
      console.error('[GET /me] No user ID in request');
      return res.status(400).json({ success: false, message: 'User ID is required' });
    }
    
    let beneficiary = await Beneficiary.findOne({
      where: { user_id: req.user.id },
      include: [
        { model: Barangay, required: false },
        { model: User, required: false },
        { model: BeneficiaryDocument, as: 'Documents', required: false },
        { 
          model: Enrollment, 
          as: 'Enrollments',
          required: false,
          where: { status: 'active' },
          include: [{ model: BenefitProgram, required: false }]
        },
        {
          model: DistributionTransaction,
          as: 'DistributionTransactions',
          required: false,
          include: [{
            model: DistributionEvent,
            as: 'Event',
            required: false,
            include: [{ model: BenefitProgram, as: 'Program', attributes: ['id', 'name', 'code', 'benefit_type', 'agency'], required: false }]
          }],
          order: [['created_at', 'DESC']]
        }
      ]
    });
    
    if (!beneficiary) {
      console.warn('[GET /me] Beneficiary not found for user ID:', req.user.id, '- Auto-creating beneficiary record');
      const user = await User.findByPk(req.user.id);
      if (user) {
        await Beneficiary.create({
          user_id: user.id,
          first_name: user.first_name || 'Beneficiary',
          last_name: user.last_name || 'User',
          sex: 'Other',
          birthdate: '2000-01-01',
          barangay_id: null,
          category: 'Persons with Disabilities (PWD)',
          ip_classification: 'Non-IP',
          contact_number: user.phone || '',
          sitio: '',
          address: '',
        });

        beneficiary = await Beneficiary.findOne({
          where: { user_id: req.user.id },
          include: [
            { model: Barangay, required: false },
            { model: User, required: false },
            { model: BeneficiaryDocument, as: 'Documents', required: false },
            { 
              model: Enrollment, 
              as: 'Enrollments',
              required: false,
              where: { status: 'active' },
              include: [{ model: BenefitProgram, required: false }]
            },
            {
              model: DistributionTransaction,
              as: 'DistributionTransactions',
              required: false,
              include: [{
                model: DistributionEvent,
                as: 'Event',
                required: false,
                include: [{ model: BenefitProgram, as: 'Program', attributes: ['id', 'name', 'code', 'benefit_type', 'agency'], required: false }]
              }],
              order: [['created_at', 'DESC']]
            }
          ]
        });
      }
    }

    if (!beneficiary) {
      console.error('[GET /me] Beneficiary still not found for user:', req.user.id);
      return res.status(404).json({ success: false, message: 'Beneficiary profile not found' });
    }

    // Auto-sync category from active enrollment if available
    if (beneficiary.Enrollments && beneficiary.Enrollments.length > 0) {
      const activeEn = beneficiary.Enrollments.find(e => e.status === 'active');
      if (activeEn && activeEn.BenefitProgram) {
        const prog = activeEn.BenefitProgram;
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
    }
    
    // Auto-generate QR pass token if beneficiary is approved and does not have one yet
    if (beneficiary.status === 'Approved' && !beneficiary.qr_token) {
      beneficiary.qr_token = Beneficiary.generateQrToken ? Beneficiary.generateQrToken() : require('crypto').randomBytes(16).toString('hex').toUpperCase();
      beneficiary.qr_generated_at = new Date();
      await beneficiary.save();
    }

    let qrImageUrl = null;
    if (beneficiary.qr_token) {
      try {
        qrImageUrl = await QRCode.toDataURL(`EBMS-QR:${beneficiary.qr_token}`, {
          width: 320,
          margin: 1,
          color: { dark: '#002B49', light: '#FFFFFF' }
        });
      } catch (qrErr) {
        console.error('[GET /me] Error generating QR data URL:', qrErr.message);
      }
    }

    const benData = beneficiary.toJSON();
    benData.qr_code = beneficiary.qr_token ? `EBMS-QR:${beneficiary.qr_token}` : null;
    benData.qr_image_url = qrImageUrl;

    console.log('[GET /me] Successfully fetched beneficiary:', beneficiary.id);
    res.json({ success: true, data: benData });
  } catch (error) {
    console.error('[GET /me] Error:', error);
    next(error);
  }
});

// Update beneficiary profile (category, national id, psa cert number, etc.)
router.put('/me', authorize('beneficiary'), async (req, res, next) => {
  try {
    if (req.user.status === 'inactive') {
      return res.status(403).json({ success: false, message: 'Your account is currently inactive. Please proceed to the admin to comply or reactivate your account.' });
    }
    const beneficiary = await Beneficiary.findOne({ where: { user_id: req.user.id } });
    if (!beneficiary) {
      return res.status(404).json({ success: false, message: 'Beneficiary profile not found' });
    }
    if (beneficiary.status !== 'Pending Submission' && beneficiary.status !== 'Rejected') {
      return res.status(400).json({ success: false, message: 'Cannot edit application after submission unless it is rejected.' });
    }

    const {
      category, sex, birthdate, civil_status, address, contact_number,
      national_id_number, psa_birth_cert_number, ip_classification, sitio, barangay_id,
      has_school_aged_children
    } = req.body;

    // Check duplicates for national_id_number
    if (national_id_number) {
      const dup = await Beneficiary.findOne({
        where: {
          national_id_number,
          id: { [Op.ne]: beneficiary.id },
          status: { [Op.ne]: 'Rejected' }
        }
      });
      if (dup) {
        return res.status(409).json({ success: false, message: 'Duplicate registration: National ID number is already registered' });
      }
    }

    // Check duplicates for psa_birth_cert_number
    if (psa_birth_cert_number) {
      const dup = await Beneficiary.findOne({
        where: {
          psa_birth_cert_number,
          id: { [Op.ne]: beneficiary.id },
          status: { [Op.ne]: 'Rejected' }
        }
      });
      if (dup) {
        return res.status(409).json({ success: false, message: 'Duplicate registration: PSA Birth Certificate number is already registered' });
      }
    }

    const updates = {
      category: beneficiary.category || category,
      sex,
      birthdate,
      civil_status,
      address,
      sitio,
      contact_number,
      national_id_number,
      psa_birth_cert_number,
      ip_classification
    };

    if (has_school_aged_children === null) {
      updates.has_school_aged_children = null;
    } else if (has_school_aged_children !== undefined) {
      if (![true, false, 'true', 'false', 1, 0, '1', '0'].includes(has_school_aged_children)) {
        return res.status(400).json({ success: false, message: 'Please answer whether your household has school-aged children.' });
      }
      updates.has_school_aged_children = has_school_aged_children === true
        || has_school_aged_children === 'true'
        || has_school_aged_children === 1
        || has_school_aged_children === '1';
    }

    if (barangay_id !== undefined && barangay_id !== null && barangay_id !== '') {
      const parsedBarangayId = Number(barangay_id);
      if (!Number.isInteger(parsedBarangayId) || !(await Barangay.findByPk(parsedBarangayId))) {
        return res.status(400).json({ success: false, message: 'Please select a valid barangay.' });
      }
      updates.barangay_id = parsedBarangayId;
    }

    await beneficiary.update(updates);

    res.json({ success: true, data: beneficiary });
  } catch (error) {
    next(error);
  }
});

// Beneficiary self-service contact information update (allowed at any status, unlike PUT /me)
router.put('/me/contact', authorize('beneficiary'), async (req, res, next) => {
  try {
    const beneficiary = await Beneficiary.findOne({ where: { user_id: req.user.id } });
    if (!beneficiary) {
      return res.status(404).json({ success: false, message: 'Beneficiary profile not found' });
    }
    const user = await User.findByPk(req.user.id);
    if (!user) {
      return res.status(404).json({ success: false, message: 'User account not found' });
    }

    const { contact_number, email, address, sitio, household_id_number } = req.body || {};
    const beneficiaryUpdates = {};
    const userUpdates = {};

    if (contact_number !== undefined) {
      const cleaned = String(contact_number || '').replace(/[\s-]/g, '');
      if (!cleaned) {
        return res.status(400).json({ success: false, message: 'Contact number is required.' });
      }
      if (!/^(09\d{9}|\+639\d{9}|639\d{9})$/.test(cleaned)) {
        return res.status(400).json({ success: false, message: 'Enter a valid Philippine mobile number (e.g. 09123456789).' });
      }
      const normalized = '0' + cleaned.replace(/^(\+?63)/, '').replace(/^0/, '');
      beneficiaryUpdates.contact_number = normalized;
      userUpdates.contact_number = normalized;
    }

    if (email !== undefined) {
      const cleanedEmail = String(email || '').trim().toLowerCase();
      if (cleanedEmail) {
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanedEmail)) {
          return res.status(400).json({ success: false, message: 'Enter a valid email address.' });
        }
        const emailTaken = await User.findOne({ where: { email: cleanedEmail, id: { [Op.ne]: user.id } } });
        if (emailTaken) {
          return res.status(409).json({ success: false, message: 'That email address is already used by another account.' });
        }
        userUpdates.email = cleanedEmail;
      } else {
        userUpdates.email = null;
      }
    }

    if (address !== undefined) {
      const cleanedAddress = String(address || '').trim();
      beneficiaryUpdates.address = cleanedAddress || null;
      userUpdates.address = cleanedAddress || null;
    }
    if (sitio !== undefined) {
      beneficiaryUpdates.sitio = String(sitio || '').trim() || null;
    }

    if (household_id_number !== undefined) {
      const cleanHh = String(household_id_number || '').trim();
      if (cleanHh) {
        if (cleanHh !== beneficiary.household_id_number && cleanHh !== beneficiary.beneficiary_id_code) {
          const existingHh = await Beneficiary.findOne({
            where: {
              [Op.or]: [
                { household_id_number: cleanHh },
                { beneficiary_id_code: cleanHh }
              ],
              id: { [Op.ne]: beneficiary.id }
            }
          });
          if (existingHh) {
            return res.status(409).json({
              success: false,
              message: `Ang Household Number na "${cleanHh}" ay nakarehistro na sa ibang benepisyaryo.`
            });
          }
        }
        beneficiaryUpdates.household_id_number = cleanHh;
        const is4Ps = String(beneficiary.category || '').toLowerCase().includes('4ps');
        if (is4Ps) {
          beneficiaryUpdates.beneficiary_id_code = cleanHh;
        }
      } else {
        beneficiaryUpdates.household_id_number = null;
      }
    }

    if (Object.keys(beneficiaryUpdates).length > 0) await beneficiary.update(beneficiaryUpdates);
    if (Object.keys(userUpdates).length > 0) await user.update(userUpdates);

    try {
      await AuditLog.create({
        user_id: req.user.id,
        action: `Beneficiary ${beneficiary.first_name} ${beneficiary.last_name} (${beneficiary.beneficiary_id_code || beneficiary.id}) updated own contact information (${Object.keys({ ...beneficiaryUpdates, ...userUpdates }).join(', ')}).`,
        module: 'Beneficiary Management',
      });
    } catch (auditErr) {
      console.warn('[PUT /me/contact] audit log skipped:', auditErr.message);
    }

    const fresh = await Beneficiary.findOne({
      where: { user_id: req.user.id },
      include: [{ model: Barangay, required: false }, { model: User, required: false }],
    });
    res.json({ success: true, message: 'Contact information updated.', data: fresh });
  } catch (error) {
    next(error);
  }
});

// Beneficiary self-service payout account registration/update
router.put('/me/payout-account', authorize('beneficiary'), async (req, res, next) => {
  try {
    const beneficiary = await Beneficiary.findOne({ where: { user_id: req.user.id }, include: [User, Barangay] });
    if (!beneficiary) {
      return res.status(404).json({ success: false, message: 'Beneficiary profile not found' });
    }

    const { payout_preference, payout_provider, payout_account_number, payout_account_name } = req.body;

    const benCat = String(beneficiary.category || '').toLowerCase();
    const isBen4Ps = benCat.includes('4ps') || benCat.includes('pantawid');

    if (!isBen4Ps && payout_preference === 'digital') {
      return res.status(403).json({
        success: false,
        message: 'Ang digital payout (E-Wallet / Bank Account) ay eksklusibo lamang para sa mga miyembro ng 4Ps. Ang mga Senior Citizen at PWD ay Cash OTC / RFID payout lamang.',
      });
    }

    if (payout_preference === 'cash_otc') {
      await beneficiary.update({
        payout_preference: 'cash_otc',
        payout_provider: null,
        payout_account_number: null,
        payout_account_name: null,
        account_verification_status: 'unverified',
        account_verified_at: null,
      });

      await AuditLog.create({
        user_id: req.user.id,
        action: `Beneficiary (${beneficiary.first_name} ${beneficiary.last_name}) set payout method to Cash OTC / Physical RFID`,
        module: 'Payout Settings'
      });

      return res.json({
        success: true,
        message: 'Payout method updated to Cash OTC / Physical RFID.',
        data: beneficiary
      });
    }

    // Digital payout validation
    if (!payout_provider || !payout_account_number) {
      return res.status(400).json({
        success: false,
        message: 'Mangyaring ilagay ang E-Wallet/Bank Provider at Account Number.'
      });
    }

    const cleanedNumber = String(payout_account_number).replace(/[\s-]/g, '').trim();
    const accountName = (payout_account_name && payout_account_name.trim()) 
      ? payout_account_name.trim() 
      : `${beneficiary.first_name} ${beneficiary.last_name}`;

    await beneficiary.update({
      payout_preference: 'digital',
      payout_provider: payout_provider.trim(),
      payout_account_number: cleanedNumber,
      payout_account_name: accountName,
      account_verification_status: 'unverified',
      account_verified_at: null,
    });

    await AuditLog.create({
      user_id: req.user.id,
      action: `Beneficiary (${beneficiary.first_name} ${beneficiary.last_name}) submitted digital payout account: ${payout_provider} (${cleanedNumber}) - Pending Admin Verification`,
      module: 'Payout Settings'
    });

    console.log(`[PAYOUT] Beneficiary ${beneficiary.id} submitted payout account (${payout_provider}: ${cleanedNumber}). Status: unverified`);

    // ── NOTIFY ADMIN FOR VERIFICATION & POPUP ──
    try {
      // Digital payout verification is handled by the DSWD admin only.
      const targetRoles = ['admin'];

      const adminUsers = await User.findAll({
        where: {
          role: { [Op.in]: targetRoles },
          status: 'active'
        },
        attributes: ['id', 'role', 'first_name', 'last_name']
      });

      const barangayName = beneficiary.Barangay?.barangay_name ? ` (Brgy. ${beneficiary.Barangay.barangay_name})` : '';
      const maskedNumber = cleanedNumber.length > 7
        ? cleanedNumber.replace(/(.{4})(.*)(.{3})/, '$1****$3')
        : cleanedNumber;

      const notifTitle = `Bagong Digital Payout Account: ${beneficiary.first_name} ${beneficiary.last_name}`;
      const notifMessage = `Si ${beneficiary.first_name} ${beneficiary.last_name}${barangayName} mula sa kategoryang ${beneficiary.category || 'General'} ay nag-rehistro ng bagong digital payout account:\n\n• Provider: ${payout_provider.trim()}\n• Account Number: ${maskedNumber}\n• Account Name: ${accountName}\n\nNakahain ito para sa inyong beripikasyon sa Beneficiary Records bago mag-disburse ng digital ayuda.`;

      const notifPromises = adminUsers.map(admin => {
        return Notification.create({
          user_id: admin.id,
          title: notifTitle,
          message: notifMessage,
          type: 'system',
          reference_id: beneficiary.id,
          reference_type: 'payout_verification',
          is_read: false
        });
      });

      await Promise.all(notifPromises);
      console.log(`[PAYOUT NOTIF] Created notifications for ${adminUsers.length} admin(s) (${targetRoles.join(', ')})`);
    } catch (notifErr) {
      console.error('[PAYOUT NOTIF ERROR] Failed to create admin notifications:', notifErr);
    }

    res.json({
      success: true,
      message: 'Matagumpay na naisumite ang iyong payout account! Maghihintay ito ng beripikasyon mula sa Admin.',
      data: beneficiary
    });
  } catch (error) {
    console.error('[PAYOUT ERROR]', error);
    next(error);
  }
});

// ── POST /me/extra-payout-accounts ── Add a secondary payout account
router.post('/me/extra-payout-accounts', authorize('beneficiary'), async (req, res, next) => {
  try {
    const beneficiary = await Beneficiary.findOne({ where: { user_id: req.user.id }, include: [User, Barangay] });
    if (!beneficiary) return res.status(404).json({ success: false, message: 'Beneficiary profile not found' });

    const benCat = String(beneficiary.category || '').toLowerCase();
    const isBen4Ps = benCat.includes('4ps') || benCat.includes('pantawid');
    if (!isBen4Ps) {
      return res.status(403).json({
        success: false,
        message: 'Ang digital payout accounts ay para lamang sa mga miyembro ng 4Ps. Ang mga Senior Citizen at PWD ay Cash OTC / RFID payout lamang.',
      });
    }

    const { provider, account_number, account_name } = req.body;
    if (!provider || !account_number) {
      return res.status(400).json({ success: false, message: 'Provider at Account Number ay kinakailangan.' });
    }

    const extras = Array.isArray(beneficiary.extra_payout_accounts) ? beneficiary.extra_payout_accounts : [];
    if (extras.length >= 3) {
      return res.status(400).json({ success: false, message: 'Maximum na 3 lamang ang maaaring extra payout accounts.' });
    }

    const cleanedNumber = String(account_number).replace(/[\s-]/g, '').trim();
    const accountName = (account_name && account_name.trim()) ? account_name.trim() : `${beneficiary.first_name} ${beneficiary.last_name}`;

    // Check for duplicate
    const isDuplicate = extras.some(e => e.provider === provider.trim() && e.account_number === cleanedNumber);
    if (isDuplicate) {
      return res.status(400).json({ success: false, message: 'Mayroon nang ganyang account na naka-rehistro.' });
    }

    const newAccount = {
      provider: provider.trim(),
      account_number: cleanedNumber,
      account_name: accountName,
      verification_status: 'unverified',
      added_at: new Date().toISOString(),
    };

    extras.push(newAccount);
    await beneficiary.update({ extra_payout_accounts: extras });

    // Notify admin
    try {
      // Secondary payout verification is also handled by the DSWD admin only.
      const targetRoles = ['admin'];
      const adminUsers = await User.findAll({ where: { role: { [Op.in]: targetRoles }, status: 'active' }, attributes: ['id'] });
      const barangayName = beneficiary.Barangay?.barangay_name ? ` (Brgy. ${beneficiary.Barangay.barangay_name})` : '';
      const maskedNum = cleanedNumber.length > 7 ? cleanedNumber.replace(/(.{4})(.*)(.{3})/, '$1****$3') : cleanedNumber;
      await Promise.all(adminUsers.map(admin => Notification.create({
        user_id: admin.id,
        title: `Bagong Secondary Payout Account: ${beneficiary.first_name} ${beneficiary.last_name}`,
        message: `Si ${beneficiary.first_name} ${beneficiary.last_name}${barangayName} ay nagdagdag ng pangalawang payout account:\n\n• Provider: ${provider.trim()}\n• Account Number: ${maskedNum}\n• Account Name: ${accountName}\n\nNakahain ito para sa inyong beripikasyon.`,
        type: 'system', reference_id: beneficiary.id, reference_type: 'payout_verification', is_read: false,
      })));
    } catch (notifErr) {
      console.error('[EXTRA PAYOUT NOTIF ERROR]', notifErr);
    }

    await AuditLog.create({
      user_id: req.user.id,
      action: `Beneficiary (${beneficiary.first_name} ${beneficiary.last_name}) added extra payout account: ${provider} (${cleanedNumber})`,
      module: 'Payout Settings'
    });

    res.json({ success: true, message: 'Naidagdag ang bagong payout account! Maghihintay ng beripikasyon ng Admin.', data: beneficiary });
  } catch (error) {
    console.error('[EXTRA PAYOUT ADD ERROR]', error);
    next(error);
  }
});

// ── DELETE /me/extra-payout-accounts/:index ── Remove a secondary payout account
router.delete('/me/extra-payout-accounts/:index', authorize('beneficiary'), async (req, res, next) => {
  try {
    const beneficiary = await Beneficiary.findOne({ where: { user_id: req.user.id } });
    if (!beneficiary) return res.status(404).json({ success: false, message: 'Beneficiary profile not found' });

    const idx = parseInt(req.params.index, 10);
    const extras = Array.isArray(beneficiary.extra_payout_accounts) ? [...beneficiary.extra_payout_accounts] : [];

    if (isNaN(idx) || idx < 0 || idx >= extras.length) {
      return res.status(400).json({ success: false, message: 'Invalid account index.' });
    }

    const removed = extras.splice(idx, 1)[0];
    await beneficiary.update({ extra_payout_accounts: extras.length > 0 ? extras : null });

    await AuditLog.create({
      user_id: req.user.id,
      action: `Beneficiary (${beneficiary.first_name} ${beneficiary.last_name}) removed extra payout account: ${removed?.provider} (${removed?.account_number})`,
      module: 'Payout Settings'
    });

    res.json({ success: true, message: 'Natanggal ang payout account.', data: beneficiary });
  } catch (error) {
    console.error('[EXTRA PAYOUT DELETE ERROR]', error);
    next(error);
  }
});

// Upload document file
router.post('/me/documents', authorize('beneficiary'), upload.single('document'), async (req, res, next) => {
  try {
    const beneficiary = await Beneficiary.findOne({ where: { user_id: req.user.id } });
    if (!beneficiary) {
      return res.status(404).json({ success: false, message: 'Beneficiary profile not found' });
    }
    if (beneficiary.status !== 'Pending Submission' && beneficiary.status !== 'Rejected') {
      return res.status(400).json({ success: false, message: 'Cannot upload files after submission' });
    }
    if (!req.file) {
      return res.status(400).json({ success: false, message: 'No file uploaded' });
    }

    const { document_type } = req.body;
    if (!document_type) {
      return res.status(400).json({ success: false, message: 'document_type is required' });
    }

    // Delete existing document of same type if it exists
    const existingDoc = await BeneficiaryDocument.findOne({
      where: { beneficiary_id: beneficiary.id, document_type }
    });
    if (existingDoc) {
      try {
        const fullPath = path.join(__dirname, '..', existingDoc.file_path);
        if (fs.existsSync(fullPath)) {
          fs.unlinkSync(fullPath);
        }
      } catch (e) {
        console.error('Error deleting file:', e);
      }
      await existingDoc.destroy();
    }

    const relativePath = `uploads/documents/${req.file.filename}`;
    const { saveUploadedFileToDb } = require('../utils/fileStorage');
    await saveUploadedFileToDb(`/${relativePath}`, req.file.path, req.file.mimetype);
    const doc = await BeneficiaryDocument.create({
      beneficiary_id: beneficiary.id,
      document_type,
      file_path: relativePath,
      file_name: req.file.originalname,
      file_size: req.file.size,
      mime_type: req.file.mimetype
    });

    res.status(201).json({ success: true, data: doc });
  } catch (error) {
    next(error);
  }
});

// Upload profile picture
router.post('/me/profile-picture', authorize('beneficiary'), upload.single('profile_picture'), async (req, res, next) => {
  try {
    const beneficiary = await Beneficiary.findOne({ where: { user_id: req.user.id } });
    if (!beneficiary) {
      return res.status(404).json({ success: false, message: 'Beneficiary profile not found' });
    }
    
    if (!req.file) {
      return res.status(400).json({ success: false, message: 'No file uploaded' });
    }

    // Delete old profile picture if exists
    if (beneficiary.profile_picture) {
      try {
        const fullPath = path.join(__dirname, '..', beneficiary.profile_picture);
        if (fs.existsSync(fullPath)) {
          fs.unlinkSync(fullPath);
        }
      } catch (e) {
        console.error('Error deleting old profile picture:', e);
      }
    }

    const relativePath = `uploads/documents/${req.file.filename}`;
    const { saveUploadedFileToDb } = require('../utils/fileStorage');
    const persisted = await saveUploadedFileToDb(`/${relativePath}`, req.file.path, req.file.mimetype);
    if (!persisted) {
      try { fs.unlinkSync(req.file.path); } catch (e) { /* ignore */ }
      return res.status(500).json({ success: false, message: 'Hindi na-save ang larawan sa server. Pakisubukan muli.' });
    }

    const oldPicture = beneficiary.profile_picture;
    await beneficiary.update({ profile_picture: relativePath });

    if (oldPicture && oldPicture !== relativePath) {
      try {
        const { sequelize } = require('../db');
        const normalizedOld = `/${String(oldPicture).replace(/\\/g, '/').replace(/^\/+/, '')}`;
        await sequelize.query('DELETE FROM uploaded_files WHERE file_path = :p', { replacements: { p: normalizedOld } });
      } catch (e) {
        console.warn('Could not remove old profile picture from DB storage:', e.message);
      }
    }

    res.json({
      success: true,
      message: 'Profile picture updated',
      data: { profile_picture: relativePath, profile_photo: relativePath },
    });
  } catch (error) {
    next(error);
  }
});

// Delete uploaded document file
router.delete('/me/documents/:docId', authorize('beneficiary'), async (req, res, next) => {
  try {
    const beneficiary = await Beneficiary.findOne({ where: { user_id: req.user.id } });
    if (!beneficiary) {
      return res.status(404).json({ success: false, message: 'Beneficiary profile not found' });
    }
    if (beneficiary.status !== 'Pending Submission' && beneficiary.status !== 'Rejected') {
      return res.status(400).json({ success: false, message: 'Cannot delete files after submission' });
    }

    const doc = await BeneficiaryDocument.findOne({
      where: { id: req.params.docId, beneficiary_id: beneficiary.id }
    });
    if (!doc) {
      return res.status(404).json({ success: false, message: 'Document not found' });
    }

    try {
      const fullPath = path.join(__dirname, '..', doc.file_path);
      if (fs.existsSync(fullPath)) {
        fs.unlinkSync(fullPath);
      }
    } catch (e) {
      console.error('Error unlinking file:', e);
    }

    await doc.destroy();
    res.json({ success: true, message: 'Document deleted successfully' });
  } catch (error) {
    next(error);
  }
});

// Submit Application: updates status to Pending Review
router.post('/me/submit', authorize('beneficiary'), async (req, res, next) => {
  try {
    if (req.user.status === 'inactive') {
      return res.status(403).json({ success: false, message: 'Your account is currently inactive. Please proceed to the admin to comply or reactivate your account.' });
    }
    const beneficiary = await Beneficiary.findOne({
      where: { user_id: req.user.id },
      include: [{ model: BeneficiaryDocument, as: 'Documents' }]
    });
    if (!beneficiary) {
      return res.status(404).json({ success: false, message: 'Beneficiary profile not found' });
    }
    if (beneficiary.status !== 'Pending Submission' && beneficiary.status !== 'Rejected') {
      return res.status(400).json({ success: false, message: 'Application is already submitted' });
    }

    const { has_school_aged_children } = req.body;
    const category = String(beneficiary.category || '').toLowerCase();
    if (!category) {
      return res.status(400).json({ success: false, message: 'Please select a valid category first.' });
    }

    const isFourPs = category.includes('4ps') || category.includes('pantawid');
    const submittedSchoolChildrenValue = has_school_aged_children === undefined
      ? beneficiary.has_school_aged_children
      : has_school_aged_children;
    const hasSchoolChildrenAnswer = [true, false, 1, 0, '1', '0', 'true', 'false'].includes(submittedSchoolChildrenValue);
    if (isFourPs && !hasSchoolChildrenAnswer) {
      return res.status(400).json({
        success: false,
        message: 'Please indicate whether your household has school-aged children before submitting.'
      });
    }
    const hasSchoolAgedChildren = submittedSchoolChildrenValue === true
      || submittedSchoolChildrenValue === 1
      || submittedSchoolChildrenValue === '1'
      || submittedSchoolChildrenValue === 'true';
    const requiredDocumentTypes = ['Valid Government ID / National ID'];
    if (isFourPs) {
      requiredDocumentTypes.push('Barangay Certificate of Residency or Indigency');
      if (hasSchoolAgedChildren) {
        requiredDocumentTypes.push('Certificate of Enrollment');
      }
    } else if (category.includes('senior')) {
      requiredDocumentTypes.push('Social Pension Application Form');
    } else if (category.includes('pwd') || category.includes('disabilit')) {
      requiredDocumentTypes.push('Medical Certificate', 'PWD Application Form');
    } else {
      return res.status(400).json({ success: false, message: 'Please select a valid category first.' });
    }

    const uploadedDocumentTypes = new Set((beneficiary.Documents || []).map((document) =>
      String(document.document_type || '').trim().toLowerCase().replace(/\s+/g, ' ')
    ));
    const validIdAliases = [
      'Valid Government ID / National ID',
      'Valid Government ID/National ID',
      'Valid ID',
      'National ID',
      'Valid Government ID',
      'National ID Card',
    ].map((documentType) => documentType.toLowerCase());
    const missingDocumentTypes = requiredDocumentTypes.filter((documentType) => {
      if (documentType === 'Valid Government ID / National ID') {
        return !validIdAliases.some((alias) => uploadedDocumentTypes.has(alias));
      }
      return !uploadedDocumentTypes.has(documentType.toLowerCase());
    });
    if (missingDocumentTypes.length > 0) {
      return res.status(400).json({
        success: false,
        message: `Upload all required documents before submitting: ${missingDocumentTypes.join(', ')}.`,
        missing_documents: missingDocumentTypes,
      });
    }

    // Double check duplicate checks during submission - optional
    // Allow submission even if there are duplicates; staff will handle during review

    // Set status to 'Pending Review'
    await beneficiary.update({
      status: 'Pending Review',
      rejection_reason: null,
      missing_documents: null,
      ...(isFourPs ? { has_school_aged_children: hasSchoolAgedChildren } : {})
    });

    // Notify beneficiary
    await SMSNotification.create({
      beneficiary_id: beneficiary.id,
      message: `Your application has been successfully submitted and is pending review.`,
      status: 'sent',
      sent_at: new Date()
    });

    res.json({ success: true, message: 'Application submitted successfully', data: beneficiary });
  } catch (error) {
    next(error);
  }
});

// Identify an approved beneficiary from an RFID card, QR pass, or beneficiary ID.
// The lookup intentionally stays within the signed-in office's beneficiary sector.
router.post('/scanner-lookup', async (req, res, next) => {
  try {
    const role = req.user?.role;
    if (!['admin', 'senior_citizen_admin', 'pwd_admin'].includes(role)) {
      return res.status(403).json({ success: false, message: 'This beneficiary scanner is not available for your account.' });
    }

    const code = String(req.body?.code || '').trim();
    if (!code) {
      return res.status(400).json({ success: false, message: 'I-tap o ilagay muna ang RFID, QR pass, o beneficiary ID.' });
    }

    const qrToken = Beneficiary.parseQrInput ? Beneficiary.parseQrInput(code) : null;
    const identifierWhere = {
      [Op.or]: [
        { RFID_number: code },
        { beneficiary_id_code: code },
        { household_id_number: code },
        { qr_token: code },
        ...(qrToken ? [{ qr_token: qrToken }] : []),
      ],
    };

    let categoryWhere;
    if (role === 'admin') {
      categoryWhere = {
        [Op.or]: [
          { category: { [Op.like]: '%4Ps%' } },
          { category: { [Op.like]: '%Pantawid%' } },
        ],
      };
    } else if (role === 'senior_citizen_admin') {
      categoryWhere = { category: { [Op.like]: '%Senior%' } };
    } else {
      categoryWhere = {
        [Op.or]: [
          { category: { [Op.like]: '%PWD%' } },
          { category: { [Op.like]: '%Disabilit%' } },
        ],
      };
    }

    const beneficiary = await Beneficiary.findOne({
      where: {
        status: 'Approved',
        [Op.and]: [identifierWhere, categoryWhere],
      },
      include: [{ model: Barangay, attributes: ['id', 'barangay_name', 'barangay_code'] }],
    });

    if (!beneficiary) {
      return res.status(404).json({
        success: false,
        message: 'Walang approved beneficiary na tumutugma sa RFID / QR / ID sa saklaw ng iyong opisina.',
      });
    }

    const roleScopedBeneficiary = serializeBeneficiaryForRole(beneficiary, role);
    return res.json({
      success: true,
      data: {
        id: roleScopedBeneficiary.id,
        first_name: roleScopedBeneficiary.first_name,
        middle_name: roleScopedBeneficiary.middle_name,
        last_name: roleScopedBeneficiary.last_name,
        sex: roleScopedBeneficiary.sex,
        birthdate: roleScopedBeneficiary.birthdate,
        civil_status: roleScopedBeneficiary.civil_status,
        category: roleScopedBeneficiary.category,
        type_of_disability: roleScopedBeneficiary.type_of_disability,
        specific_disability: roleScopedBeneficiary.specific_disability,
        disability_cause: roleScopedBeneficiary.disability_cause,
        address: roleScopedBeneficiary.address,
        Barangay: roleScopedBeneficiary.Barangay,
        ip_classification: roleScopedBeneficiary.ip_classification,
        RFID_number: roleScopedBeneficiary.RFID_number,
        contact_number: roleScopedBeneficiary.contact_number,
        profile_picture: roleScopedBeneficiary.profile_picture,
        status: roleScopedBeneficiary.status,
        beneficiary_id_code: roleScopedBeneficiary.beneficiary_id_code,
        household_id_number: roleScopedBeneficiary.household_id_number,
      },
    });
  } catch (error) {
    next(error);
  }
});

// Get single application details
router.get('/:id', authorize('admin', 'staff', 'barangay', 'beneficiary', 'mswdo_admin', 'mswdo_staff', 'senior_citizen_admin', 'senior_citizen_staff', 'pwd_admin', 'pwd_staff'), async (req, res, next) => {
  try {
    const beneficiary = await Beneficiary.findByPk(req.params.id, {
      include: [Barangay, User, { model: BeneficiaryDocument, as: 'Documents' }]
    });

    if (!beneficiary) {
      return res.status(404).json({ success: false, message: 'Beneficiary not found' });
    }

    if (rejectNon4PsBeneficiaryForDswdStaff(req, res, beneficiary)) return;
    if (rejectOutOfSectorBeneficiaryForStaff(req, res, beneficiary)) return;

    if (isBarangayRestricted(req.user, beneficiary.barangay_id)) {
      return res.status(403).json({ success: false, message: 'Forbidden: You only have access to beneficiaries within your assigned barangay.' });
    }

    // Sector Admin scope: Senior / PWD / MSWDO
    if (isSeniorRole(req.user.role) && !isMswdoCategory(beneficiary.category, req.user.role)) {
      return res.status(403).json({ success: false, message: 'Senior Citizen Admin / Staff access restricted to Senior Citizens beneficiaries.' });
    }
    if (isPwdRole(req.user.role) && !isMswdoCategory(beneficiary.category, req.user.role)) {
      return res.status(403).json({ success: false, message: 'PWD Admin / Staff access restricted to PWD beneficiaries.' });
    }
    if (['mswdo_admin', 'mswdo_staff'].includes(req.user.role) && !isMswdoCategory(beneficiary.category, 'mswdo_admin')) {
      return res.status(403).json({ success: false, message: 'MSWDO access restricted to municipal roster (Senior Citizens, PWD, and 4Ps).' });
    }

    const patch = fillBeneficiaryDummyDetails(beneficiary);
    if (Object.keys(patch).length > 0) {
      try {
        await beneficiary.update(patch);
        Object.assign(beneficiary, patch);
        if (patch.contact_number && beneficiary.User && (!beneficiary.User.phone_number || !beneficiary.User.phone_number.trim())) {
          await beneficiary.User.update({ phone_number: patch.contact_number });
          beneficiary.User.phone_number = patch.contact_number;
        }
      } catch (patchErr) {
        // ignore
      }
    }

    res.json({ success: true, data: serializeBeneficiaryForRole(beneficiary, req.user.role) });
  } catch (error) {
    next(error);
  }
});

// ── GET /:id/attendance ── Beneficiary Meeting Attendance History & Summary Stats (Admin / Staff)
router.get('/:id/attendance', authorize('admin', 'staff', 'barangay', 'mswdo_admin', 'mswdo_staff', 'senior_citizen_admin', 'senior_citizen_staff', 'pwd_admin', 'pwd_staff'), async (req, res, next) => {
  try {
    const beneficiary = await Beneficiary.findByPk(req.params.id, {
      include: [
        { model: Barangay, attributes: ['id', 'barangay_name'] },
        { model: User, attributes: ['id', 'first_name', 'last_name', 'email', 'contact_number'] },
      ],
    });

    if (!beneficiary) {
      return res.status(404).json({ success: false, message: 'Beneficiary not found' });
    }

    if (rejectNon4PsBeneficiaryForDswdStaff(req, res, beneficiary)) return;
    if (rejectOutOfSectorBeneficiaryForStaff(req, res, beneficiary)) return;

    if (isBarangayRestricted(req.user, beneficiary.barangay_id)) {
      return res.status(403).json({ success: false, message: 'Forbidden: You only have access to beneficiaries within your assigned barangay.' });
    }

    // Sector scoping check
    if (isSeniorRole(req.user.role) && !isMswdoCategory(beneficiary.category, req.user.role)) {
      return res.status(403).json({ success: false, message: 'Senior Citizen Admin / Staff access restricted to Senior Citizens beneficiaries.' });
    }
    if (isPwdRole(req.user.role) && !isMswdoCategory(beneficiary.category, req.user.role)) {
      return res.status(403).json({ success: false, message: 'PWD Admin / Staff access restricted to PWD beneficiaries.' });
    }

    // User role groups for scoped attendance
    const seniorUsers = await User.findAll({ where: { role: { [Op.in]: ['senior_citizen_admin', 'senior_citizen_staff'] } }, attributes: ['id'] });
    const seniorUserIds = seniorUsers.map(u => u.id);

    const pwdUsers = await User.findAll({ where: { role: { [Op.in]: ['pwd_admin', 'pwd_staff'] } }, attributes: ['id'] });
    const pwdUserIds = pwdUsers.map(u => u.id);

    const mswdoUsers = await User.findAll({ where: { role: { [Op.in]: ['mswdo_admin', 'senior_citizen_admin', 'pwd_admin', 'mswdo_staff', 'senior_citizen_staff', 'pwd_staff'] } }, attributes: ['id'] });
    const mswdoUserIds = mswdoUsers.map(u => u.id);

    const isSenior = isSeniorRole(req.user.role);
    const isPwd = isPwdRole(req.user.role);
    const isMswdo = isMswdoRole(req.user.role);

    // Auto-link any published or completed announcements targeting this beneficiary
    const announcementWhere = { status: { [Op.in]: ['published', 'completed'] } };
    if (isSenior) {
      // Senior Admin / Staff sees ONLY announcements created by Senior Admin / Staff
      announcementWhere.created_by_user_id = { [Op.in]: seniorUserIds.length ? seniorUserIds : [-1] };
    } else if (isPwd) {
      // PWD Admin / Staff sees ONLY announcements created by PWD Admin / Staff
      announcementWhere.created_by_user_id = { [Op.in]: pwdUserIds.length ? pwdUserIds : [-1] };
    } else if (req.user.role === 'mswdo_staff') {
      // MSWDO staff only see municipal office announcements, never DSWD 4Ps attendance.
      announcementWhere.created_by_user_id = { [Op.in]: mswdoUserIds.length ? mswdoUserIds : [-1] };
    } else if (['staff', 'barangay'].includes(req.user.role)) {
      announcementWhere.created_by_user_id = { [Op.notIn]: mswdoUserIds.length ? mswdoUserIds : [-1] };
    }
    const publishedAnnouncements = await Announcement.findAll({
      where: announcementWhere,
    });

    const benCategory = (beneficiary.category || '').toLowerCase();

    const normalizeSitio = (val) =>
      String(val || '')
        .trim()
        .toLowerCase()
        .replace(/^(sitio|purok|brgy\.?|barangay)\s+/i, '')
        .replace(/\s+/g, ' ')
        .trim();

    const matchesAnnouncementSitios = (targetSitiosInput) => {
      if (!targetSitiosInput) return true;
      let sitios = [];
      if (typeof targetSitiosInput === 'string') {
        try { sitios = JSON.parse(targetSitiosInput); } catch (e) { sitios = [targetSitiosInput]; }
      } else if (Array.isArray(targetSitiosInput)) {
        sitios = targetSitiosInput;
      }
      sitios = (Array.isArray(sitios) ? sitios : [sitios])
        .map((s) => String(s || '').trim())
        .filter(Boolean);
      if (sitios.length === 0) return true;

      const benSitioRaw = String(beneficiary?.sitio || '').trim().toLowerCase();
      if (!benSitioRaw) return false;
      const benSitioNorm = normalizeSitio(benSitioRaw);

      return sitios.some((target) => {
        const tRaw = String(target || '').trim().toLowerCase();
        const tNorm = normalizeSitio(tRaw);
        return benSitioRaw === tRaw || (benSitioNorm && tNorm && benSitioNorm === tNorm);
      });
    };

    for (const ann of publishedAnnouncements) {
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

      const matchesSitio = matchesAnnouncementSitios(ann.target_sitios);

      if (matchesBarangay && matchesCategory && matchesSitio) {
        await AnnouncementRecipient.findOrCreate({
          where: {
            announcement_id: ann.id,
            beneficiary_id: beneficiary.id,
          },
          defaults: {
            announcement_id: ann.id,
            beneficiary_id: beneficiary.id,
            user_id: beneficiary.user_id,
            is_read: false,
            attendance_status: 'Pending',
            notification_sent: true,
          },
        });
      }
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
              attributes: ['id', 'first_name', 'last_name', 'email', 'role'],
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

    const records = [];
    for (const r of recipientLinks) {
      if (!r.Announcement || !['published', 'completed'].includes(r.Announcement.status)) continue;

      // Attendance scoping:
      // Senior Citizen Admin / Staff: ONLY announcements created by Senior Admin / Staff
      if (isSenior) {
        const isSeniorCreated = (r.Announcement.created_by_user_id && seniorUserIds.includes(r.Announcement.created_by_user_id)) ||
                                ['senior_citizen_admin', 'senior_citizen_staff'].includes(r.Announcement.CreatedBy?.role);
        if (!isSeniorCreated) {
          continue;
        }
      }
      // PWD Admin / Staff: ONLY announcements created by PWD Admin / Staff
      else if (isPwd) {
        const isPwdCreated = (r.Announcement.created_by_user_id && pwdUserIds.includes(r.Announcement.created_by_user_id)) ||
                             ['pwd_admin', 'pwd_staff'].includes(r.Announcement.CreatedBy?.role);
        if (!isPwdCreated) {
          continue;
        }
      }
      // MSWDO staff only see attendance from MSWDO announcements.
      else if (req.user.role === 'mswdo_staff' && !mswdoUserIds.includes(r.Announcement.created_by_user_id)) {
        continue;
      }
      // DSWD Staff can ONLY see attendance for announcements created by DSWD (MSWDO Admin & DSWD Admin see all)
      else if (['staff', 'barangay'].includes(req.user.role) && mswdoUserIds.includes(r.Announcement.created_by_user_id)) {
        continue;
      }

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

      const matchesSitio = matchesAnnouncementSitios(r.Announcement.target_sitios);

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

// ── GET /:id/distributions ── Beneficiary Claimed Distributions History & Stats
router.get('/:id/distributions', authorize('admin', 'staff', 'barangay', 'mswdo_admin', 'mswdo_staff', 'senior_citizen_admin', 'senior_citizen_staff', 'pwd_admin', 'pwd_staff', 'beneficiary'), async (req, res, next) => {
  try {
    const beneficiary = await Beneficiary.findByPk(req.params.id, {
      include: [
        { model: Barangay, attributes: ['id', 'barangay_name'] },
        { model: User, attributes: ['id', 'first_name', 'last_name', 'email'] },
      ],
    });

    if (!beneficiary) {
      return res.status(404).json({ success: false, message: 'Beneficiary not found' });
    }

    if (rejectNon4PsBeneficiaryForDswdStaff(req, res, beneficiary)) return;
    if (rejectOutOfSectorBeneficiaryForStaff(req, res, beneficiary)) return;

    // Scoping check for beneficiary role
    if (req.user.role === 'beneficiary') {
      const ownBen = await Beneficiary.findOne({ where: { user_id: req.user.id } });
      if (!ownBen || ownBen.id !== beneficiary.id) {
        return res.status(403).json({ success: false, message: 'Unauthorized: You can only view your own distribution records.' });
      }
    }

    if (isBarangayRestricted(req.user, beneficiary.barangay_id)) {
      return res.status(403).json({ success: false, message: 'Forbidden: You only have access to beneficiaries within your assigned barangay.' });
    }

    // Sector scoping check
    if (isSeniorRole(req.user.role) && !isMswdoCategory(beneficiary.category, req.user.role)) {
      return res.status(403).json({ success: false, message: 'Senior Citizen Admin / Staff access restricted to Senior Citizens beneficiaries.' });
    }
    if (isPwdRole(req.user.role) && !isMswdoCategory(beneficiary.category, req.user.role)) {
      return res.status(403).json({ success: false, message: 'PWD Admin / Staff access restricted to PWD beneficiaries.' });
    }

    const seniorUsers = await User.findAll({ where: { role: { [Op.in]: ['senior_citizen_admin', 'senior_citizen_staff'] } }, attributes: ['id'] });
    const seniorUserIds = seniorUsers.map(u => u.id);

    const pwdUsers = await User.findAll({ where: { role: { [Op.in]: ['pwd_admin', 'pwd_staff'] } }, attributes: ['id'] });
    const pwdUserIds = pwdUsers.map(u => u.id);

    const isSenior = isSeniorRole(req.user.role);
    const isPwd = isPwdRole(req.user.role);
    const isMswdo = isMswdoRole(req.user.role);

    // Agency-level & Sector scoping:
    // Senior Admin / Staff ONLY accesses distributions created under Senior Admin / Staff
    // PWD Admin / Staff ONLY accesses distributions created under PWD Admin / Staff
    // MSWDO Admin / Staff and DSWD Admin can access distributions for any beneficiary they inspect
    const eventWhere = {};
    if (isSenior) {
      eventWhere.agency = 'MSWDO';
      eventWhere.created_by = { [Op.in]: seniorUserIds.length ? seniorUserIds : [-1] };
    } else if (isPwd) {
      eventWhere.agency = 'MSWDO';
      eventWhere.created_by = { [Op.in]: pwdUserIds.length ? pwdUserIds : [-1] };
    } else if (req.user.role === 'mswdo_staff') {
      eventWhere.agency = 'MSWDO';
    } else if (['staff', 'barangay'].includes(req.user.role)) {
      eventWhere.agency = 'DSWD';
    }

    const transactions = await DistributionTransaction.findAll({
      where: { beneficiary_id: beneficiary.id },
      include: [
        {
          model: DistributionEvent,
          as: 'Event',
          where: Object.keys(eventWhere).length > 0 ? eventWhere : undefined,
          required: Object.keys(eventWhere).length > 0,
          include: [
            {
              model: BenefitProgram,
              as: 'Program',
              attributes: ['id', 'name', 'code', 'benefit_type', 'agency'],
            },
            {
              model: Barangay,
              attributes: ['id', 'barangay_name'],
            },
            {
              model: User,
              as: 'CreatedBy',
              attributes: ['id', 'first_name', 'last_name', 'email', 'role'],
            },
          ],
        },
        {
          model: User,
          as: 'ReleasedByStaff',
          attributes: ['id', 'first_name', 'last_name', 'role'],
        },
      ],
      order: [['created_at', 'DESC']],
    });

    let filteredTransactions = transactions;
    if (isSenior) {
      filteredTransactions = transactions.filter((t) => {
        const e = t.Event;
        if (!e) return false;
        const isSeniorCreator = ['senior_citizen_admin', 'senior_citizen_staff'].includes(e.CreatedBy?.role) ||
                                (e.created_by && seniorUserIds.includes(e.created_by));
        return isSeniorCreator;
      });
    } else if (isPwd) {
      filteredTransactions = transactions.filter((t) => {
        const e = t.Event;
        if (!e) return false;
        const isPwdCreator = ['pwd_admin', 'pwd_staff'].includes(e.CreatedBy?.role) ||
                             (e.created_by && pwdUserIds.includes(e.created_by));
        return isPwdCreator;
      });
    }

    const releasedList = filteredTransactions.filter((t) => t.status === 'released');
    const pendingList = filteredTransactions.filter((t) => t.status === 'pending');
    const totalAmountClaimed = releasedList.reduce((sum, t) => sum + parseFloat(t.amount || 0) + parseFloat(t.retro_amount || 0), 0);
    const totalAmountPending = pendingList.reduce((sum, t) => sum + parseFloat(t.amount || 0) + parseFloat(t.retro_amount || 0), 0);

    const stats = {
      total_claims: filteredTransactions.length,
      released_count: releasedList.length,
      pending_count: pendingList.length,
      failed_count: filteredTransactions.filter((t) => t.status === 'failed' || t.status === 'cancelled').length,
      total_amount_claimed: totalAmountClaimed,
      total_amount_pending: totalAmountPending,
      last_claim_date: releasedList[0]?.released_at || releasedList[0]?.created_at || null,
    };

    res.json({
      success: true,
      data: {
        transactions: filteredTransactions,
        stats,
      },
    });
  } catch (error) {
    next(error);
  }
});

// ── GET /:id/enrollments ── Beneficiary Enrolled Programs & Stats
router.get('/:id/enrollments', authorize('admin', 'staff', 'barangay', 'mswdo_admin', 'mswdo_staff', 'senior_citizen_admin', 'senior_citizen_staff', 'pwd_admin', 'pwd_staff', 'beneficiary'), async (req, res, next) => {
  try {
    const beneficiary = await Beneficiary.findByPk(req.params.id, {
      include: [
        { model: Barangay, attributes: ['id', 'barangay_name'] },
        { model: User, attributes: ['id', 'first_name', 'last_name', 'email'] },
      ],
    });

    if (!beneficiary) {
      return res.status(404).json({ success: false, message: 'Beneficiary not found' });
    }

    if (rejectNon4PsBeneficiaryForDswdStaff(req, res, beneficiary)) return;
    if (rejectOutOfSectorBeneficiaryForStaff(req, res, beneficiary)) return;

    // Scoping check for beneficiary role
    if (req.user.role === 'beneficiary') {
      const ownBen = await Beneficiary.findOne({ where: { user_id: req.user.id } });
      if (!ownBen || ownBen.id !== beneficiary.id) {
        return res.status(403).json({ success: false, message: 'Unauthorized: You can only view your own enrollment records.' });
      }
    }

    if (isBarangayRestricted(req.user, beneficiary.barangay_id)) {
      return res.status(403).json({ success: false, message: 'Forbidden: You only have access to beneficiaries within your assigned barangay.' });
    }

    // Sector scoping check
    if (isSeniorRole(req.user.role) && !isMswdoCategory(beneficiary.category, req.user.role)) {
      return res.status(403).json({ success: false, message: 'Senior Citizen Admin / Staff access restricted to Senior Citizens beneficiaries.' });
    }
    if (isPwdRole(req.user.role) && !isMswdoCategory(beneficiary.category, req.user.role)) {
      return res.status(403).json({ success: false, message: 'PWD Admin / Staff access restricted to PWD beneficiaries.' });
    }

    // Agency-level scoping:
    // MSWDO Admin & DSWD Admin see all enrolled programs of the beneficiary
    const programWhere = {};
    if (isSeniorRole(req.user.role) || isPwdRole(req.user.role) || req.user.role === 'mswdo_staff') {
      programWhere.agency = 'MSWDO';
    } else if (['staff', 'barangay'].includes(req.user.role)) {
      programWhere.agency = 'DSWD';
    }

    const enrollments = await Enrollment.findAll({
      where: { beneficiary_id: beneficiary.id },
      include: [
        {
          model: BenefitProgram,
          where: Object.keys(programWhere).length > 0 ? programWhere : undefined,
          required: Object.keys(programWhere).length > 0,
          include: [
            {
              model: Barangay,
              attributes: ['id', 'barangay_name'],
            },
          ],
        },
      ],
      order: [['enrollment_date', 'DESC'], ['created_at', 'DESC']],
    });

    const activeList = enrollments.filter((e) => e.status === 'active');
    const completedList = enrollments.filter((e) => e.status === 'completed');
    const pendingList = enrollments.filter((e) => e.status === 'pending');

    const stats = {
      total_enrolled: enrollments.length,
      active_count: activeList.length,
      completed_count: completedList.length,
      pending_count: pendingList.length,
      cancelled_count: enrollments.filter((e) => e.status === 'cancelled').length,
    };

    res.json({
      success: true,
      data: {
        enrollments,
        stats,
      },
    });
  } catch (error) {
    next(error);
  }
});

// Update application status to Under Review — strictly by category admin
router.put('/applications/:id/review', authorize('admin', 'staff', 'barangay', 'senior_citizen_admin', 'senior_citizen_staff', 'pwd_admin', 'pwd_staff'), async (req, res, next) => {
  try {
    const beneficiary = await Beneficiary.findByPk(req.params.id);
    if (!beneficiary) {
      return res.status(404).json({ success: false, message: 'Application not found' });
    }
    if (isBarangayRestricted(req.user, beneficiary.barangay_id)) {
      return res.status(403).json({ success: false, message: 'Forbidden: You can only review applications from your assigned barangay.' });
    }
    const cat = String(beneficiary.category || '').toLowerCase();
    const is4Ps = cat.includes('4ps') || cat.includes('pantawid');
    const isSenior = cat.includes('senior');
    const isPwd = cat.includes('pwd') || cat.includes('disabilit');

    if (['senior_citizen_admin', 'senior_citizen_staff'].includes(req.user.role) && !isSenior) {
      return res.status(403).json({ success: false, message: 'Senior Citizen Admin (OSCA) can only review Senior Citizens applications.' });
    }
    if (['pwd_admin', 'pwd_staff'].includes(req.user.role) && !isPwd) {
      return res.status(403).json({ success: false, message: 'PWD Admin (PDAO) can only review Persons with Disabilities (PWD) applications.' });
    }
    if (['admin', 'staff', 'barangay'].includes(req.user.role) && !is4Ps) {
      return res.status(403).json({ success: false, message: 'DSWD Admin/Staff can only review 4Ps applications.' });
    }

    if (beneficiary.status === 'Pending Review') {
      await beneficiary.update({ status: 'Under Review' });

      // Log action to audit trail
      await AuditLog.create({
        user_id: req.user.id,
        action: `Updated status of application (Beneficiary: ${beneficiary.first_name} ${beneficiary.last_name}) to Under Review`,
        module: 'Beneficiary Review'
      });

      // Notify beneficiary
      await SMSNotification.create({
        beneficiary_id: beneficiary.id,
        message: `Your application status has been updated to Under Review.`,
        status: 'sent',
        sent_at: new Date()
      });
    }
    res.json({ success: true, data: beneficiary });
  } catch (error) {
    next(error);
  }
});

// Approve application — strictly by category admin: DSWD Admin/Staff (4Ps), Senior Admin/Staff (Senior), PWD Admin/Staff (PWD)
router.post('/applications/:id/approve', authorize('admin', 'staff', 'barangay', 'senior_citizen_admin', 'senior_citizen_staff', 'pwd_admin', 'pwd_staff'), async (req, res, next) => {
  try {
    const beneficiary = await Beneficiary.findByPk(req.params.id);
    if (!beneficiary) {
      return res.status(404).json({ success: false, message: 'Application not found' });
    }
    if (isBarangayRestricted(req.user, beneficiary.barangay_id)) {
      return res.status(403).json({ success: false, message: 'Forbidden: You can only approve applications from your assigned barangay.' });
    }

    const cat = String(beneficiary.category || '').toLowerCase();
    const is4Ps = cat.includes('4ps') || cat.includes('pantawid');
    const isSenior = cat.includes('senior');
    const isPwd = cat.includes('pwd') || cat.includes('disabilit');

    if (['senior_citizen_admin', 'senior_citizen_staff'].includes(req.user.role) && !isSenior) {
      return res.status(403).json({ success: false, message: 'Senior Citizen (OSCA) staff/admin can only approve Senior Citizens (Social Pension) applications.' });
    }
    if (['pwd_admin', 'pwd_staff'].includes(req.user.role) && !isPwd) {
      return res.status(403).json({ success: false, message: 'PWD (PDAO) staff/admin can only approve Persons with Disabilities (PWD) applications.' });
    }
    if (['admin', 'staff', 'barangay'].includes(req.user.role) && !is4Ps) {
      return res.status(403).json({
        success: false,
        message: 'DSWD Admin/Staff can only approve 4Ps applications.'
      });
    }

    // Make retries safe when the approval update succeeded but a later side effect failed.
    if (beneficiary.status === 'Approved' && beneficiary.beneficiary_id_code) {
      return res.json({
        success: true,
        message: 'Application is already approved.',
        data: beneficiary,
      });
    }

    let customId;
    const currentYear = new Date().getFullYear();
    if (is4Ps) {
      // For 4Ps beneficiaries, their beneficiary number is their Household Number
      customId = beneficiary.household_id_number || beneficiary.beneficiary_id_code || req.body?.household_id_number;
      if (customId) {
        const existingCode = await Beneficiary.findOne({
          where: {
            [Op.and]: [
              {
                [Op.or]: [
                  { beneficiary_id_code: customId },
                  { household_id_number: customId },
                ],
              },
              { id: { [Op.ne]: beneficiary.id } },
            ],
          },
          attributes: ['id'],
        });
        if (existingCode) customId = null;
      }
      if (!customId) customId = await getNextBeneficiaryIdCode('4PS', currentYear, true);
    } else {
      // For Senior and PWD beneficiaries, use standard Beneficiary Number (BEN-YYYY-XXXX)
      customId = await getNextBeneficiaryIdCode('BEN', currentYear);
    }

    const qrToken = beneficiary.qr_token || (Beneficiary.generateQrToken ? Beneficiary.generateQrToken() : require('crypto').randomBytes(16).toString('hex').toUpperCase());
    const approvalUpdates = {
      status: 'Approved',
      beneficiary_id_code: customId,
      household_id_number: is4Ps ? customId : null,
      approval_date: new Date(),
      approved_at: beneficiary.status === 'Approved' ? beneficiary.approved_at : new Date(),
      approving_staff_id: req.user.id,
      rejection_reason: null,
      missing_documents: null,
      national_id_number: beneficiary.national_id_number?.trim() || null,
      psa_birth_cert_number: beneficiary.psa_birth_cert_number?.trim() || null,
      qr_token: qrToken,
      qr_generated_at: beneficiary.qr_generated_at || new Date(),
    };
    let saved = false;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        await beneficiary.update(approvalUpdates);
        saved = true;
        break;
      } catch (error) {
        const uniqueFields = [
          ...Object.keys(error.fields || {}),
          ...(error.errors || []).map((item) => item.path),
        ].map((field) => String(field || '').toLowerCase());
        const idConflict = error.name === 'SequelizeUniqueConstraintError'
          && uniqueFields.some((field) => field.includes('beneficiary_id_code') || field.includes('household_id_number'));
        if (!idConflict || attempt === 3) throw error;

        customId = await getNextBeneficiaryIdCode(is4Ps ? '4PS' : 'BEN', currentYear, is4Ps);
        approvalUpdates.beneficiary_id_code = customId;
        approvalUpdates.household_id_number = is4Ps ? customId : null;
      }
    }
    if (!saved) {
      return res.status(409).json({ success: false, message: 'Could not allocate a unique beneficiary ID. Please retry the approval.' });
    }

    // Log action to audit trail
    try {
      await AuditLog.create({
        user_id: req.user.id,
        action: `Approved application for ${beneficiary.first_name} ${beneficiary.last_name}. Assigned ${is4Ps ? 'Household Number' : 'Beneficiary ID'}: ${customId}`,
        module: 'Beneficiary Review'
      });
    } catch (auditError) {
      console.error('[Beneficiary Approval] Audit log failed:', auditError.message);
    }

    // Notify beneficiary
    try {
      await SMSNotification.create({
        beneficiary_id: beneficiary.id,
        message: is4Ps
          ? `[${getOfficeBrand(req.user || beneficiary.category)}]: Ang iyong 4Ps application ay na-aprubahan na! Ang iyong Household Number ay ${customId}.`
          : `[${getOfficeBrand(req.user || beneficiary.category)}]: Ang iyong aplikasyon ay na-aprubahan na! Ang iyong Beneficiary ID ay ${customId}.`,
        status: 'sent',
        sent_at: new Date()
      });
    } catch (notificationError) {
      console.error('[Beneficiary Approval] Notification queue failed:', notificationError.message);
    }

    res.json({ success: true, message: 'Application approved successfully', data: beneficiary });
  } catch (error) {
    next(error);
  }
});

// Reject application — strictly by category admin: DSWD Admin/Staff (4Ps), Senior Admin/Staff (Senior), PWD Admin/Staff (PWD)
router.post('/applications/:id/reject', authorize('admin', 'staff', 'barangay', 'senior_citizen_admin', 'senior_citizen_staff', 'pwd_admin', 'pwd_staff'), async (req, res, next) => {
  try {
    const beneficiary = await Beneficiary.findByPk(req.params.id);
    if (!beneficiary) {
      return res.status(404).json({ success: false, message: 'Application not found' });
    }
    if (isBarangayRestricted(req.user, beneficiary.barangay_id)) {
      return res.status(403).json({ success: false, message: 'Forbidden: You can only reject applications from your assigned barangay.' });
    }

    const cat = String(beneficiary.category || '').toLowerCase();
    const is4Ps = cat.includes('4ps') || cat.includes('pantawid');
    const isSenior = cat.includes('senior');
    const isPwd = cat.includes('pwd') || cat.includes('disabilit');

    if (['senior_citizen_admin', 'senior_citizen_staff'].includes(req.user.role) && !isSenior) {
      return res.status(403).json({ success: false, message: 'Senior Citizen (OSCA) staff/admin can only reject Senior Citizens (Social Pension) applications.' });
    }
    if (['pwd_admin', 'pwd_staff'].includes(req.user.role) && !isPwd) {
      return res.status(403).json({ success: false, message: 'PWD (PDAO) staff/admin can only reject Persons with Disabilities (PWD) applications.' });
    }
    if (['admin', 'staff', 'barangay'].includes(req.user.role) && !is4Ps) {
      return res.status(403).json({
        success: false,
        message: 'DSWD Admin/Staff can only reject 4Ps applications.'
      });
    }

    const { rejection_reason, missing_documents } = req.body;
    if (!rejection_reason) {
      return res.status(400).json({ success: false, message: 'Rejection reason is required' });
    }

    const missingDocsString = missing_documents ? JSON.stringify(missing_documents) : null;

    await beneficiary.update({
      status: 'Rejected',
      rejection_reason,
      missing_documents: missingDocsString
    });

    // Log action to audit trail
    await AuditLog.create({
      user_id: req.user.id,
      action: `Rejected application for ${beneficiary.first_name} ${beneficiary.last_name}. Reason: ${rejection_reason}`,
      module: 'Beneficiary Review'
    });

    // Notify beneficiary
    const listMsg = missing_documents && missing_documents.length > 0 ? ` Invalid/missing documents: ${missing_documents.join(', ')}.` : '';
    await SMSNotification.create({
      beneficiary_id: beneficiary.id,
      message: `[${getOfficeBrand(req.user || beneficiary.category)}]: Ang iyong aplikasyon ay hindi naaprubahan. Dahilan: ${rejection_reason}.${listMsg} Maaari kang mag-resubmit sa portal.`,
      status: 'sent',
      sent_at: new Date()
    });

    res.json({ success: true, message: 'Application rejected successfully', data: beneficiary });
  } catch (error) {
    next(error);
  }
});

// ── GET /:id/qr-pass ── Get printable Digital QR Pass for approved beneficiary
router.get('/:id/qr-pass', authorize('admin', 'staff', 'barangay', 'beneficiary', 'mswdo_admin', 'mswdo_staff', 'senior_citizen_admin', 'senior_citizen_staff', 'pwd_admin', 'pwd_staff'), async (req, res, next) => {
  try {
    const beneficiary = await Beneficiary.findByPk(req.params.id, {
      include: [Barangay, User],
    });

    if (!beneficiary) {
      return res.status(404).json({ success: false, message: 'Beneficiary not found' });
    }

    if (req.user.role !== 'beneficiary' && rejectNon4PsBeneficiaryForDswdStaff(req, res, beneficiary)) return;
    if (req.user.role !== 'beneficiary' && rejectOutOfSectorBeneficiaryForStaff(req, res, beneficiary)) return;

    // Role safety: Beneficiaries can only access their own pass
    if (req.user.role === 'beneficiary' && beneficiary.user_id !== req.user.id) {
      return res.status(403).json({ success: false, message: 'Unauthorized' });
    }

    if (req.user.role !== 'beneficiary' && isBarangayRestricted(req.user, beneficiary.barangay_id)) {
      return res.status(403).json({ success: false, message: 'Forbidden: You only have access to beneficiaries within your assigned barangay.' });
    }

    if (beneficiary.status !== 'Approved') {
      return res.status(400).json({ success: false, message: 'QR Pass is only available for Approved beneficiaries' });
    }

    // Ensure qr_token is generated
    if (!beneficiary.qr_token) {
      beneficiary.qr_token = Beneficiary.generateQrToken ? Beneficiary.generateQrToken() : require('crypto').randomBytes(16).toString('hex').toUpperCase();
      beneficiary.qr_generated_at = new Date();
      await beneficiary.save();
    }

    const qrPayload = `EBMS-QR:${beneficiary.qr_token}`;
    const qrDataUrl = await QRCode.toDataURL(qrPayload, {
      width: 360,
      margin: 1,
      color: { dark: '#002B49', light: '#FFFFFF' },
      errorCorrectionLevel: 'H',
    });

    res.json({
      success: true,
      data: {
        beneficiary_id: beneficiary.id,
        first_name: beneficiary.first_name,
        last_name: beneficiary.last_name,
        middle_name: beneficiary.middle_name,
        full_name: `${beneficiary.first_name} ${beneficiary.middle_name ? beneficiary.middle_name + ' ' : ''}${beneficiary.last_name}`.trim(),
        beneficiary_id_code: beneficiary.beneficiary_id_code,
        household_id_number: beneficiary.household_id_number,
        category: beneficiary.category,
        barangay: beneficiary.Barangay?.barangay_name || 'N/A',
        address: beneficiary.address || '',
        contact_number: beneficiary.contact_number || '',
        profile_photo: beneficiary.profile_picture || beneficiary.User?.profile_picture || beneficiary.profile_photo || null,
        profile_picture: beneficiary.profile_picture || beneficiary.User?.profile_picture || beneficiary.profile_photo || null,
        RFID_number: beneficiary.RFID_number || null,
        qr_token: beneficiary.qr_token,
        qr_code: qrPayload,
        qr_image_url: qrDataUrl,
        qr_generated_at: beneficiary.qr_generated_at,
        approval_date: beneficiary.approval_date || beneficiary.approved_at,
      },
    });
  } catch (error) {
    next(error);
  }
});

// ── POST /:id/regenerate-qr ── Regenerate Digital QR Pass (Admin/Staff only)
router.post('/:id/regenerate-qr', authorize('admin', 'staff'), async (req, res, next) => {
  try {
    const beneficiary = await Beneficiary.findByPk(req.params.id, {
      include: [Barangay],
    });

    if (!beneficiary) {
      return res.status(404).json({ success: false, message: 'Beneficiary not found' });
    }

    if (rejectNon4PsBeneficiaryForDswdStaff(req, res, beneficiary)) return;

    if (isBarangayRestricted(req.user, beneficiary.barangay_id)) {
      return res.status(403).json({ success: false, message: 'Forbidden: You only have access to beneficiaries within your assigned barangay.' });
    }

    if (beneficiary.status !== 'Approved') {
      return res.status(400).json({ success: false, message: 'Only Approved beneficiaries can have a QR Pass' });
    }

    const newToken = Beneficiary.generateQrToken ? Beneficiary.generateQrToken() : require('crypto').randomBytes(16).toString('hex').toUpperCase();

    beneficiary.qr_token = newToken;
    beneficiary.qr_generated_at = new Date();
    await beneficiary.save();

    await AuditLog.create({
      user_id: req.user.id,
      action: `Regenerated QR Pass for ${beneficiary.first_name} ${beneficiary.last_name} (${beneficiary.beneficiary_id_code})`,
      module: 'Beneficiary Management',
    });

    const qrPayload = `EBMS-QR:${newToken}`;
    const qrDataUrl = await QRCode.toDataURL(qrPayload, {
      width: 360,
      margin: 1,
      color: { dark: '#002B49', light: '#FFFFFF' },
      errorCorrectionLevel: 'H',
    });

    res.json({
      success: true,
      message: 'Digital QR Pass regenerated successfully',
      data: {
        qr_token: newToken,
        qr_code: qrPayload,
        qr_image_url: qrDataUrl,
        qr_generated_at: beneficiary.qr_generated_at,
      },
    });
  } catch (error) {
    next(error);
  }
});

// Updates and deletions
router.put('/:id', authorize('admin', 'staff', 'barangay', 'mswdo_admin', 'mswdo_staff', 'senior_citizen_admin', 'senior_citizen_staff', 'pwd_admin', 'pwd_staff'), async (req, res, next) => {
  try {
    console.log(`[UPDATE BENEFICIARY] User: ${req.user.id} (${req.user.role}), Beneficiary ID: ${req.params.id}, Body:`, req.body);
    
    const beneficiary = await Beneficiary.findByPk(req.params.id, { include: [User] });
    if (!beneficiary) {
      return res.status(404).json({ success: false, message: 'Beneficiary not found' });
    }

    if (rejectNon4PsBeneficiaryForDswdStaff(req, res, beneficiary)) return;
    if (rejectOutOfSectorBeneficiaryForStaff(req, res, beneficiary)) return;

    if (isBarangayRestricted(req.user, beneficiary.barangay_id)) {
      return res.status(403).json({ success: false, message: 'Forbidden: You can only edit beneficiaries from your assigned barangay.' });
    }
    // Sector Admin scope: Senior/PWD/MSWDO
    if (isSeniorRole(req.user.role) && !isMswdoCategory(beneficiary.category, req.user.role)) {
      return res.status(403).json({ success: false, message: 'Senior Citizen Admin / Staff can only edit Senior Citizens beneficiaries.' });
    }
    if (isPwdRole(req.user.role) && !isMswdoCategory(beneficiary.category, req.user.role)) {
      return res.status(403).json({ success: false, message: 'PWD Admin / Staff can only edit PWD beneficiaries.' });
    }
    if (['mswdo_admin', 'mswdo_staff'].includes(req.user.role) && !isMswdoCategory(beneficiary.category, 'mswdo_admin')) {
      return res.status(403).json({ success: false, message: 'MSWDO can only edit municipal beneficiaries (Senior Citizens, PWD, and 4Ps).' });
    }

    const { status, inactivation_reason, ...otherUpdates } = req.body;
    if (isDswdStaffRole(req.user.role)
      && otherUpdates.category !== undefined
      && !is4PsBeneficiaryCategory(otherUpdates.category)) {
      return res.status(403).json({
        success: false,
        message: 'Access denied: DSWD staff can only manage 4Ps beneficiaries.',
      });
    }
    if (otherUpdates.category !== undefined) {
      const updatedCategory = String(otherUpdates.category || '');
      if (req.user.role === 'mswdo_staff' && !isMswdoStaffBeneficiaryCategory(updatedCategory)) {
        return res.status(403).json({ success: false, message: 'MSWDO staff can only manage Senior Citizen and PWD beneficiaries.' });
      }
      if (req.user.role === 'senior_citizen_staff' && !isSeniorBeneficiaryCategory(updatedCategory)) {
        return res.status(403).json({ success: false, message: 'Senior Citizen staff can only manage Senior Citizen beneficiaries.' });
      }
      if (req.user.role === 'pwd_staff' && !isPwdBeneficiaryCategory(updatedCategory)) {
        return res.status(403).json({ success: false, message: 'PWD staff can only manage PWD beneficiaries.' });
      }
    }
    const disabilityFields = ['type_of_disability', 'specific_disability', 'disability_cause'];
    if (disabilityFields.some((field) => Object.prototype.hasOwnProperty.call(otherUpdates, field))) {
      if (!isPwdRole(req.user.role) && req.user.role !== 'admin') {
        return res.status(403).json({ success: false, message: 'Only PWD Admin/Staff can update disability details.' });
      }
      if (!/pwd|disabilit/i.test(String(beneficiary.category || ''))) {
        return res.status(400).json({ success: false, message: 'Disability details can only be saved for a PWD beneficiary.' });
      }
      const nextType = otherUpdates.type_of_disability === undefined
        ? beneficiary.type_of_disability
        : String(otherUpdates.type_of_disability || '').trim();
      if (!PWD_DISABILITY_TYPES.includes(nextType)) {
        return res.status(400).json({ success: false, message: 'Select a valid Type of Disability before saving.' });
      }
      for (const field of disabilityFields) {
        if (otherUpdates[field] !== undefined) {
          const cleanValue = String(otherUpdates[field] || '').trim();
          if (field === 'specific_disability' && cleanValue.length > 500) {
            return res.status(400).json({ success: false, message: 'Specific disability details must be 500 characters or fewer.' });
          }
          otherUpdates[field] = cleanValue || null;
        }
      }
    }

    // If status is 'active' or 'inactive', update the beneficiary's User status and inactive_reason
    if (status && (status === 'active' || status === 'inactive')) {
      const reasonVal = status === 'inactive' ? (inactivation_reason || 'Inactivated by Administrator') : null;
      console.log(`[UPDATE BENEFICIARY] Updating user (ID: ${beneficiary.User?.id}) status to: ${status}, reason: ${reasonVal}`);
      if (beneficiary.User && beneficiary.User.id) {
        await User.update({ 
          status,
          inactive_reason: reasonVal
        }, { where: { id: beneficiary.User.id } });
      }

      if (status === 'inactive') {
        otherUpdates.inactivation_reason = reasonVal;
      } else {
        otherUpdates.inactivation_reason = null;
      }
    } else if (inactivation_reason !== undefined) {
      otherUpdates.inactivation_reason = inactivation_reason;
      if (beneficiary.User && beneficiary.User.id) {
        await User.update({ inactive_reason: inactivation_reason }, { where: { id: beneficiary.User.id } });
      }
    }

    // Allow Admin & Staff to edit household_id_number and sitio
    if (otherUpdates.household_id_number !== undefined) {
      const cleanHh = otherUpdates.household_id_number ? String(otherUpdates.household_id_number).trim() : null;
      if (cleanHh) {
        if (cleanHh !== beneficiary.household_id_number && cleanHh !== beneficiary.beneficiary_id_code) {
          const existingHh = await Beneficiary.findOne({
            where: {
              [Op.or]: [
                { household_id_number: cleanHh },
                { beneficiary_id_code: cleanHh }
              ],
              id: { [Op.ne]: beneficiary.id }
            }
          });
          if (existingHh) {
            return res.status(409).json({
              success: false,
              message: `Ang Household Number na "${cleanHh}" ay nakatalaga na kay ${existingHh.first_name} ${existingHh.last_name} (${existingHh.beneficiary_id_code || 'ID #' + existingHh.id}).`
            });
          }
        }
        otherUpdates.household_id_number = cleanHh;
        const is4Ps = (otherUpdates.category || beneficiary.category || '').toLowerCase().includes('4ps');
        if (is4Ps) {
          otherUpdates.beneficiary_id_code = cleanHh;
        }
      } else {
        otherUpdates.household_id_number = null;
      }
    }

    if (otherUpdates.sitio !== undefined) {
      otherUpdates.sitio = otherUpdates.sitio ? String(otherUpdates.sitio).trim() : null;
    }

    // Sector-specific RFID Registration Enforcement:
    // 4Ps Admin/Staff -> 4Ps only; Senior Admin/Staff -> Senior only; PWD Admin/Staff -> PWD only
    if (otherUpdates.RFID_number !== undefined) {
      const benCat = String(beneficiary.category || '').toLowerCase();
      const isBen4Ps = benCat.includes('4ps') || benCat.includes('pantawid');
      const isBenSenior = benCat.includes('senior');
      const isBenPwd = benCat.includes('pwd') || benCat.includes('disabilit');

      // 1. 4Ps beneficiaries: Only 4Ps Admin (DSWD Admin) and Barangay Staff can register RFID
      if (isBen4Ps) {
        const canRegister4Ps = ['admin', 'staff', 'barangay'].includes(req.user.role);
        if (!canRegister4Ps) {
          return res.status(403).json({
            success: false,
            message: 'Access Denied: Tanging 4Ps / DSWD Admin at DSWD Staff lamang ang may pahintulot na mag-rehistro ng RFID card para sa 4Ps beneficiaries. Bawal mag-rehistro ang Senior Admin o PWD Admin.'
          });
        }
      }
      // 2. Senior Citizen beneficiaries: Senior Citizen Admin / Staff, MSWDO Admin / Staff, and DSWD Admin can register RFID
      else if (isBenSenior) {
        const canRegisterSenior = isSeniorRole(req.user.role) || ['mswdo_admin', 'mswdo_staff', 'admin'].includes(req.user.role);
        if (!canRegisterSenior) {
          return res.status(403).json({
            success: false,
            message: 'Access Denied: Tanging Senior Citizen Admin (OSCA), MSWDO Admin, at DSWD Admin lamang ang may pahintulot na mag-rehistro ng RFID card para sa Senior Citizen beneficiaries.'
          });
        }
      }
      // 3. PWD beneficiaries: PWD Admin / Staff, MSWDO Admin / Staff, and DSWD Admin can register RFID
      else if (isBenPwd) {
        const canRegisterPwd = isPwdRole(req.user.role) || ['mswdo_admin', 'mswdo_staff', 'admin'].includes(req.user.role);
        if (!canRegisterPwd) {
          return res.status(403).json({
            success: false,
            message: 'Access Denied: Tanging PWD Admin (PDAO), MSWDO Admin, at DSWD Admin lamang ang may pahintulot na mag-rehistro ng RFID card para sa PWD beneficiaries.'
          });
        }
      }
      // Fallback for other categories: DSWD Admin only
      else if (!['admin', 'mswdo_admin'].includes(req.user.role)) {
        return res.status(403).json({
          success: false,
          message: 'Access Denied: Insufficient privileges to register or update RFID numbers for this beneficiary.'
        });
      }

      const cleanRfid = String(otherUpdates.RFID_number || '').trim();
      if (isRepeatedRfidValue(cleanRfid)) {
        return res.status(409).json({
          success: false,
          message: 'Na-detect ang dobleng tap. I-scan ang RFID card nang isang beses lang.',
        });
      }
      if (!cleanRfid) {
        otherUpdates.RFID_number = null;
        otherUpdates.rfid_assigned_at = null;
      } else if (cleanRfid.toLowerCase() === String(beneficiary.RFID_number || '').trim().toLowerCase()) {
        // A second tap of the same card is already registered for this beneficiary.
        delete otherUpdates.RFID_number;
      } else {
        // Check for RFID uniqueness across the entire system.
        const existingWithRfid = await Beneficiary.findOne({
          where: {
            RFID_number: cleanRfid,
            id: { [Op.ne]: beneficiary.id },
          },
        });
        if (existingWithRfid) {
          return res.status(409).json({
            success: false,
            message: 'Already registered. Gumamit ng ibang RFID card.',
          });
        }
        otherUpdates.RFID_number = cleanRfid;
        otherUpdates.rfid_assigned_at = new Date();
      }
    }

    // If payout account details changed, reset verification status
    if (otherUpdates.payout_account_number !== undefined || otherUpdates.payout_account_name !== undefined || otherUpdates.payout_provider !== undefined) {
      // Only reset if the actual values changed
      const accountChanged = (otherUpdates.payout_account_number && otherUpdates.payout_account_number !== beneficiary.payout_account_number)
        || (otherUpdates.payout_account_name && otherUpdates.payout_account_name !== beneficiary.payout_account_name)
        || (otherUpdates.payout_provider && otherUpdates.payout_provider !== beneficiary.payout_provider);
      
      if (accountChanged) {
        otherUpdates.account_verification_status = 'unverified';
        otherUpdates.account_verified_at = null;
        console.log(`[UPDATE BENEFICIARY] Payout account changed - resetting verification status`);
      }
    }

    // Digital payout is exclusively for 4Ps beneficiaries
    const checkBenCat = String(beneficiary.category || otherUpdates.category || '').toLowerCase();
    const isTarget4Ps = checkBenCat.includes('4ps') || checkBenCat.includes('pantawid');
    if (!isTarget4Ps) {
      // Force non-4Ps beneficiaries to cash_otc
      otherUpdates.payout_preference = 'cash_otc';
      otherUpdates.payout_provider = null;
      otherUpdates.payout_account_number = null;
      otherUpdates.payout_account_name = null;
      otherUpdates.account_verification_status = 'unverified';
      otherUpdates.account_verified_at = null;
    } else if (otherUpdates.payout_preference === 'cash_otc') {
      // If switching to cash_otc, clear digital payout fields
      otherUpdates.payout_provider = null;
      otherUpdates.payout_account_number = null;
      otherUpdates.payout_account_name = null;
      otherUpdates.account_verification_status = 'unverified';
      otherUpdates.account_verified_at = null;
    }

    // Update beneficiary with remaining fields (RFID_number, payout details, etc.)
    if (Object.keys(otherUpdates).length > 0) {
      console.log(`[UPDATE BENEFICIARY] Updating beneficiary fields:`, otherUpdates);
      await beneficiary.update(otherUpdates);
    }

    const updatedBeneficiary = await Beneficiary.findByPk(req.params.id, { include: [User] });
    console.log(`[UPDATE BENEFICIARY] Success!`);
    res.json({ success: true, data: updatedBeneficiary });
  } catch (error) {
    console.error(`[UPDATE BENEFICIARY] Error:`, error);
    if (error.name === 'SequelizeUniqueConstraintError'
      && Object.prototype.hasOwnProperty.call(req.body || {}, 'RFID_number')) {
      return res.status(409).json({
        success: false,
        message: 'Nakatalaga na ang RFID card number na ito sa ibang beneficiary. Gumamit ng ibang RFID card.',
      });
    }
    next(error);
  }
});

// ── POST /:id/verify-payout-account ── Verify beneficiary's payout account (Admin & Barangay Staff)
router.post('/:id/verify-payout-account', authorize('admin', 'staff', 'barangay', 'mswdo_admin', 'mswdo_staff', 'senior_citizen_admin', 'senior_citizen_staff', 'pwd_admin', 'pwd_staff'), async (req, res, next) => {
  try {
    console.log(`[VERIFY PAYOUT] Request for beneficiary ID: ${req.params.id}, by user: ${req.user.id} (${req.user.role})`);

    const beneficiary = await Beneficiary.findByPk(req.params.id, { include: [User] });
    if (!beneficiary) {
      return res.status(404).json({ success: false, message: 'Beneficiary not found' });
    }
    if (rejectNon4PsBeneficiaryForDswdStaff(req, res, beneficiary)) return;
    if (rejectOutOfSectorBeneficiaryForStaff(req, res, beneficiary)) return;

    if (isBarangayRestricted(req.user, beneficiary.barangay_id)) {
      return res.status(403).json({ success: false, message: 'Forbidden: You can only verify payout accounts for beneficiaries in your assigned barangay.' });
    }

    // Digital payout verification is exclusively for 4Ps members
    const verifyCat = String(beneficiary.category || '').toLowerCase();
    const isVerify4Ps = verifyCat.includes('4ps') || verifyCat.includes('pantawid');
    if (!isVerify4Ps) {
      return res.status(400).json({
        success: false,
        message: 'Ang digital payout verification ay para lamang sa mga 4Ps beneficiaries. Ang mga Senior Citizen at PWD ay Cash OTC / RFID payout lamang.',
      });
    }

    // Must have digital payout preference
    if (beneficiary.payout_preference !== 'digital') {
      return res.status(400).json({
        success: false,
        message: 'This beneficiary uses Cash OTC / RFID payout. Switch to Digital payout first before verifying.',
      });
    }

    // Must have account details filled
    if (!beneficiary.payout_provider || !beneficiary.payout_account_number || !beneficiary.payout_account_name) {
      return res.status(400).json({
        success: false,
        message: 'Incomplete payout details. Please fill in Provider, Account Number, and Account Name first.',
      });
    }

    // ── ACTION: UNVERIFY / REVERT TO PENDING ──
    if (req.body?.action === 'unverify') {
      await beneficiary.update({
        account_verification_status: 'unverified',
        account_verified_at: null,
      });

      await AuditLog.create({
        user_id: req.user.id,
        action: `Unverified payout account for beneficiary ${beneficiary.first_name} ${beneficiary.last_name}`,
        module: 'Payout Settings'
      });

      return res.json({
        success: true,
        message: 'Na-unverify na ang payout account. Nakabinbin na ito muli para sa pagsusuri.',
        data: { status: 'unverified' }
      });
    }

    // ── ACTION: REJECT PAYOUT ACCOUNT ──
    if (req.body?.action === 'reject') {
      await beneficiary.update({
        account_verification_status: 'rejected',
        account_verified_at: null,
      });

      if (beneficiary.user_id) {
        try {
          const maskedNumber = beneficiary.payout_account_number && beneficiary.payout_account_number.length > 7
            ? beneficiary.payout_account_number.replace(/(.{4})(.*)(.{3})/, '$1****$3')
            : beneficiary.payout_account_number;

          await Notification.create({
            user_id: beneficiary.user_id,
            title: '⚠️ May Puna sa Iyong Payout Account',
            message: `Ang iyong rehistradong ${beneficiary.payout_provider || 'E-Wallet'} account (${maskedNumber}) ay tinanggihan ng Admin dahil sa magkaibang contact number o maling impormasyon.\n\nMangyaring i-update ang tamang detalye sa iyong portal dashboard.`,
            type: 'system',
            reference_id: beneficiary.id,
            reference_type: 'payout_rejected',
            is_read: false
          });
        } catch (e) {}
      }

      await AuditLog.create({
        user_id: req.user.id,
        action: `Rejected payout account for beneficiary ${beneficiary.first_name} ${beneficiary.last_name}`,
        module: 'Payout Settings'
      });

      return res.json({
        success: true,
        message: 'Tinanggihan ang payout account. Naabisuhan ang benepisyaryo na mag-update.',
        data: { status: 'rejected' }
      });
    }

    // ── ACTION: SYNC PHONE NUMBER ──
    if (req.body?.action === 'sync_phone') {
      const newPhone = beneficiary.payout_account_number;
      await beneficiary.update({
        contact_number: newPhone
      });
      if (beneficiary.User) {
        await beneficiary.User.update({ contact_number: newPhone });
      }

      await AuditLog.create({
        user_id: req.user.id,
        action: `Synced official contact number of beneficiary ${beneficiary.first_name} ${beneficiary.last_name} to match payout number (${newPhone})`,
        module: 'Beneficiary Management'
      });

      return res.json({
        success: true,
        message: `Matagumpay na na-update ang opisyal na Contact Number sa ${newPhone}.`,
        data: { contact_number: newPhone }
      });
    }

    // ── Automated Name-Matching ──
    // Compare the beneficiary's registered name (DSWD record) with the payout account holder name
    const dswdName = `${beneficiary.first_name} ${beneficiary.last_name}`.toLowerCase().replace(/\s+/g, ' ').trim();
    const accountName = beneficiary.payout_account_name.toLowerCase().replace(/\s+/g, ' ').trim();

    // Calculate similarity (simple token-based matching)
    const dswdTokens = dswdName.split(' ');
    const accountTokens = accountName.split(' ');
    let matchedTokens = 0;
    for (const token of dswdTokens) {
      if (accountTokens.some(at => at === token || at.includes(token) || token.includes(at))) {
        matchedTokens++;
      }
    }
    const matchScore = dswdTokens.length > 0 ? (matchedTokens / dswdTokens.length) * 100 : 0;

    console.log(`[VERIFY PAYOUT] Name matching:`, {
      dswd_name: dswdName,
      account_name: accountName,
      match_score: matchScore,
    });

    // Require at least 80% token match for auto-verification
    // Admin can also force-verify via the { force: true } body parameter
    const forceVerify = req.body?.force === true;

    if (matchScore >= 80 || forceVerify) {
      await beneficiary.update({
        account_verification_status: 'verified',
        account_verified_at: new Date(),
      });

      console.log(`[VERIFY PAYOUT] Account VERIFIED (score: ${matchScore}%, forced: ${forceVerify})`);

      // ── NOTIFY BENEFICIARY OF APPROVAL ──
      if (beneficiary.user_id) {
        try {
          const maskedNumber = beneficiary.payout_account_number && beneficiary.payout_account_number.length > 7
            ? beneficiary.payout_account_number.replace(/(.{4})(.*)(.{3})/, '$1****$3')
            : beneficiary.payout_account_number;

          await Notification.create({
            user_id: beneficiary.user_id,
            title: '✅ Na-aprubahan ang Iyong Digital Payout Account!',
            message: `Magandang balita! Ang iyong rehistradong ${beneficiary.payout_provider || 'E-Wallet'} account (${maskedNumber}) sa ilalim ng pangalang "${beneficiary.payout_account_name}" ay opisyal nang na-verify at na-aprubahan ng Admin.\n\nHanda na itong gamitin para sa mga darating na digital ayuda disbursements.`,
            type: 'system',
            reference_id: beneficiary.id,
            reference_type: 'payout_verified',
            is_read: false
          });

          if (beneficiary.contact_number) {
            await SMSNotification.create({
              beneficiary_id: beneficiary.id,
              message: `${getOfficeBrand(req.user || beneficiary.category)}: Magandang araw! Na-aprubahan na ng Admin ang iyong ${beneficiary.payout_provider || 'E-Wallet'} account (${maskedNumber}). Handa na ito para sa digital ayuda disbursement.`,
              status: 'sent',
              sent_at: new Date()
            });
          }

          console.log(`[PAYOUT VERIFY NOTIF] Beneficiary user ${beneficiary.user_id} notified of approval`);
        } catch (notifErr) {
          console.error('[PAYOUT VERIFY NOTIF ERROR]', notifErr);
        }
      }

      await AuditLog.create({
        user_id: req.user.id,
        action: `Verified payout account for beneficiary ${beneficiary.first_name} ${beneficiary.last_name} (${beneficiary.payout_provider}: ${beneficiary.payout_account_number})`,
        module: 'Payout Settings'
      });

      return res.json({
        success: true,
        message: forceVerify
          ? `Account manually verified by admin (name match: ${matchScore.toFixed(0)}%).`
          : `Account verified! Name match: ${matchScore.toFixed(0)}%. "${dswdName}" ↔ "${accountName}".`,
        data: {
          status: 'verified',
          match_score: matchScore,
          dswd_name: `${beneficiary.first_name} ${beneficiary.last_name}`,
          account_name: beneficiary.payout_account_name,
          verified_at: new Date(),
        },
      });
    } else {
      // Name mismatch - set to rejected but don't block admin from force-verifying
      await beneficiary.update({
        account_verification_status: 'rejected',
        account_verified_at: null,
      });

      console.log(`[VERIFY PAYOUT] Account REJECTED (score: ${matchScore}%)`);

      // ── NOTIFY BENEFICIARY OF REJECTION / MISMATCH ──
      if (beneficiary.user_id) {
        try {
          const maskedNumber = beneficiary.payout_account_number && beneficiary.payout_account_number.length > 7
            ? beneficiary.payout_account_number.replace(/(.{4})(.*)(.{3})/, '$1****$3')
            : beneficiary.payout_account_number;

          await Notification.create({
            user_id: beneficiary.user_id,
            title: '⚠️ May Puna sa Iyong Payout Account',
            message: `Ang iyong rehistradong ${beneficiary.payout_provider || 'E-Wallet'} account (${maskedNumber}) ay hindi na-verify dahil hindi tumutugma ang account name ("${beneficiary.payout_account_name}") sa iyong opisyal na DSWD record name ("${beneficiary.first_name} ${beneficiary.last_name}").\n\nMangyaring i-update ang tamang impormasyon sa iyong portal dashboard.`,
            type: 'system',
            reference_id: beneficiary.id,
            reference_type: 'payout_rejected',
            is_read: false
          });

          if (beneficiary.contact_number) {
            await SMSNotification.create({
              beneficiary_id: beneficiary.id,
              message: `${getOfficeBrand(req.user || beneficiary.category)}: Ang iyong ${beneficiary.payout_provider || 'E-Wallet'} account ay may mismatch sa opisyal na pangalan. Mangyaring bisitahin ang portal upang i-update ang iyong impormasyon.`,
              status: 'sent',
              sent_at: new Date()
            });
          }

          console.log(`[PAYOUT REJECT NOTIF] Beneficiary user ${beneficiary.user_id} notified of rejection`);
        } catch (notifErr) {
          console.error('[PAYOUT REJECT NOTIF ERROR]', notifErr);
        }
      }

      await AuditLog.create({
        user_id: req.user.id,
        action: `Payout account verification rejected for beneficiary ${beneficiary.first_name} ${beneficiary.last_name} due to name mismatch`,
        module: 'Payout Settings'
      });

      return res.json({
        success: false,
        message: `Name mismatch! DSWD record: "${beneficiary.first_name} ${beneficiary.last_name}" vs Account name: "${beneficiary.payout_account_name}" (Match: ${matchScore.toFixed(0)}%). You can force-verify if you have manually confirmed the identity.`,
        data: {
          status: 'rejected',
          match_score: matchScore,
          dswd_name: `${beneficiary.first_name} ${beneficiary.last_name}`,
          account_name: beneficiary.payout_account_name,
        },
      });
    }
  } catch (error) {
    console.error(`[VERIFY PAYOUT] Error:`, error);
    next(error);
  }
});

router.delete('/:id', authorize('admin', 'staff'), async (req, res, next) => {
  try {
    const beneficiary = await Beneficiary.findByPk(req.params.id);
    if (!beneficiary) {
      return res.status(404).json({ success: false, message: 'Beneficiary not found' });
    }

    if (rejectNon4PsBeneficiaryForDswdStaff(req, res, beneficiary)) return;

    if (isBarangayRestricted(req.user, beneficiary.barangay_id)) {
      return res.status(403).json({ success: false, message: 'Forbidden: You can only delete beneficiaries from your assigned barangay.' });
    }
    // MSWDO scope: Senior/PWD only
    if (isMswdoRole(req.user.role) && !isMswdoCategory(beneficiary.category)) {
      return res.status(403).json({ success: false, message: 'MSWDO can only delete Senior Citizens and PWD beneficiaries. 4Ps beneficiaries are managed by DSWD.' });
    }

    const userId = beneficiary.user_id;

    // Delete related data in order to avoid FK constraint errors
    if (userId) {
      // Delete messages where this user is sender or receiver
      await Message.destroy({ where: { sender_id: userId } });
      await Message.destroy({ where: { receiver_id: userId } });
      
      // Delete audit logs for this user
      await AuditLog.destroy({ where: { user_id: userId } });
    }

    // Delete SMS notifications for this beneficiary
    await SMSNotification.destroy({ where: { beneficiary_id: req.params.id } });

    // Delete beneficiary documents
    await BeneficiaryDocument.destroy({ where: { beneficiary_id: req.params.id } });

    // Delete beneficiary
    await Beneficiary.destroy({ where: { id: req.params.id } });

    // Delete associated user if exists
    if (userId) {
      await User.destroy({ where: { id: userId } });
    }

    res.json({ success: true, message: 'Beneficiary deleted successfully' });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
