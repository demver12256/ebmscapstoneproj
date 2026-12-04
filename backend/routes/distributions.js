const express = require('express');
const { Op } = require('sequelize');
const { authenticate } = require('../middleware/auth.middleware');
const { authorize } = require('../middleware/role.middleware');
const {
  DistributionEvent,
  DistributionTransaction,
  BenefitProgram,
  Barangay,
  Beneficiary,
  Enrollment,
  User,
  Notification,
  SMSNotification,
  AuditLog,
  sequelize,
} = require('../db');
const { isMswdoRole, isSeniorRole, isPwdRole, getOfficeBrand, getCategoryFilterForRole } = require('../utils/roles');
const { calculateRetroForBeneficiary, calculateRetroPreview } = require('../utils/retroCalculator');
const { isNonCashProgram, getNonCashDetails } = require('../utils/nonCashPrograms');
const { processQueuedSms } = require('../utils/smsDispatcher');

const router = express.Router();

// ── Category & Sitio matching helpers ──
function buildCategoryWhere(targetCategory) {
  if (!targetCategory || targetCategory === 'All' || targetCategory === 'All Categories') return null;
  const lower = String(targetCategory).toLowerCase();
  if (lower.includes('senior')) {
    return { category: { [Op.like]: '%Senior%' } };
  }
  if (lower.includes('pwd') || lower.includes('disabilit')) {
    return {
      [Op.or]: [
        { category: { [Op.like]: '%PWD%' } },
        { category: { [Op.like]: '%Disabilit%' } },
      ]
    };
  }
  if (lower.includes('4ps') || lower.includes('pantawid')) {
    return {
      [Op.or]: [
        { category: { [Op.like]: '%4Ps%' } },
        { category: { [Op.like]: '%Pantawid%' } },
      ]
    };
  }
  return { category: { [Op.like]: `%${targetCategory}%` } };
}

function normalizeSitioName(val) {
  return String(val || '')
    .trim()
    .toLowerCase()
    .replace(/^(sitio|purok|brgy\.?|barangay)\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isCategoryMatch(beneficiaryCategory, targetCategory) {
  if (!targetCategory || targetCategory === 'All' || targetCategory === 'All Categories') return true;
  if (!beneficiaryCategory) return false;
  const bLower = String(beneficiaryCategory).toLowerCase();
  const tLower = String(targetCategory).toLowerCase();
  if (tLower.includes('senior')) return bLower.includes('senior');
  if (tLower.includes('pwd') || tLower.includes('disabilit')) return bLower.includes('pwd') || bLower.includes('disabilit');
  if (tLower.includes('4ps') || tLower.includes('pantawid')) return bLower.includes('4ps') || bLower.includes('pantawid');
  return bLower.includes(tLower);
}

router.use(authenticate);

// ── Middleware: Ensure staff can only access their assigned barangay ──
const restrictToAssignedBarangay = async (req, res, next) => {
  console.log('[RESTRICT_BARANGAY] Checking access for user:', req.user.role, req.user.id);

  if (['admin', 'mswdo_admin', 'senior_citizen_admin', 'pwd_admin', 'senior_citizen_staff', 'pwd_staff'].includes(req.user.role)) {
    return next();
  }

  if (req.user.role === 'mswdo_staff') {
    const eventId = req.params.id;
    if (!eventId) return next();
    const event = await DistributionEvent.findByPk(eventId);
    if (!event) return res.status(404).json({ success: false, message: 'Distribution event not found' });
    if (event.agency !== 'MSWDO') {
      return res.status(403).json({ success: false, message: 'Access denied. MSWDO Staff can only access MSWDO events.' });
    }
    return next();
  }

  if (req.user.role === 'staff' || req.user.role === 'barangay') {
    const eventId = req.params.id;
    if (!eventId || eventId === 'new') {
      return next();
    }

    console.log('[RESTRICT_BARANGAY] Checking event:', eventId);
    const event = await DistributionEvent.findByPk(eventId);
    if (!event) {
      console.error('[RESTRICT_BARANGAY] Event not found:', eventId);
      return res.status(404).json({ success: false, message: 'Distribution event not found' });
    }

    console.log('[RESTRICT_BARANGAY] Event barangay:', event.barangay_id, 'Assigned staff:', event.assigned_staff_id);
    console.log('[RESTRICT_BARANGAY] User barangay:', req.user.barangay_id, 'User ID:', req.user.id);

    // DSWD field staff can only access events in their registered barangay.
    if (!req.user.barangay_id || Number(req.user.barangay_id) !== Number(event.barangay_id)) {
      console.error('[RESTRICT_BARANGAY] Access denied - barangay mismatch and not assigned');
      return res.status(403).json({
        success: false,
        message: 'Access denied. You can only access distribution events assigned to your barangay.'
      });
    }

    console.log('[RESTRICT_BARANGAY] Access granted');
  }

  next();
};

// ── Helper: generate transaction number ──
const generateTransactionNumber = (eventId, index) => {
  const date = new Date();
  const dateStr = `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, '0')}${String(date.getDate()).padStart(2, '0')}`;
  return `TXN-${dateStr}-${String(eventId).padStart(4, '0')}-${String(index).padStart(4, '0')}`;
};

// ══════════════════════════════════════════════════
//  DISTRIBUTION EVENTS
// ══════════════════════════════════════════════════


// ── GET /sitios ── Get available registered sitios in a barangay
router.get('/sitios', authorize('admin', 'staff', 'barangay'), async (req, res, next) => {
  try {
    const { barangay_id } = req.query;
    const where = { status: 'Approved' };
    if (['staff', 'barangay'].includes(req.user.role)) {
      if (!req.user.barangay_id) return res.json({ success: true, data: [] });
      where.barangay_id = Number(req.user.barangay_id);
    } else if (barangay_id && barangay_id !== 'all' && barangay_id !== '') {
      where.barangay_id = parseInt(barangay_id);
    }
    const bens = await Beneficiary.findAll({
      where,
      attributes: ['sitio'],
    });
    const sitioMap = new Map();
    bens.forEach(b => {
      const raw = String(b.sitio || '').trim();
      if (!raw) return;
      const key = normalizeSitioName(raw) || raw.toLowerCase();
      if (!sitioMap.has(key)) {
        sitioMap.set(key, { sitio: raw, count: 0 });
      }
      sitioMap.get(key).count += 1;
    });
    res.json({
      success: true,
      data: Array.from(sitioMap.values()),
    });
  } catch (err) {
    next(err);
  }
});

// ── GET /events ── List distribution events
router.get('/events', authorize('admin', 'staff', 'barangay', 'beneficiary'), async (req, res, next) => {
  try {
    const { checkAndProcessExpiredDistributions } = require('../utils/distributionScheduler');
    await checkAndProcessExpiredDistributions();
    const where = {};

    if (req.user.role === 'beneficiary') {
      // Beneficiary sees only events where they have a transaction
      const txns = await DistributionTransaction.findAll({
        include: [{ model: Beneficiary, where: { user_id: req.user.id } }],
        attributes: ['distribution_event_id'],
      });
      const eventIds = [...new Set(txns.map(t => t.distribution_event_id))];
      if (eventIds.length === 0) {
        return res.json({ success: true, data: [] });
      }
      where.id = eventIds;
    }

    // Apply status filter if provided
    if (req.query.status && req.query.status !== 'all') {
      where.status = req.query.status;
    }

    // Field staff are always scoped to their registered barangay. Ignore client filters
    // that could otherwise expose another barangay's event list.
    if (['staff', 'barangay'].includes(req.user.role)) {
      if (!req.user.barangay_id) {
        return res.json({ success: true, data: [] });
      }
      where.barangay_id = Number(req.user.barangay_id);
    } else if (req.query.barangay_id && req.query.barangay_id !== 'all' && ['admin', 'mswdo_admin', 'senior_citizen_admin', 'pwd_admin', 'senior_citizen_staff', 'pwd_staff', 'mswdo_staff'].includes(req.user.role)) {
      where.barangay_id = parseInt(req.query.barangay_id);
    }

    // Agency & Sector-level scoping
    if (isSeniorRole(req.user.role)) {
      where.agency = 'MSWDO';
      where[Op.and] = where[Op.and] || [];
      where[Op.and].push({
        [Op.or]: [
          { created_by: req.user.id },
          { target_category: { [Op.like]: '%Senior%' } },
          { title: { [Op.like]: '%Senior%' } },
          { title: { [Op.like]: '%OSCA%' } },
        ]
      });
      where[Op.and].push({
        [Op.not]: { target_category: { [Op.like]: '%PWD%' } }
      });
    } else if (isPwdRole(req.user.role)) {
      where.agency = 'MSWDO';
      where[Op.and] = where[Op.and] || [];
      where[Op.and].push({
        [Op.or]: [
          { created_by: req.user.id },
          { target_category: { [Op.like]: '%PWD%' } },
          { target_category: { [Op.like]: '%Disabil%' } },
          { title: { [Op.like]: '%PWD%' } },
          { title: { [Op.like]: '%PDAO%' } },
          { title: { [Op.like]: '%Disabilit%' } },
        ]
      });
      where[Op.and].push({
        [Op.not]: { target_category: { [Op.like]: '%Senior%' } }
      });
    } else if (isMswdoRole(req.user.role) || req.user.role === 'mswdo_staff') {
      where.agency = 'MSWDO';
    } else if (req.user.role === 'admin' || req.user.role === 'staff' || req.user.role === 'barangay') {
      where.agency = 'DSWD';
    }
    // Staff & Barangay see events for their assigned barangay regardless of agency (both DSWD and MSWDO)

    let events = await DistributionEvent.findAll({
      where,
      include: [
        { model: BenefitProgram, as: 'Program', attributes: ['id', 'name', 'code', 'eligibility_category', 'benefit_type'] },
        { model: Barangay, attributes: ['id', 'barangay_name', 'barangay_code'] },
        { model: User, as: 'AssignedStaff', attributes: ['id', 'first_name', 'last_name', 'email'] },
        { model: User, as: 'CreatedBy', attributes: ['id', 'first_name', 'last_name', 'email', 'role'] },
      ],
      order: [['distribution_date', 'DESC']],
    });

    if (isSeniorRole(req.user.role)) {
      events = events.filter(e => {
        const cat = (e.target_category || e.Program?.eligibility_category || e.Program?.name || e.title || '').toLowerCase();
        const isSeniorCreator = ['senior_citizen_admin', 'senior_citizen_staff'].includes(e.CreatedBy?.role) || e.created_by === req.user.id;
        return (isSeniorCreator || cat.includes('senior') || cat.includes('osca')) && !cat.includes('pwd') && !cat.includes('disabil');
      });
    } else if (isPwdRole(req.user.role)) {
      events = events.filter(e => {
        const cat = (e.target_category || e.Program?.eligibility_category || e.Program?.name || e.title || '').toLowerCase();
        const isPwdCreator = ['pwd_admin', 'pwd_staff'].includes(e.CreatedBy?.role) || e.created_by === req.user.id;
        return (isPwdCreator || cat.includes('pwd') || cat.includes('disabil') || cat.includes('pdao')) && !cat.includes('senior');
      });
    }

    // Auto-complete any ongoing events where all beneficiaries have already claimed
    for (const evt of events) {
      if (evt.status === 'ongoing' && evt.total_beneficiaries > 0 && evt.total_released >= evt.total_beneficiaries) {
        evt.status = 'completed';
        evt.completed_at = evt.completed_at || new Date();
        await evt.save();
      }
    }

    res.json({ success: true, data: events });
  } catch (error) {
    next(error);
  }
});

// ── GET /events/:id ── Get event details
router.get('/events/:id', authorize('admin', 'staff', 'barangay', 'beneficiary'), restrictToAssignedBarangay, async (req, res, next) => {
  try {
    const event = await DistributionEvent.findByPk(req.params.id, {
      include: [
        { model: BenefitProgram, as: 'Program' },
        { model: Barangay },
        { model: User, as: 'AssignedStaff', attributes: ['id', 'first_name', 'last_name', 'email'] },
        {
          model: DistributionTransaction,
          as: 'Transactions',
          include: [
            { model: Beneficiary, include: [{ model: Barangay, attributes: ['id', 'barangay_name'] }] },
            { model: User, as: 'ReleasedByStaff', attributes: ['id', 'first_name', 'last_name'] },
          ],
        },
      ],
    });
    if (!event) {
      return res.status(404).json({ success: false, message: 'Distribution event not found' });
    }

    // Auto-complete ongoing event if all beneficiaries have claimed
    if (event.status === 'ongoing' && event.total_beneficiaries > 0 && event.total_released >= event.total_beneficiaries) {
      event.status = 'completed';
      event.completed_at = event.completed_at || new Date();
      await event.save();
    }

    if ((isMswdoRole(req.user.role) || req.user.role === 'mswdo_staff') && event.agency !== 'MSWDO') {
      return res.status(403).json({ success: false, message: 'Access Denied (403 Forbidden): MSWDO Admin cannot view or access DSWD distribution events.' });
    }
    if (req.user.role === 'admin' && event.agency === 'MSWDO') {
      return res.status(403).json({ success: false, message: 'Access Denied (403 Forbidden): DSWD Admin cannot view or access MSWDO distribution events.' });
    }

    // Calculate real-time statistics
    const stats = {
      total_beneficiaries: event.total_beneficiaries,
      total_released: event.total_released,
      total_pending: event.total_beneficiaries - event.total_released,
      total_amount_allocated: parseFloat(event.budget),
      total_amount_released: parseFloat(event.total_amount_released),
      total_amount_remaining: parseFloat(event.budget) - parseFloat(event.total_amount_released),
      release_percentage: event.total_beneficiaries > 0
        ? ((event.total_released / event.total_beneficiaries) * 100).toFixed(2)
        : 0,
    };

    const eventJson = event.toJSON();
    if (event.agency === 'MSWDO' || ['mswdo_admin', 'mswdo_staff', 'senior_citizen_admin', 'pwd_admin', 'senior_citizen_staff', 'pwd_staff'].includes(req.user.role)) {
      if (eventJson.Transactions) {
        eventJson.Transactions.forEach(t => {
          if (t.disbursement_type === 'digital') {
            t.disbursement_type = 'cash_otc';
          }
        });
      }
    }

    res.json({ success: true, data: { ...eventJson, stats } });
  } catch (error) {
    next(error);
  }
});

// ── GET /events/:id/eligible-beneficiaries ── Load beneficiaries for a barangay with eligibility info
router.get('/events/:id/eligible-beneficiaries', authorize('admin', 'staff', 'barangay'), restrictToAssignedBarangay, async (req, res, next) => {
  try {
    let programId = req.query.program_id;
    let barangayId = req.query.barangay_id;
    let target_category = req.query.target_category;
    let target_sitio = req.query.target_sitio || req.query.sitio;
    if (isSeniorRole(req.user.role)) {
      target_category = 'Senior Citizen';
    } else if (isPwdRole(req.user.role)) {
      target_category = 'PWD';
    }

    if (req.params.id && req.params.id !== 'new') {
      const ev = await DistributionEvent.findByPk(req.params.id);
      if (!ev) {
        return res.status(404).json({ success: false, message: 'Distribution event not found' });
      }
      if (['staff', 'barangay'].includes(req.user.role) && Number(ev.barangay_id) !== Number(req.user.barangay_id)) {
        return res.status(403).json({ success: false, message: 'Access denied: This distribution belongs to another barangay.' });
      }
      if (isMswdoRole(req.user.role) && ev.agency !== 'MSWDO') {
        return res.status(403).json({ success: false, message: 'Access Denied: MSWDO Admin cannot access DSWD distribution events.' });
      }
      if (req.user.role === 'admin' && ev.agency === 'MSWDO') {
        return res.status(403).json({ success: false, message: 'Access Denied: DSWD Admin cannot access MSWDO distribution events.' });
      }
      if (!programId) programId = ev.program_id;
      if (!barangayId) barangayId = ev.barangay_id;
      if (!target_category) target_category = ev.target_category;
      if (!target_sitio) target_sitio = ev.target_sitio;
    }

    let program = null;
    if (programId) {
      program = await BenefitProgram.findByPk(programId);
      if (!program) {
        return res.status(404).json({ success: false, message: 'Program not found' });
      }
      if (['staff', 'barangay'].includes(req.user.role) && Number(program.barangay_id) !== Number(req.user.barangay_id)) {
        return res.status(403).json({ success: false, message: 'Access denied: This program belongs to another barangay.' });
      }
      if (isMswdoRole(req.user.role) && program.agency !== 'MSWDO') {
        return res.status(403).json({ success: false, message: 'Access Denied: MSWDO Admin cannot access eligible beneficiaries for DSWD programs.' });
      }
      if (req.user.role === 'admin' && program.agency === 'MSWDO') {
        return res.status(403).json({ success: false, message: 'Access Denied: DSWD Admin cannot access eligible beneficiaries for MSWDO programs.' });
      }
    } else if (!isMswdoRole(req.user.role) && req.user.role !== 'admin') {
      return res.status(400).json({ success: false, message: 'program_id is required' });
    }

    // Step 1: Fetch approved beneficiaries in selected barangay (or all barangays if 'all' / omitted)
    const beneficiaryWhere = {
      status: 'Approved',
    };

    if (['staff', 'barangay'].includes(req.user.role)) {
      if (!req.user.barangay_id) {
        return res.status(403).json({ success: false, message: 'Your account has no assigned barangay.' });
      }
      barangayId = Number(req.user.barangay_id);
    }

    if (barangayId && barangayId !== 'all' && barangayId !== '') {
      beneficiaryWhere.barangay_id = parseInt(barangayId);
    }

    if (target_category && target_category !== 'All' && target_category !== 'All Categories') {
      const catWhere = buildCategoryWhere(target_category);
      if (catWhere) {
        beneficiaryWhere[Op.and] = beneficiaryWhere[Op.and] || [];
        beneficiaryWhere[Op.and].push(catWhere);
      }
    }

    if (target_sitio && target_sitio !== 'all' && target_sitio !== 'All Sitios') {
      const normSitio = normalizeSitioName(target_sitio);
      beneficiaryWhere[Op.and] = beneficiaryWhere[Op.and] || [];
      beneficiaryWhere[Op.and].push({
        [Op.or]: [
          { sitio: { [Op.like]: `%${target_sitio.trim()}%` } },
          { sitio: { [Op.like]: `%${normSitio}%` } },
        ]
      });
    }

    const allBeneficiaries = await Beneficiary.findAll({
      where: beneficiaryWhere,
      include: [{ model: Barangay, attributes: ['id', 'barangay_name', 'barangay_code'] }],
      order: [['last_name', 'ASC'], ['first_name', 'ASC']],
    });

    // Step 2: Get all active enrollments for this program (if programId provided)
    let enrolledIds = new Set();
    if (programId) {
      const enrollWhere = { program_id: programId, status: 'active' };
      const enrollBenWhere = {};
      if (barangayId && barangayId !== 'all') {
        enrollBenWhere.barangay_id = parseInt(barangayId);
      }
      const enrollments = await Enrollment.findAll({
        where: enrollWhere,
        include: [{
          model: Beneficiary,
          where: enrollBenWhere,
          attributes: ['id'],
        }],
      });
      enrolledIds = new Set(enrollments.map(e => e.beneficiary_id));
    }

    // Step 3: Map beneficiaries with enrollment/qualification status
    const beneficiaries = allBeneficiaries.map(b => {
      const isEnrolled = programId ? enrolledIds.has(b.id) : true;

      // Smart category match check (flexible, matches singular/plural e.g. Senior Citizen & Senior Citizens)
      const categoryMatch = !target_category || target_category === 'All' || target_category === 'All Categories' || isCategoryMatch(b.category, target_category);

      // Program eligibility category check (always matches if no program)
      const programCategoryMatch = !program || !program.eligibility_category ||
        isCategoryMatch(b.category, program.eligibility_category);

      return {
        beneficiary_id: b.id,
        first_name: b.first_name,
        last_name: b.last_name,
        middle_name: b.middle_name,
        category: b.category,
        sitio: b.sitio || null,
        RFID_number: b.RFID_number,
        beneficiary_id_code: b.beneficiary_id_code,
        contact_number: b.contact_number,
        profile_photo: b.profile_picture || b.profile_photo,
        barangay: b.Barangay,
        status: b.status,
        // Qualification flags
        is_enrolled: isEnrolled,
        category_match: categoryMatch && programCategoryMatch,
        // Fully qualified = enrolled AND category matches
        is_qualified: isEnrolled && categoryMatch && programCategoryMatch,
        disqualify_reason: !isEnrolled
          ? 'Not enrolled in this program'
          : (!categoryMatch || !programCategoryMatch)
            ? 'Category does not match'
            : null,
      };
    });

    const qualifiedCount = beneficiaries.filter(b => b.is_qualified).length;

    // Extract unique available sitios in this barangay / selection
    const sitioMap = new Map();
    allBeneficiaries.forEach(b => {
      const raw = String(b.sitio || '').trim();
      if (!raw) return;
      const key = normalizeSitioName(raw) || raw.toLowerCase();
      if (!sitioMap.has(key)) {
        sitioMap.set(key, { sitio: raw, count: 0 });
      }
      sitioMap.get(key).count += 1;
    });

    res.json({
      success: true,
      data: beneficiaries,
      total: beneficiaries.length,
      qualified_count: qualifiedCount,
      available_sitios: Array.from(sitioMap.values()),
      program_name: program ? program.name : (target_category ? `${target_category} Distribution` : 'Direct Aid Distribution'),
    });
  } catch (error) {
    next(error);
  }
});

// ── GET /events/:id/count-eligible ── Count eligible beneficiaries for a draft event
// This allows staff to preview how many beneficiaries will be included BEFORE publishing
router.get('/events/:id/count-eligible', authorize('admin', 'staff', 'barangay'), restrictToAssignedBarangay, async (req, res, next) => {
  try {
    const event = await DistributionEvent.findByPk(req.params.id, {
      include: [{ model: BenefitProgram, as: 'Program' }],
    });

    if (!event) {
      return res.status(404).json({ success: false, message: 'Distribution event not found' });
    }

    if ((isMswdoRole(req.user.role) || req.user.role === 'mswdo_staff') && event.agency !== 'MSWDO') {
      return res.status(403).json({ success: false, message: 'Access Denied: MSWDO Admin cannot access DSWD distribution events.' });
    }

    const program = event.Program;
    const beneficiaryWhere = {
      status: 'Approved',
    };
    if (event.barangay_id) {
      beneficiaryWhere.barangay_id = event.barangay_id;
    }

    // Apply category filtering (with smart category matcher)
    const activeCat = event.target_category || program?.eligibility_category;
    if (activeCat && activeCat !== 'All' && activeCat !== 'All Categories') {
      const catWhere = buildCategoryWhere(activeCat);
      if (catWhere) {
        beneficiaryWhere[Op.and] = beneficiaryWhere[Op.and] || [];
        beneficiaryWhere[Op.and].push(catWhere);
      }
    }

    // Apply sitio filtering
    if (event.target_sitio && event.target_sitio !== 'all' && event.target_sitio !== 'All Sitios') {
      const normSitio = normalizeSitioName(event.target_sitio);
      beneficiaryWhere[Op.and] = beneficiaryWhere[Op.and] || [];
      beneficiaryWhere[Op.and].push({
        [Op.or]: [
          { sitio: { [Op.like]: `%${event.target_sitio.trim()}%` } },
          { sitio: { [Op.like]: `%${normSitio}%` } },
        ]
      });
    }

    // Get eligible beneficiaries (program enrollments OR direct sector beneficiaries)
    let eligibleCount = 0;
    if (event.program_id) {
      const enrollments = await Enrollment.findAll({
        where: { program_id: event.program_id, status: 'active' },
        include: [{ model: Beneficiary, where: beneficiaryWhere }],
      });
      eligibleCount = enrollments.length;
    } else {
      eligibleCount = await Beneficiary.count({ where: beneficiaryWhere });
    }

    const amountPerBeneficiary = parseFloat(event.amount_per_beneficiary);
    const totalRequired = amountPerBeneficiary * eligibleCount;
    const rawBudget = parseFloat(event.budget || 0);
    const availableBudget = rawBudget > 0 ? rawBudget : totalRequired;
    const budgetSufficient = totalRequired <= availableBudget;

    res.json({
      success: true,
      data: {
        event_id: event.id,
        program_name: program ? program.name : (event.title || 'Municipal Aid Distribution'),
        eligible_count: eligibleCount,
        amount_per_beneficiary: amountPerBeneficiary,
        total_required: totalRequired,
        available_budget: availableBudget,
        budget_sufficient: budgetSufficient,
        budget_deficit: budgetSufficient ? 0 : totalRequired - availableBudget,
      },
    });
  } catch (error) {
    next(error);
  }
});

// ── POST /events ── Create a distribution event (Admin only)
router.post('/events', authorize('admin'), async (req, res, next) => {
  try {
    console.log('[CREATE EVENT] Request body:', req.body);
    console.log('[CREATE EVENT] User:', req.user.role, req.user.id);

    const {
      title,
      program_id,
      barangay_id,
      target_sitio,
      distribution_date,
      amount_per_beneficiary,
      budget,
      venue,
      benefit_type: reqBenefitType,
      item_name: reqItemName,
      item_quantity: reqItemQuantity,
      item_unit: reqItemUnit,
    } = req.body;

    const isSectorRole = isMswdoRole(req.user.role);
    const missingFields = [];
    if (!title) missingFields.push('title');
    if (!isSectorRole && !program_id) missingFields.push('program_id');
    if (!distribution_date) missingFields.push('distribution_date');

    let program = null;
    if (program_id) {
      program = await BenefitProgram.findByPk(program_id);
      if (!program) {
        console.error('[CREATE EVENT] Program not found:', program_id);
        return res.status(404).json({
          success: false,
          message: `Program with ID ${program_id} not found`,
        });
      }
      if (isSectorRole && program.agency !== 'MSWDO') {
        return res.status(403).json({
          success: false,
          message: 'Access Denied (403 Forbidden): MSWDO Admin cannot create distribution events for DSWD programs. Only MSWDO municipal programs are permitted.',
        });
      }
    }

    // Amount per beneficiary is optional (defaults to 0 for in-kind, food packs, assistive devices, or non-cash aid)
    const parsedAmount = parseFloat(amount_per_beneficiary);
    const hasValidAmount = !isNaN(parsedAmount) && parsedAmount > 0;
    const finalAmount = hasValidAmount ? parsedAmount : 0;

    // Determine if this program / event is non-cash / in-kind
    const progOrTitle = program ? program.name : title;
    const isExplicitNonCash = isNonCashProgram(progOrTitle, reqBenefitType || (program ? program.benefit_type : 'Cash'));
    const isNonCash = isExplicitNonCash || !hasValidAmount || (reqBenefitType && reqBenefitType.toLowerCase() !== 'cash');
    const nonCashDetails = isNonCash ? getNonCashDetails(progOrTitle) : null;

    if (missingFields.length > 0) {
      console.error('[CREATE EVENT] Missing required fields:', missingFields);
      return res.status(400).json({
        success: false,
        message: `Missing required fields: ${missingFields.join(', ')}`,
        missing_fields: missingFields,
      });
    }

    // Validate barangay if provided (null/all means municipality-wide)
    let parsedBarangayId = null;
    if (barangay_id && barangay_id !== 'all' && barangay_id !== '') {
      parsedBarangayId = parseInt(barangay_id);
      const barangay = await Barangay.findByPk(parsedBarangayId);
      if (!barangay) {
        console.error('[CREATE EVENT] Barangay not found:', parsedBarangayId);
        return res.status(404).json({
          success: false,
          message: `Barangay with ID ${parsedBarangayId} not found`,
        });
      }
    }

    let finalBudget = hasValidAmount ? parseFloat(budget || 0) : 0;
    if (isNaN(finalBudget) || finalBudget < 0) {
      finalBudget = 0;
    }

    // Validate date
    const distDate = new Date(distribution_date);
    if (isNaN(distDate.getTime())) {
      console.error('[CREATE EVENT] Invalid date:', distribution_date);
      return res.status(400).json({
        success: false,
        message: 'Invalid distribution date format',
      });
    }

    console.log('[CREATE EVENT] Validation passed, creating event (isNonCash:', isNonCash, ')...');

    const agency = isMswdoRole(req.user.role) ? 'MSWDO' : 'DSWD';
    let finalTargetCategory = req.body.target_category || (program ? program.eligibility_category : null);
    if (isSeniorRole(req.user.role)) {
      finalTargetCategory = 'Senior Citizens (Social Pension)';
    } else if (isPwdRole(req.user.role)) {
      finalTargetCategory = 'Persons with Disabilities (PWD)';
    }

    const eventPayload = {
      ...req.body,
      program_id: program ? program.id : null,
      barangay_id: parsedBarangayId,
      target_category: finalTargetCategory,
      target_sitio: (target_sitio && target_sitio !== 'all' && target_sitio !== 'All Sitios') ? target_sitio.trim() : null,
      agency,
      created_by: req.user.id,
      claiming_mode: isMswdoRole(req.user.role) ? 'physical_rfid' : (req.body.claiming_mode || 'physical_rfid'),
      benefit_type: (hasValidAmount && (!reqBenefitType || reqBenefitType === 'Cash')) ? 'Cash' : (reqBenefitType || (isNonCash ? (nonCashDetails?.type || 'In-Kind') : 'In-Kind')),
      item_name: isNonCash ? (reqItemName || nonCashDetails?.default_item || nonCashDetails?.assistance_type || title || 'In-Kind Package') : null,
      item_quantity: isNonCash ? (parseInt(reqItemQuantity, 10) || 1) : 1,
      item_unit: isNonCash ? (reqItemUnit || 'package') : null,
      amount_per_beneficiary: finalAmount,
      venue: venue && venue.trim() ? venue.trim() : null,
      budget: finalBudget,
      status: 'draft',
      total_beneficiaries: 0,
      total_released: 0,
      total_amount_released: 0,
    };

    let event;
    try {
      event = await DistributionEvent.create(eventPayload);
    } catch (createErr) {
      if (String(createErr.message || '').includes('barangay_id')) {
        try {
          await sequelize.query('SET FOREIGN_KEY_CHECKS = 0');
          await sequelize.query('ALTER TABLE distribution_events MODIFY COLUMN barangay_id INT NULL');
          await sequelize.query('SET FOREIGN_KEY_CHECKS = 1');
          event = await DistributionEvent.create(eventPayload);
        } catch (innerErr) {
          console.warn('[CREATE EVENT] Could not set barangay_id NULL, falling back to first barangay:', innerErr.message);
          const firstBrgy = await Barangay.findOne({ attributes: ['id'] });
          if (firstBrgy) {
            eventPayload.barangay_id = firstBrgy.id;
            event = await DistributionEvent.create(eventPayload);
          } else {
            throw innerErr;
          }
        }
      } else {
        throw createErr;
      }
    }

    console.log('[CREATE EVENT] Event created:', event.id);

    const result = await DistributionEvent.findByPk(event.id, {
      include: [
        { model: BenefitProgram, as: 'Program', attributes: ['id', 'name', 'code'] },
        { model: Barangay, attributes: ['id', 'barangay_name', 'barangay_code'] },
        { model: User, as: 'AssignedStaff', attributes: ['id', 'first_name', 'last_name'] },
      ],
    });

    await AuditLog.create({
      user_id: req.user.id,
      action: `Created distribution event: ${event.title}`,
      module: 'distributions',
    });

    console.log('[CREATE EVENT] Success!');
    res.status(201).json({ success: true, data: result });
  } catch (error) {
    console.error('[CREATE EVENT] Error:', error.message);
    console.error('[CREATE EVENT] Error stack:', error.stack);
    if (error.name === 'SequelizeValidationError' || error.name === 'SequelizeUniqueConstraintError') {
      return res.status(400).json({
        success: false,
        message: 'Validation error: ' + error.message,
        errors: error.errors?.map(e => ({ field: e.path, message: e.message })),
      });
    }
    next(error);
  }
});

// ── PUT /events/:id ── Update a distribution event (Admin only)
router.put('/events/:id', authorize('admin'), async (req, res, next) => {
  try {
    const event = await DistributionEvent.findByPk(req.params.id);
    if (!event) {
      return res.status(404).json({ success: false, message: 'Distribution event not found' });
    }
    if ((isMswdoRole(req.user.role) || req.user.role === 'mswdo_staff') && event.agency !== 'MSWDO') {
      return res.status(403).json({ success: false, message: 'Access Denied (403 Forbidden): MSWDO Admin cannot edit DSWD distribution events.' });
    }
    if (event.status !== 'draft') {
      return res.status(400).json({ success: false, message: 'Only draft events can be edited' });
    }
    await event.update(req.body);

    const result = await DistributionEvent.findByPk(event.id, {
      include: [
        { model: BenefitProgram, as: 'Program', attributes: ['id', 'name', 'code'] },
        { model: Barangay, attributes: ['id', 'barangay_name', 'barangay_code'] },
        { model: User, as: 'AssignedStaff', attributes: ['id', 'first_name', 'last_name'] },
      ],
    });

    res.json({ success: true, data: result });
  } catch (error) {
    next(error);
  }
});

// ── POST /events/:id/publish ── Publish a distribution event (Admin only)
// Validates budget, generates transactions, notifies staff & beneficiaries
router.post('/events/:id/publish', authorize('admin'), async (req, res, next) => {
  const transaction = await sequelize.transaction();

  try {
    console.log('[PUBLISH EVENT] Request for event ID:', req.params.id);
    console.log('[PUBLISH EVENT] User:', req.user.role, req.user.id);

    const event = await DistributionEvent.findByPk(req.params.id, {
      include: [{ model: BenefitProgram, as: 'Program' }],
      transaction,
    });

    if (!event) {
      console.error('[PUBLISH EVENT] Event not found:', req.params.id);
      await transaction.rollback();
      return res.status(404).json({ success: false, message: 'Distribution event not found' });
    }

    if ((isMswdoRole(req.user.role) || req.user.role === 'mswdo_staff') && event.agency !== 'MSWDO') {
      await transaction.rollback();
      return res.status(403).json({ success: false, message: 'Access Denied (403 Forbidden): MSWDO Admin cannot publish DSWD distribution events.' });
    }

    console.log('[PUBLISH EVENT] Event found:', {
      id: event.id,
      title: event.title,
      status: event.status,
      program_id: event.program_id,
      barangay_id: event.barangay_id,
      assigned_staff_id: event.assigned_staff_id,
      budget: event.budget,
      amount_per_beneficiary: event.amount_per_beneficiary,
      target_category: event.target_category,
    });

    if (event.status !== 'draft') {
      console.error('[PUBLISH EVENT] Event is not draft, current status:', event.status);
      await transaction.rollback();
      return res.status(400).json({ success: false, message: 'Only draft events can be published' });
    }

    // Staff validation - MUST assign staff before publishing
    if (!event.assigned_staff_id) {
      console.error('[PUBLISH EVENT] No staff assigned');
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message: 'Please assign a Barangay Staff member before publishing this distribution event.'
      });
    }

    console.log('[PUBLISH EVENT] Staff assigned:', event.assigned_staff_id);

    // Load eligible beneficiaries automatically based on program and barangay
    const program = event.Program;
    console.log('[PUBLISH EVENT] Program:', {
      id: program?.id,
      name: program?.name,
      eligibility_category: program?.eligibility_category,
    });

    const enrollmentWhere = { program_id: event.program_id, status: 'active' };
    const beneficiaryWhere = {
      status: 'Approved',
    };
    if (event.barangay_id) {
      beneficiaryWhere.barangay_id = event.barangay_id;
    }

    // Apply smart category filtering:
    const activePublishCat = event.target_category || program?.eligibility_category;
    if (activePublishCat && activePublishCat !== 'All' && activePublishCat !== 'All Categories') {
      const catWhere = buildCategoryWhere(activePublishCat);
      if (catWhere) {
        beneficiaryWhere[Op.and] = beneficiaryWhere[Op.and] || [];
        beneficiaryWhere[Op.and].push(catWhere);
      }
      console.log('[PUBLISH EVENT] Using smart category filter:', activePublishCat);
    }

    // Apply sitio filtering:
    if (event.target_sitio && event.target_sitio !== 'all' && event.target_sitio !== 'All Sitios') {
      const normSitio = normalizeSitioName(event.target_sitio);
      beneficiaryWhere[Op.and] = beneficiaryWhere[Op.and] || [];
      beneficiaryWhere[Op.and].push({
        [Op.or]: [
          { sitio: { [Op.like]: `%${event.target_sitio.trim()}%` } },
          { sitio: { [Op.like]: `%${normSitio}%` } },
        ]
      });
      console.log('[PUBLISH EVENT] Using target_sitio filter:', event.target_sitio);
    }

    console.log('[PUBLISH EVENT] Querying enrollments with:', {
      enrollmentWhere,
      beneficiaryWhere,
    });

    let eligibleBeneficiariesList = [];
    if (event.program_id) {
      const enrollments = await Enrollment.findAll({
        where: enrollmentWhere,
        include: [{ model: Beneficiary, where: beneficiaryWhere }],
        transaction,
      });
      eligibleBeneficiariesList = enrollments.map(e => e.Beneficiary).filter(Boolean);
    } else {
      eligibleBeneficiariesList = await Beneficiary.findAll({
        where: beneficiaryWhere,
        transaction,
      });
    }

    console.log('[PUBLISH EVENT] Found eligible beneficiaries:', eligibleBeneficiariesList.length);

    if (eligibleBeneficiariesList.length === 0) {
      console.error('[PUBLISH EVENT] No eligible beneficiaries found');
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message: 'No eligible beneficiaries found for this event. Please check category and beneficiary approval status in this barangay.',
        debug: {
          program_id: event.program_id,
          barangay_id: event.barangay_id,
          target_category: event.target_category,
          program_eligibility: program?.eligibility_category,
        }
      });
    }

    // Calculate budget requirements
    const eligibleCount = eligibleBeneficiariesList.length;
    const amountPerBeneficiary = parseFloat(event.amount_per_beneficiary || 0);
    const hasCashAmount = !isNaN(amountPerBeneficiary) && amountPerBeneficiary > 0;
    const totalRequired = hasCashAmount ? (amountPerBeneficiary * eligibleCount) : 0;
    let availableBudget = parseFloat(event.budget || 0);

    // If budget was not explicitly set or is 0, automatically set availableBudget to match totalRequired
    if (availableBudget <= 0 && hasCashAmount) {
      availableBudget = totalRequired;
    }

    // Determine if this program is non-cash / in-kind
    const isNonCash = !hasCashAmount || isNonCashProgram(program ? program.name : event.title, event.benefit_type) || event.benefit_type !== 'Cash';
    const nonCashDetails = isNonCash ? getNonCashDetails(program ? program.name : event.title) : null;
    const itemDisplayName = event.item_name || nonCashDetails?.default_item || event.title || 'In-Kind Goods / Service';

    // Generate transactions WITH retroactive payment calculation (for cash only)
    const models = { DistributionEvent, DistributionTransaction, Enrollment, BenefitProgram, Barangay, Beneficiary };
    const transactions = [];
    let totalRetroAmount = 0;

    for (let i = 0; i < eligibleBeneficiariesList.length; i++) {
      const beneficiary = eligibleBeneficiariesList[i];
      const beneficiaryId = beneficiary.id;

      let retro = { retro_amount: 0, retro_periods: 0, retro_details: [] };
      if (!isNonCash) {
        // Calculate retroactive payment for this beneficiary whenever cash/money is involved
        retro = await calculateRetroForBeneficiary({
          beneficiaryId,
          programId: event.program_id || null,
          targetCategory: activePublishCat || event.target_category || program?.eligibility_category || null,
          currentEventId: event.id,
          amountPerBeneficiary: parseFloat(event.amount_per_beneficiary),
          models,
          transaction,
        });
        totalRetroAmount += retro.retro_amount;
      }

      // Determine disbursement type based on beneficiary's payout preference, verification, and event claiming mode
      // Digital payout (GCash/Maya/Bank) is strictly and exclusively for 4Ps beneficiaries.
      // Senior Citizens, PWD, and all MSWDO events are strictly Cash OTC / Physical claiming (cash_otc).
      const benCat = String(beneficiary.category || '').toLowerCase();
      const isBen4Ps = benCat.includes('4ps') || benCat.includes('pantawid');
      const isMswdoEvent = event.agency === 'MSWDO' || ['mswdo_admin', 'mswdo_staff', 'senior_citizen_admin', 'pwd_admin'].includes(req.user?.role);
      const isPhysicalOnlyEvent = isMswdoEvent || event.claiming_mode === 'physical_rfid' || !isBen4Ps;
      const isDigitalReady = !isNonCash
        && !isPhysicalOnlyEvent
        && isBen4Ps
        && event.claiming_mode === 'direct_ewallet'
        && beneficiary.payout_preference === 'digital'
        && beneficiary.account_verification_status === 'verified'
        && beneficiary.payout_provider
        && beneficiary.payout_account_number;

      transactions.push({
        transaction_number: generateTransactionNumber(event.id, i + 1),
        distribution_event_id: event.id,
        beneficiary_id: beneficiaryId,
        amount: isNonCash ? 0 : event.amount_per_beneficiary,
        item_name: isNonCash ? itemDisplayName : null,
        item_quantity: isNonCash ? (event.item_quantity || 1) : 1,
        retro_amount: retro.retro_amount,
        retro_periods: retro.retro_periods,
        retro_details: retro.retro_details.length > 0 ? JSON.stringify(retro.retro_details) : null,
        status: 'pending',
        disbursement_type: isNonCash ? 'in_kind' : (isDigitalReady ? 'digital' : 'cash_otc'),
        payout_provider: isDigitalReady ? beneficiary.payout_provider : null,
      });
    }

    // Calculate total including retro amounts
    const totalWithRetro = isNonCash ? 0 : (totalRequired + totalRetroAmount);
    // Auto-set availableBudget to match totalWithRetro so manual budget constraint is not required
    if (isNonCash) {
      availableBudget = 0;
    } else if (parseFloat(event.budget || 0) <= 0 || availableBudget < totalWithRetro) {
      availableBudget = totalWithRetro;
    }

    console.log('[PUBLISH EVENT] Retro summary:', {
      isNonCash,
      totalRetroAmount,
      beneficiariesWithRetro: transactions.filter(t => t.retro_periods > 0).length,
      totalWithRetro,
    });

    // Create distribution batch
    await DistributionTransaction.bulkCreate(transactions, { transaction });

    // Update event status and save exact total budget
    await event.update({
      status: 'scheduled',
      total_beneficiaries: eligibleCount,
      budget: totalWithRetro,
      published_at: new Date(),
    }, { transaction });

    // ── Notify assigned staff ──
    const assignedStaff = await User.findByPk(event.assigned_staff_id);
    if (assignedStaff) {
      await Notification.create({
        user_id: event.assigned_staff_id,
        title: 'New Distribution Event Assigned',
        message: `You have been assigned to conduct "${event.title}" scheduled for ${event.distribution_date} at ${event.venue || 'the designated venue'}. ${eligibleCount} beneficiaries are enrolled.`,
        type: 'distribution',
        reference_id: event.id,
        reference_type: 'DistributionEvent',
        is_read: false,
      }, { transaction });
    }

    // ── Notify all eligible beneficiaries (In-App + PhilSMS) ──
    const smsPayloads = [];
    const notificationPromises = eligibleBeneficiariesList.map(async (b, idx) => {
      const txn = transactions[idx];
      const regularAmt = parseFloat(event.amount_per_beneficiary);
      const retroAmt = txn ? parseFloat(txn.retro_amount || 0) : 0;
      const totalPayout = regularAmt + retroAmt;
      const retroMsg = (txn && txn.retro_periods > 0)
        ? ` (Includes ₱${retroAmt.toLocaleString('en-PH', { minimumFractionDigits: 2 })} retroactive pay for ${txn.retro_periods} missed period(s))`
        : '';

      const notifTitle = isNonCash ? 'Upcoming In-Kind Distribution / Service' : 'Upcoming Benefit Distribution';
      const progNameDisplay = program ? program.name : event.title;
      const agencyDisplay = event.agency || (program ? program.agency : 'MSWDO');
      const notifMessage = isNonCash
        ? `You are scheduled to receive ${itemDisplayName} from "${progNameDisplay}" on ${event.distribution_date} at ${event.venue || 'the designated venue'}. Please bring a valid ID for verification.`
        : `You are scheduled to receive ₱${totalPayout.toLocaleString('en-PH', { minimumFractionDigits: 2 })}${retroMsg} from "${progNameDisplay}" on ${event.distribution_date} at ${event.venue || 'the designated venue'}. Please bring a valid ID for verification.`;

      const fullName = [b.first_name, b.middle_name, b.last_name].filter(Boolean).join(' ') || 'Beneficiary';
      const officeBrand = getOfficeBrand(req.user?.role || event.target_category || event.agency || 'MSWDO');
      const smsMessage = isNonCash
        ? `[${officeBrand}]: Magandang araw ${fullName}! Kayo po ay naka-schedule na tumanggap ng ${itemDisplayName} mula sa programang "${progNameDisplay}" (${event.title}) sa ${event.distribution_date} sa ${event.venue || 'Barangay Hall'}. Magdala po ng valid ID at EBMS ID/QR.`
        : `[${officeBrand}]: Magandang araw ${fullName}! Kayo po ay naka-schedule na tumanggap ng ₱${totalPayout.toLocaleString('en-PH', { minimumFractionDigits: 2 })}${retroMsg} mula sa programang "${progNameDisplay}" (${event.title}) sa ${event.distribution_date} sa ${event.venue || 'Barangay Hall'}. Magdala po ng valid ID at EBMS ID/QR.`;

      smsPayloads.push({
        beneficiary_id: b.id,
        announcement_id: null,
        notification_type: `dist_event_${event.id}`,
        phone_number: b.contact_number || null,
        message: smsMessage,
        status: 'queued',
      });

      if (b.user_id) {
        return Notification.create({
          user_id: b.user_id,
          title: notifTitle,
          message: notifMessage,
          type: 'distribution',
          reference_id: event.id,
          reference_type: 'DistributionEvent',
          is_read: false,
        }, { transaction });
      }
    });

    await Promise.all(notificationPromises);

    if (smsPayloads.length > 0) {
      await SMSNotification.bulkCreate(smsPayloads, { transaction });
    }

    // Create audit log
    await AuditLog.create({
      user_id: req.user.id,
      action: isNonCash
        ? `Published in-kind distribution event: ${event.title} with ${eligibleCount} beneficiaries (${itemDisplayName})`
        : `Published distribution event: ${event.title} with ${eligibleCount} beneficiaries (₱${totalWithRetro.toLocaleString('en-PH', { minimumFractionDigits: 2 })} total with retro)`,
      module: 'distributions',
      details: JSON.stringify({
        event_id: event.id,
        program_id: event.program_id,
        barangay_id: event.barangay_id,
        eligible_count: eligibleCount,
        regular_total: totalRequired,
        retro_total: totalRetroAmount,
        total_budget: totalWithRetro,
      }),
    }, { transaction });

    await transaction.commit();

    if (smsPayloads.length > 0) {
      processQueuedSms().catch((err) => {
        console.error('[PUBLISH EVENT SMS] Error dispatching queued SMS:', err.message);
      });
    }

    console.log('[PUBLISH EVENT] Transaction committed successfully');

    // Reload event with associations
    const result = await DistributionEvent.findByPk(event.id, {
      include: [
        { model: BenefitProgram, as: 'Program', attributes: ['id', 'name', 'code'] },
        { model: Barangay, attributes: ['id', 'barangay_name', 'barangay_code'] },
        { model: User, as: 'AssignedStaff', attributes: ['id', 'first_name', 'last_name'] },
      ],
    });

    console.log('[PUBLISH EVENT] Success! Published event:', {
      id: result.id,
      title: result.title,
      status: result.status,
      total_beneficiaries: result.total_beneficiaries,
    });

    res.json({
      success: true,
      data: result,
      message: `Distribution event published successfully! ${eligibleCount} beneficiaries will be notified.`,
      summary: {
        total_beneficiaries: eligibleCount,
        total_budget_allocated: totalWithRetro.toFixed(2),
        regular_budget: totalRequired.toFixed(2),
        retro_budget: totalRetroAmount.toFixed(2),
        beneficiaries_with_retro: transactions.filter(t => t.retro_periods > 0).length,
        amount_per_beneficiary: amountPerBeneficiary.toFixed(2),
      }
    });
  } catch (error) {
    console.error('[PUBLISH EVENT] Error:', error.message);
    console.error('[PUBLISH EVENT] Error stack:', error.stack);
    await transaction.rollback();
    next(error);
  }
});

// ── GET /events/:id/retro-preview ── Preview retroactive payment calculation
router.get('/events/:id/retro-preview', authorize('admin', 'staff', 'barangay'), restrictToAssignedBarangay, async (req, res, next) => {
  try {
    const event = await DistributionEvent.findByPk(req.params.id, {
      include: [
        { model: BenefitProgram, as: 'Program' },
        { model: Barangay },
      ],
    });

    if (!event) {
      return res.status(404).json({ success: false, message: 'Distribution event not found' });
    }

    if ((isMswdoRole(req.user.role) || req.user.role === 'mswdo_staff') && event.agency !== 'MSWDO') {
      return res.status(403).json({ success: false, message: 'Access Denied: MSWDO Admin cannot preview DSWD distribution events.' });
    }

    const models = { DistributionEvent, DistributionTransaction, Enrollment, BenefitProgram, Barangay, Beneficiary };

    // If transactions already exist for this event (already published)
    const existingTxns = await DistributionTransaction.findAll({
      where: { distribution_event_id: event.id },
      include: [
        {
          model: Beneficiary,
          attributes: ['id', 'first_name', 'last_name', 'RFID_number', 'beneficiary_id_code'],
        },
      ],
    });

    if (existingTxns.length > 0) {
      let totalRetroAmount = 0;
      let beneficiariesWithRetro = 0;
      const retroBreakdown = [];

      for (const txn of existingTxns) {
        const retroAmt = parseFloat(txn.retro_amount || 0);
        if (txn.retro_periods > 0 || retroAmt > 0) {
          beneficiariesWithRetro += 1;
          totalRetroAmount += retroAmt;
          retroBreakdown.push({
            beneficiary_id: txn.beneficiary_id,
            beneficiary_name: txn.Beneficiary
              ? `${txn.Beneficiary.first_name} ${txn.Beneficiary.last_name}`
              : `Beneficiary #${txn.beneficiary_id}`,
            beneficiary_code: txn.Beneficiary?.beneficiary_id_code,
            retro_amount: retroAmt,
            retro_periods: txn.retro_periods || 0,
            retro_details: txn.retro_details ? (typeof txn.retro_details === 'string' ? JSON.parse(txn.retro_details) : txn.retro_details) : [],
            regular_amount: parseFloat(txn.amount),
            total_payout: parseFloat(txn.amount) + retroAmt,
          });
        }
      }

      const regularTotal = existingTxns.reduce((sum, t) => sum + parseFloat(t.amount), 0);
      const grandTotal = regularTotal + totalRetroAmount;
      const availableBudget = parseFloat(event.budget || 0);

      return res.json({
        success: true,
        data: {
          is_published: true,
          total_beneficiaries: existingTxns.length,
          beneficiaries_with_retro: beneficiariesWithRetro,
          beneficiaries_without_retro: existingTxns.length - beneficiariesWithRetro,
          regular_total: Math.round(regularTotal * 100) / 100,
          retro_total: Math.round(totalRetroAmount * 100) / 100,
          grand_total: Math.round(grandTotal * 100) / 100,
          available_budget: availableBudget,
          budget_sufficient: grandTotal <= availableBudget,
          deficit: grandTotal > availableBudget ? Math.round((grandTotal - availableBudget) * 100) / 100 : 0,
          amount_per_beneficiary: parseFloat(event.amount_per_beneficiary),
          retro_breakdown: retroBreakdown,
        },
      });
    }

    // Event is still in draft: calculate dynamically based on eligible beneficiaries
    const program = event.Program || (event.program_id ? await BenefitProgram.findByPk(event.program_id) : null);
    const amountPerBeneficiary = parseFloat(event.amount_per_beneficiary || 0);
    const hasCashAmount = !isNaN(amountPerBeneficiary) && amountPerBeneficiary > 0;
    const isNonCash = !hasCashAmount || isNonCashProgram(program ? program.name : event.title, event.benefit_type) || event.benefit_type !== 'Cash';

    // Build beneficiary search criteria matching publish logic
    const activeCat = event.target_category || (program ? program.eligibility_category : null);
    const beneficiaryWhere = {
      barangay_id: event.barangay_id,
      status: 'Approved',
    };

    if (activeCat && activeCat !== 'All' && activeCat !== 'All Categories') {
      const catWhere = buildCategoryWhere(activeCat);
      if (catWhere) {
        beneficiaryWhere[Op.and] = beneficiaryWhere[Op.and] || [];
        beneficiaryWhere[Op.and].push(catWhere);
      }
    }

    if (event.target_sitio && event.target_sitio !== 'all' && event.target_sitio !== 'All Sitios') {
      const normSitio = normalizeSitioName(event.target_sitio);
      beneficiaryWhere[Op.and] = beneficiaryWhere[Op.and] || [];
      beneficiaryWhere[Op.and].push({
        [Op.or]: [
          { sitio: { [Op.like]: `%${event.target_sitio.trim()}%` } },
          { sitio: { [Op.like]: `%${normSitio}%` } },
        ]
      });
    }

    let eligibleBeneficiaries = [];
    if (event.program_id) {
      const enrollments = await Enrollment.findAll({
        where: {
          program_id: event.program_id,
          status: 'active',
        },
        include: [{ model: Beneficiary, where: beneficiaryWhere }],
      });
      eligibleBeneficiaries = enrollments.map(e => e.Beneficiary).filter(Boolean);
    } else {
      eligibleBeneficiaries = await Beneficiary.findAll({
        where: beneficiaryWhere,
      });
    }

    if (isNonCash || !hasCashAmount) {
      const regularTotal = 0;
      const rawBudget = parseFloat(event.budget || 0);
      return res.json({
        success: true,
        data: {
          event_id: event.id,
          total_eligible: eligibleBeneficiaries.length,
          total_beneficiaries: eligibleBeneficiaries.length,
          beneficiaries_with_retro: 0,
          beneficiaries_without_retro: eligibleBeneficiaries.length,
          total_regular_amount: regularTotal,
          regular_total: regularTotal,
          total_retro_amount: 0,
          retro_total: 0,
          grand_total_required: regularTotal,
          grand_total: regularTotal,
          available_budget: rawBudget,
          budget_sufficient: true,
          deficit: 0,
          amount_per_beneficiary: 0,
          retro_breakdown: [],
          is_published: false,
        },
      });
    }

    const preview = await calculateRetroPreview({
      eventId: event.id,
      programId: event.program_id || null,
      targetCategory: activeCat || null,
      beneficiaries: eligibleBeneficiaries,
      amountPerBeneficiary,
      models,
    });

    const setBudget = parseFloat(event.budget || 0);
    const availableBudget = setBudget > 0 ? setBudget : preview.grand_total;
    preview.available_budget = availableBudget;
    preview.budget_sufficient = preview.grand_total <= availableBudget;
    preview.deficit = preview.grand_total > availableBudget ? Math.round((preview.grand_total - availableBudget) * 100) / 100 : 0;
    preview.is_published = false;

    res.json({
      success: true,
      data: preview,
    });
  } catch (error) {
    next(error);
  }
});

// ── PATCH /events/:id/status ── Transition event status
router.patch('/events/:id/status', authorize('admin', 'staff', 'barangay'), restrictToAssignedBarangay, async (req, res, next) => {
  try {
    const event = await DistributionEvent.findByPk(req.params.id);
    if (!event) {
      return res.status(404).json({ success: false, message: 'Distribution event not found' });
    }

    if ((isMswdoRole(req.user.role) || req.user.role === 'mswdo_staff') && event.agency !== 'MSWDO') {
      return res.status(403).json({ success: false, message: 'Access Denied: MSWDO Admin cannot update DSWD distribution events.' });
    }

    const { status } = req.body;
    const validTransitions = {
      draft: ['scheduled'],
      scheduled: ['ongoing'],
      ongoing: ['completed'],
      completed: ['archived'],
    };

    if (!validTransitions[event.status]?.includes(status)) {
      return res.status(400).json({
        success: false,
        message: `Cannot transition from "${event.status}" to "${status}"`,
      });
    }

    const updateData = { status };
    if (status === 'ongoing') {
      updateData.started_at = new Date();
    }
    if (status === 'completed') {
      updateData.completed_at = new Date();
    }

    await event.update(updateData);

    await AuditLog.create({
      user_id: req.user.id,
      action: `Changed distribution event "${event.title}" status to ${status}`,
      module: 'distributions',
      details: JSON.stringify({ event_id: event.id, old_status: event.status, new_status: status }),
    });

    res.json({ success: true, data: event, message: `Distribution event status updated to ${status}` });
  } catch (error) {
    next(error);
  }
});

// ── POST /events/:id/start-session ── Start distribution session (Staff only)
router.post('/events/:id/start-session', authorize('admin', 'staff', 'barangay'), restrictToAssignedBarangay, async (req, res, next) => {
  try {
    const event = await DistributionEvent.findByPk(req.params.id);
    if (!event) {
      return res.status(404).json({ success: false, message: 'Distribution event not found' });
    }

    if ((isMswdoRole(req.user.role) || req.user.role === 'mswdo_staff') && event.agency !== 'MSWDO') {
      return res.status(403).json({ success: false, message: 'Access Denied: MSWDO Admin cannot start session for DSWD distribution events.' });
    }

    if (event.status === 'completed') {
      return res.status(400).json({
        success: false,
        message: 'This distribution session has been ended and cannot be restarted.'
      });
    }

    if (event.status !== 'scheduled' && event.status !== 'ongoing') {
      return res.status(400).json({
        success: false,
        message: 'Only scheduled events can start a distribution session'
      });
    }

    // Transition to ongoing if scheduled
    if (event.status === 'scheduled') {
      await event.update({
        status: 'ongoing',
        started_at: new Date(),
      });
    }

    // Auto-disburse pending digital payouts upon starting session so digital beneficiaries are credited immediately
    try {
      const pendingDigitalTxns = await DistributionTransaction.findAll({
        where: {
          distribution_event_id: event.id,
          disbursement_type: 'digital',
          status: 'pending',
        },
        include: [{ model: Beneficiary }],
      });

      if (pendingDigitalTxns.length > 0) {
        console.log(`[START SESSION] Auto-disbursing ${pendingDigitalTxns.length} digital payouts for event ${event.id}...`);
        for (let i = 0; i < pendingDigitalTxns.length; i++) {
          const txn = pendingDigitalTxns[i];
          const beneficiary = txn.Beneficiary;
          const provider = txn.payout_provider || beneficiary?.payout_provider || 'GCash';
          const date = new Date();
          const dateStr = `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, '0')}${String(date.getDate()).padStart(2, '0')}`;
          const providerCode = (provider || 'PAY').toUpperCase().replace(/\s+/g, '');
          const random = String(Math.floor(Math.random() * 99999)).padStart(5, '0');
          const refNumber = `${providerCode}-REF-${dateStr}-${String(event.id).padStart(4, '0')}-${random}`;

          await txn.update({
            status: 'released',
            released_at: new Date(),
            released_by_staff_id: req.user.id,
            payout_reference_number: refNumber,
            payout_provider: provider,
            verification_method: 'digital_payout',
          });

          // Cancel previous unclaimed transactions covered by this retroactive payment
          if (txn.retro_details) {
            try {
              const retroItems = typeof txn.retro_details === 'string' ? JSON.parse(txn.retro_details) : txn.retro_details;
              const originalTxnIds = (Array.isArray(retroItems) ? retroItems : [])
                .filter(item => item.type === 'unclaimed' && item.original_transaction_id)
                .map(item => item.original_transaction_id);

              if (originalTxnIds.length > 0) {
                console.log('[START SESSION AUTO-DISBURSE] Cancelling old unclaimed transactions covered by retro:', originalTxnIds);
                await DistributionTransaction.update(
                  {
                    status: 'cancelled',
                    notes: `Cancelled: Retroactive payment auto-disbursed digitally under transaction ${txn.transaction_number} (Event #${event.id})`,
                  },
                  {
                    where: {
                      id: { [Op.in]: originalTxnIds },
                      status: 'pending',
                    },
                  }
                );
              }
            } catch (e) {
              console.error('[START SESSION AUTO-DISBURSE] Error parsing retro_details for cancellation:', e);
            }
          }

          if (beneficiary?.user_id) {
            const regularAmount = parseFloat(txn.amount || 0);
            const retroAmount = parseFloat(txn.retro_amount || 0);
            const totalPayout = regularAmount + retroAmount;
            const retroText = retroAmount > 0 ? ` (kasama ang ₱${retroAmount.toLocaleString('en-PH', { minimumFractionDigits: 2 })} backpay)` : '';
            await Notification.create({
              user_id: beneficiary.user_id,
              title: '💰 Digital Payout Credited',
              message: `Magandang araw ${beneficiary.first_name}! Ang iyong ayuda na ₱${totalPayout.toLocaleString('en-PH', { minimumFractionDigits: 2 })}${retroText} ay matagumpay nang naipasok sa iyong ${provider} account (Ref: ${refNumber}). Paki-confirm sa iyong EBMS portal.`,
              type: 'distribution',
              reference_id: event.id,
            });
          }
        }

        const releasedCount = await DistributionTransaction.count({
          where: { distribution_event_id: event.id, status: 'released' },
        });
        const regularSum = (await DistributionTransaction.sum('amount', {
          where: { distribution_event_id: event.id, status: 'released' },
        })) || 0;
        const retroSum = (await DistributionTransaction.sum('retro_amount', {
          where: { distribution_event_id: event.id, status: 'released' },
        })) || 0;
        await event.update({
          total_released: releasedCount,
          total_amount_released: parseFloat(regularSum) + parseFloat(retroSum),
        });
      }
    } catch (autoDisburseErr) {
      console.error('[START SESSION] Error auto-disbursing digital payouts:', autoDisburseErr);
    }

    await AuditLog.create({
      user_id: req.user.id,
      action: `Started distribution session for "${event.title}"`,
      module: 'distributions',
      details: JSON.stringify({ event_id: event.id }),
    });

    // Reload event to ensure we return the updated status
    await event.reload();

    res.json({
      success: true,
      data: event,
      message: 'Distribution session started. You can now begin verifying and releasing benefits.',
    });
  } catch (error) {
    next(error);
  }
});

// ── POST /events/:id/end-session ── End distribution session (Staff only)
router.post('/events/:id/end-session', authorize('admin', 'staff', 'barangay'), restrictToAssignedBarangay, async (req, res, next) => {
  try {
    const event = await DistributionEvent.findByPk(req.params.id);
    if (!event) {
      return res.status(404).json({ success: false, message: 'Distribution event not found' });
    }

    if ((isMswdoRole(req.user.role) || req.user.role === 'mswdo_staff') && event.agency !== 'MSWDO') {
      return res.status(403).json({ success: false, message: 'Access Denied: MSWDO Admin cannot end session for DSWD distribution events.' });
    }

    if (event.status !== 'ongoing') {
      return res.status(400).json({
        success: false,
        message: 'Only ongoing distribution sessions can be ended'
      });
    }

    // Check transactions status
    const pendingTransactions = await DistributionTransaction.findAll({
      where: { distribution_event_id: event.id, status: 'pending' },
      include: [{ model: Beneficiary, attributes: ['id', 'user_id', 'first_name', 'last_name', 'contact_number'] }],
    });

    const pendingCount = pendingTransactions.length;

    const releasedCount = await DistributionTransaction.count({
      where: { distribution_event_id: event.id, status: 'released' },
    });

    // Once a distribution session ends, set status to completed permanently
    await event.update({
      status: 'completed',
      completed_at: new Date(),
    });

    // Mark previous "Upcoming Benefit Distribution" notifications for this event as read
    await Notification.update(
      { is_read: true },
      {
        where: {
          reference_id: event.id,
          title: { [Op.like]: '%Upcoming%' },
          is_read: false,
        },
      }
    );

    // Create popup notifications for unclaimed beneficiaries
    let notifiedCount = 0;
    const notifPromises = pendingTransactions
      .filter(txn => txn.Beneficiary && txn.Beneficiary.user_id)
      .map(txn => {
        notifiedCount++;
        const amountStr = parseFloat(txn.amount || 0).toLocaleString('en-PH', { minimumFractionDigits: 2 });
        return Notification.create({
          user_id: txn.Beneficiary.user_id,
          title: `Unclaimed Benefit Notice: ${event.title}`,
          message: `Dear ${txn.Beneficiary.first_name}, you have an unclaimed benefit of ₱${amountStr} for "${event.title}". The distribution session has ended. Please visit your Barangay office or contact staff for assistance.`,
          type: 'distribution',
          reference_id: event.id,
          reference_type: 'distribution_event',
          is_read: false,
        });
      });

    await Promise.all(notifPromises);

    await AuditLog.create({
      user_id: req.user.id,
      action: `Ended distribution session for "${event.title}" - ${releasedCount} released, ${pendingCount} pending (${notifiedCount} notifications sent)`,
      module: 'distributions',
      details: JSON.stringify({ event_id: event.id, released: releasedCount, pending: pendingCount, notifications_sent: notifiedCount }),
    });

    res.json({
      success: true,
      data: event,
      message: pendingCount === 0
        ? 'Distribution session completed. All benefits have been released!'
        : `Distribution session ended and locked. ${pendingCount} beneficiary(ies) did not claim and have been notified.`,
      summary: {
        released: releasedCount,
        pending: pendingCount,
        status: 'completed',
        notifications_sent: notifiedCount,
      }
    });
  } catch (error) {
    next(error);
  }
});

// ══════════════════════════════════════════════════
//  DISTRIBUTION TRANSACTIONS
// ══════════════════════════════════════════════════

// ── GET /events/:id/transactions ── List transactions for an event
router.get('/events/:id/transactions', authorize('admin', 'staff', 'barangay', 'beneficiary'), restrictToAssignedBarangay, async (req, res, next) => {
  try {
    const event = await DistributionEvent.findByPk(req.params.id);
    if (!event) {
      return res.status(404).json({ success: false, message: 'Distribution event not found' });
    }

    if ((isMswdoRole(req.user.role) || req.user.role === 'mswdo_staff') && event.agency !== 'MSWDO') {
      return res.status(403).json({ success: false, message: 'Access Denied: MSWDO Admin cannot view transactions for DSWD distribution events.' });
    }

    const where = { distribution_event_id: req.params.id };

    // Beneficiaries can only see their own transactions
    if (req.user.role === 'beneficiary') {
      const beneficiary = await Beneficiary.findOne({ where: { user_id: req.user.id } });
      if (!beneficiary) return res.json({ success: true, data: [] });
      where.beneficiary_id = beneficiary.id;
    }

    const transactions = await DistributionTransaction.findAll({
      where,
      include: [
        {
          model: Beneficiary,
          attributes: ['id', 'first_name', 'last_name', 'middle_name', 'category', 'RFID_number', 'beneficiary_id_code', 'qr_token', 'profile_picture', 'contact_number'],
          include: [{ model: Barangay, attributes: ['id', 'barangay_name'] }],
        },
        { model: User, as: 'ReleasedByStaff', attributes: ['id', 'first_name', 'last_name'] },
      ],
      order: [['created_at', 'ASC']],
    });

    const serializedTransactions = [];
    for (const t of transactions) {
      if (t.Beneficiary && !t.Beneficiary.qr_token) {
        const generatedToken = Beneficiary.generateQrToken
          ? Beneficiary.generateQrToken()
          : require('crypto').randomBytes(16).toString('hex').toUpperCase();
        await Beneficiary.update(
          { qr_token: generatedToken, qr_generated_at: new Date() },
          { where: { id: t.Beneficiary.id }, hooks: false }
        );
        t.Beneficiary.qr_token = generatedToken;
      }
      const plain = t.toJSON();
      if (plain.Beneficiary) {
        plain.Beneficiary.qr_code_token = plain.Beneficiary.qr_token || null;
        plain.Beneficiary.qr_code = plain.Beneficiary.qr_token ? `EBMS-QR:${plain.Beneficiary.qr_token}` : null;
        plain.Beneficiary.profile_photo = plain.Beneficiary.profile_picture || null;
      }
      serializedTransactions.push(plain);
    }

    res.json({ success: true, data: serializedTransactions });
  } catch (error) {
    next(error);
  }
});

// ── POST /events/:id/transactions/:txnId/verify ── Verify a beneficiary
router.post('/events/:id/transactions/:txnId/verify', authorize('admin', 'staff', 'barangay'), restrictToAssignedBarangay, async (req, res, next) => {
  try {
    const txn = await DistributionTransaction.findOne({
      where: { id: req.params.txnId, distribution_event_id: req.params.id },
      include: [
        {
          model: Beneficiary,
          include: [{ model: Barangay, attributes: ['id', 'barangay_name', 'barangay_code'] }],
        },
        {
          model: DistributionEvent,
          as: 'Event',
          include: [
            { model: BenefitProgram, as: 'Program' },
            { model: Barangay, attributes: ['id', 'barangay_name'] }
          ]
        },
      ],
    });

    if (!txn) {
      return res.status(404).json({
        success: false,
        message: 'Transaction not found in this distribution event',
        verified: false,
      });
    }

    // AUTOMATIC VALIDATION CHECKS
    const checks = {
      beneficiary_registered: !!txn.Beneficiary,
      beneficiary_approved: txn.Beneficiary?.status === 'Approved',
      correct_barangay: txn.Beneficiary?.barangay_id === txn.Event?.barangay_id,
      not_yet_claimed: txn.status === 'pending',
      event_is_active: txn.Event?.status === 'ongoing',
      included_in_batch: !!txn.id,
    };

    // Check if already released
    if (txn.status === 'released') {
      return res.status(400).json({
        success: false,
        verified: false,
        message: 'Benefit Already Claimed',
        error_code: 'ALREADY_CLAIMED',
        data: {
          beneficiary_name: `${txn.Beneficiary.first_name} ${txn.Beneficiary.middle_name || ''} ${txn.Beneficiary.last_name}`.trim(),
          transaction_number: txn.transaction_number,
          released_at: txn.released_at,
          amount: txn.amount,
        },
      });
    }

    // Check if beneficiary belongs to correct barangay
    if (!checks.correct_barangay) {
      return res.status(403).json({
        success: false,
        verified: false,
        message: 'Barangay Mismatch',
        error_code: 'WRONG_BARANGAY',
        details: {
          beneficiary_barangay: txn.Beneficiary?.Barangay?.barangay_name,
          event_barangay: txn.Event?.Barangay?.barangay_name,
        },
      });
    }

    // Check if event is ongoing
    if (!checks.event_is_active) {
      return res.status(400).json({
        success: false,
        verified: false,
        message: 'Distribution Session Not Active',
        error_code: 'SESSION_NOT_ACTIVE',
        details: {
          event_status: txn.Event?.status,
          message: 'Please start the distribution session first.',
        },
      });
    }

    const allValid = Object.values(checks).every(Boolean);

    res.json({
      success: true,
      verified: allValid,
      checks,
      data: {
        transaction_id: txn.id,
        transaction_number: txn.transaction_number,
        beneficiary_id: txn.Beneficiary.id,
        beneficiary_name: `${txn.Beneficiary.first_name} ${txn.Beneficiary.middle_name || ''} ${txn.Beneficiary.last_name}`.trim(),
        beneficiary_id_code: txn.Beneficiary.beneficiary_id_code,
        profile_photo: txn.Beneficiary.profile_picture || txn.Beneficiary.profile_photo,
        program_name: txn.Event?.Program?.name,
        amount: parseFloat(txn.amount),
        formatted_amount: `₱${parseFloat(txn.amount).toLocaleString('en-PH', { minimumFractionDigits: 2 })}`,
        regular_amount: parseFloat(txn.amount),
        retro_amount: parseFloat(txn.retro_amount || 0),
        retro_periods: txn.retro_periods || 0,
        retro_details: txn.retro_details ? (typeof txn.retro_details === 'string' ? JSON.parse(txn.retro_details) : txn.retro_details) : [],
        total_payout: parseFloat(txn.amount) + parseFloat(txn.retro_amount || 0),
        formatted_total_payout: `₱${(parseFloat(txn.amount) + parseFloat(txn.retro_amount || 0)).toLocaleString('en-PH', { minimumFractionDigits: 2 })}`,
        formatted_retro_amount: `₱${parseFloat(txn.retro_amount || 0).toLocaleString('en-PH', { minimumFractionDigits: 2 })}`,
        barangay: txn.Beneficiary.Barangay?.barangay_name,
        status: txn.status,
        category: txn.Beneficiary.category,
        RFID_number: txn.Beneficiary.RFID_number,
        contact_number: txn.Beneficiary.contact_number,
        distribution_date: txn.Event?.distribution_date,
        venue: txn.Event?.venue,
      },
    });
  } catch (error) {
    next(error);
  }
});

// ── POST /events/:id/transactions/:txnId/release ── Release benefit
router.post('/events/:id/transactions/:txnId/release', authorize('admin', 'staff', 'barangay', 'mswdo_admin'), restrictToAssignedBarangay, async (req, res, next) => {
  const dbTransaction = await sequelize.transaction();

  try {
    console.log('[RELEASE BENEFIT] Request from user:', req.user.role, req.user.id);
    console.log('[RELEASE BENEFIT] Event ID:', req.params.id, 'Transaction ID:', req.params.txnId);

    const txn = await DistributionTransaction.findOne({
      where: { id: req.params.txnId, distribution_event_id: req.params.id },
      include: [
        { model: Beneficiary },
        { model: DistributionEvent, as: 'Event' }
      ],
      transaction: dbTransaction,
      lock: true, // Prevent duplicate releases
    });

    if (!txn) {
      console.error('[RELEASE BENEFIT] Transaction not found');
      await dbTransaction.rollback();
      return res.status(404).json({ success: false, message: 'Transaction not found' });
    }

    console.log('[RELEASE BENEFIT] Transaction found:', {
      id: txn.id,
      status: txn.status,
      beneficiary: `${txn.Beneficiary?.first_name} ${txn.Beneficiary?.last_name}`,
      amount: txn.amount,
    });

    // Prevent duplicate release
    if (txn.status === 'released') {
      console.error('[RELEASE BENEFIT] Already released');
      await dbTransaction.rollback();
      return res.status(400).json({
        success: false,
        message: 'Benefit already released for this transaction',
        error_code: 'ALREADY_RELEASED',
        details: {
          released_at: txn.released_at,
          transaction_number: txn.transaction_number,
        }
      });
    }

    // Verify event is ongoing
    if (txn.Event.status !== 'ongoing') {
      console.error('[RELEASE BENEFIT] Event not ongoing, status:', txn.Event.status);
      await dbTransaction.rollback();
      return res.status(400).json({
        success: false,
        message: 'Distribution session is not active. Please start the session first.',
        error_code: 'SESSION_NOT_ACTIVE',
      });
    }

    const { signature_data, photo_proof, verification_method, notes } = req.body;

    console.log('[RELEASE BENEFIT] Request body:', {
      has_signature: !!signature_data,
      has_photo: !!photo_proof,
      verification_method,
    });

    // Validate signature or photo proof is provided
    if (!signature_data && !photo_proof) {
      console.error('[RELEASE BENEFIT] No signature or photo proof provided');
      await dbTransaction.rollback();
      return res.status(400).json({
        success: false,
        message: 'Please provide either a digital signature or photo proof of receipt'
      });
    }

    console.log('[RELEASE BENEFIT] Updating transaction status to released...');

    // Update transaction status
    await txn.update({
      status: 'released',
      released_at: new Date(),
      released_by_staff_id: req.user.id,
      signature_data: signature_data || null,
      photo_proof: photo_proof || null,
      verification_method: verification_method || 'manual',
      notes: notes || null,
    }, { transaction: dbTransaction });

    console.log('[RELEASE BENEFIT] Updating event counters...');

    // Update event counters (including retro amount)
    const event = txn.Event;
    const releasedCount = await DistributionTransaction.count({
      where: { distribution_event_id: event.id, status: 'released' },
      transaction: dbTransaction,
    });
    const regularSum = await DistributionTransaction.sum('amount', {
      where: { distribution_event_id: event.id, status: 'released' },
      transaction: dbTransaction,
    }) || 0;
    const retroSum = await DistributionTransaction.sum('retro_amount', {
      where: { distribution_event_id: event.id, status: 'released' },
      transaction: dbTransaction,
    }) || 0;
    const releasedAmount = parseFloat(regularSum) + parseFloat(retroSum);

    // Check if all beneficiaries have claimed
    const pendingRemaining = await DistributionTransaction.count({
      where: { distribution_event_id: event.id, status: 'pending' },
      transaction: dbTransaction,
    });
    const isAllClaimed = (pendingRemaining === 0 && releasedCount > 0) || (event.total_beneficiaries > 0 && releasedCount >= event.total_beneficiaries);

    const updateEventData = {
      total_released: releasedCount,
      total_amount_released: releasedAmount,
    };
    if (isAllClaimed) {
      updateEventData.status = 'completed';
      updateEventData.completed_at = new Date();
    }

    await event.update(updateEventData, { transaction: dbTransaction });

    console.log('[RELEASE BENEFIT] Event counters updated:', {
      total_released: releasedCount,
      total_amount_released: releasedAmount,
      regular_sum: regularSum,
      retro_sum: retroSum,
    });

    // Cancel previous unclaimed transactions covered by this retroactive payment
    if (txn.retro_details) {
      try {
        const retroItems = typeof txn.retro_details === 'string' ? JSON.parse(txn.retro_details) : txn.retro_details;
        const originalTxnIds = retroItems
          .filter(item => item.type === 'unclaimed' && item.original_transaction_id)
          .map(item => item.original_transaction_id);

        if (originalTxnIds.length > 0) {
          console.log('[RELEASE BENEFIT] Cancelling old unclaimed transactions covered by retro:', originalTxnIds);
          await DistributionTransaction.update(
            {
              status: 'cancelled',
              notes: `Cancelled: Retroactive payment disbursed under transaction ${txn.transaction_number} (Event #${event.id})`,
            },
            {
              where: {
                id: { [Op.in]: originalTxnIds },
                status: 'pending',
              },
              transaction: dbTransaction,
            }
          );
        }
      } catch (e) {
        console.error('[RELEASE BENEFIT] Error parsing retro_details for cancellation:', e);
      }
    }

    // AUTO-COMPLETE: If all beneficiaries have received their benefits, mark event as completed
    const totalBeneficiaries = event.total_beneficiaries;
    if (releasedCount >= totalBeneficiaries && totalBeneficiaries > 0) {
      console.log('[RELEASE BENEFIT] All benefits released! Auto-completing event...');
      await event.update({
        status: 'completed',
        completed_at: new Date(),
      }, { transaction: dbTransaction });

      console.log('[RELEASE BENEFIT] Event auto-completed:', {
        event_id: event.id,
        title: event.title,
        total_beneficiaries: totalBeneficiaries,
        total_released: releasedCount,
      });

      // Create audit log for completion
      await AuditLog.create({
        user_id: req.user.id,
        action: `Distribution event "${event.title}" auto-completed - all ${totalBeneficiaries} beneficiaries received benefits`,
        module: 'distributions',
        details: JSON.stringify({
          event_id: event.id,
          total_beneficiaries: totalBeneficiaries,
          total_released: releasedCount,
          total_amount_released: releasedAmount,
          auto_completed: true,
        }),
      }, { transaction: dbTransaction });

      // AUTO-COMPLETE PROGRAM: Mark the program as completed as well
      console.log('[RELEASE BENEFIT] Auto-completing program...');
      if (event.program_id) {
        const program = await BenefitProgram.findByPk(event.program_id, { transaction: dbTransaction });
        if (program && program.status === 'active') {
        await program.update({
          status: 'completed',
        }, { transaction: dbTransaction });

        console.log('[RELEASE BENEFIT] Program auto-completed:', {
          program_id: program.id,
          program_name: program.name,
        });

        // Create audit log for program completion
        await AuditLog.create({
          user_id: req.user.id,
          action: `Program "${program.name}" auto-completed - distribution event finished`,
          module: 'programs',
          details: JSON.stringify({
            program_id: program.id,
            event_id: event.id,
            auto_completed: true,
          }),
        }, { transaction: dbTransaction });
        }
      }
    }

    // Determine if non-cash
    const isNonCashTxn = isNonCashProgram(event.Program?.name || event.title, event.benefit_type) || !!txn.item_name;
    const itemDesc = txn.item_name || event.item_name || 'In-Kind Goods / Service';

    // Total payout amount (regular + retro)
    const regularPayout = parseFloat(txn.amount || 0);
    const retroPayout = parseFloat(txn.retro_amount || 0);
    const totalPayout = regularPayout + retroPayout;
    const retroText = txn.retro_periods > 0
      ? ` (Includes ₱${retroPayout.toLocaleString('en-PH', { minimumFractionDigits: 2 })} retroactive pay for ${txn.retro_periods} missed period(s))`
      : '';

    // Notify beneficiary
    const beneficiary = txn.Beneficiary;
    if (beneficiary?.user_id) {
      await Notification.create({
        user_id: beneficiary.user_id,
        title: isNonCashTxn ? 'Assistance Successfully Released' : 'Benefit Successfully Released',
        message: isNonCashTxn
          ? `Your in-kind assistance (${itemDesc}) has been successfully released/received. Transaction Number: ${txn.transaction_number}. You can now view your release receipt.`
          : `Your benefit of ₱${totalPayout.toLocaleString('en-PH', { minimumFractionDigits: 2 })}${retroText} has been successfully released. Transaction Number: ${txn.transaction_number}. You can now view and download your receipt.`,
        type: 'distribution',
        reference_id: txn.id,
        reference_type: 'DistributionTransaction',
        is_read: false,
      }, { transaction: dbTransaction });
    }

    if (beneficiary?.contact_number) {
      const officeBrand = getOfficeBrand(req.user?.role || event.target_category || event.agency || 'DSWD');
      const releaseSmsMsg = isNonCashTxn
        ? `[${officeBrand}]: Magandang araw ${beneficiary.first_name}! Matagumpay mong natanggap ang ${itemDesc} para sa "${event.title}" (TXN: ${txn.transaction_number}).`
        : `[${officeBrand}]: Magandang araw ${beneficiary.first_name}! Matagumpay mong natanggap ang ayuda na ₱${totalPayout.toLocaleString('en-PH', { minimumFractionDigits: 2 })}${retroText} para sa "${event.title}" (TXN: ${txn.transaction_number}).`;

      await SMSNotification.create({
        beneficiary_id: beneficiary.id,
        announcement_id: null,
        notification_type: `payout_release_${txn.id}`,
        phone_number: beneficiary.contact_number,
        message: releaseSmsMsg,
        status: 'queued',
      }, { transaction: dbTransaction });
    }

    // Create audit log
    await AuditLog.create({
      user_id: req.user.id,
      action: isNonCashTxn
        ? `Released in-kind assistance (${itemDesc}) to ${beneficiary.first_name} ${beneficiary.last_name} (TXN: ${txn.transaction_number})`
        : `Released benefit ₱${totalPayout.toFixed(2)} (Regular: ₱${regularPayout.toFixed(2)}, Retro: ₱${retroPayout.toFixed(2)}) to ${beneficiary.first_name} ${beneficiary.last_name} (TXN: ${txn.transaction_number})`,
      module: 'distributions',
      details: JSON.stringify({
        transaction_id: txn.id,
        beneficiary_id: beneficiary.id,
        is_non_cash: isNonCashTxn,
        item_name: txn.item_name || event.item_name,
        amount: regularPayout,
        retro_amount: retroPayout,
        total_payout: totalPayout,
        retro_periods: txn.retro_periods,
        verification_method,
        event_id: event.id,
      }),
    }, { transaction: dbTransaction });

    await dbTransaction.commit();

    // Reload with associations
    const result = await DistributionTransaction.findByPk(txn.id, {
      include: [
        { model: Beneficiary, include: [{ model: Barangay, attributes: ['id', 'barangay_name'] }] },
        { model: User, as: 'ReleasedByStaff', attributes: ['id', 'first_name', 'last_name'] },
        { model: DistributionEvent, as: 'Event', include: [{ model: BenefitProgram, as: 'Program' }] },
      ],
    });

    res.json({
      success: true,
      data: result,
      message: 'Benefit released successfully! Receipt can now be generated.',
      receipt_available: true,
    });
  } catch (error) {
    await dbTransaction.rollback();
    next(error);
  }
});

// ── GET /events/:id/receipt/:txnId ── Get receipt data
router.get('/events/:id/receipt/:txnId', authorize('admin', 'staff', 'barangay', 'beneficiary'), restrictToAssignedBarangay, async (req, res, next) => {
  try {
    const txn = await DistributionTransaction.findOne({
      where: { id: req.params.txnId, distribution_event_id: req.params.id },
      include: [
        {
          model: Beneficiary,
          include: [{ model: Barangay, attributes: ['id', 'barangay_name', 'barangay_code'] }],
        },
        {
          model: DistributionEvent,
          as: 'Event',
          include: [
            { model: BenefitProgram, as: 'Program' },
            { model: Barangay, attributes: ['id', 'barangay_name'] },
          ],
        },
        { model: User, as: 'ReleasedByStaff', attributes: ['id', 'first_name', 'last_name', 'email'] },
      ],
    });

    if (!txn) {
      return res.status(404).json({ success: false, message: 'Transaction not found' });
    }

    if (isMswdoRole(req.user.role) && txn.Event?.agency !== 'MSWDO') {
      return res.status(403).json({ success: false, message: 'Access Denied: MSWDO Admin cannot view receipts for DSWD distribution events.' });
    }

    // Beneficiaries can only view their own receipts
    if (req.user.role === 'beneficiary') {
      if (txn.Beneficiary.user_id !== req.user.id) {
        return res.status(403).json({
          success: false,
          message: 'You can only view your own receipts'
        });
      }
    }

    // Only released transactions have receipts
    if (txn.status !== 'released') {
      return res.status(400).json({
        success: false,
        message: 'Receipt not available. Benefit has not been released yet.',
        transaction_status: txn.status,
      });
    }

    res.json({
      success: true,
      data: {
        // Transaction Details
        transaction_number: txn.transaction_number,
        status: txn.status,
        released_at: txn.released_at,
        verification_method: txn.verification_method,

        // Beneficiary Details
        beneficiary_id: txn.Beneficiary.id,
        beneficiary_name: `${txn.Beneficiary.first_name} ${txn.Beneficiary.middle_name || ''} ${txn.Beneficiary.last_name}`.trim(),
        beneficiary_id_code: txn.Beneficiary.beneficiary_id_code,
        beneficiary_barangay: txn.Beneficiary.Barangay?.barangay_name,
        beneficiary_address: txn.Beneficiary.address,
        beneficiary_contact: txn.Beneficiary.contact_number,

        // Program & Event Details
        program_name: txn.Event?.Program?.name,
        program_code: txn.Event?.Program?.code,
        event_title: txn.Event?.title,
        event_barangay: txn.Event?.Barangay?.barangay_name,
        distribution_date: txn.Event?.distribution_date,
        venue: txn.Event?.venue,

        // Amount Details
        regular_amount: parseFloat(txn.amount),
        retro_amount: parseFloat(txn.retro_amount || 0),
        retro_periods: txn.retro_periods || 0,
        retro_details: txn.retro_details ? (typeof txn.retro_details === 'string' ? JSON.parse(txn.retro_details) : txn.retro_details) : [],
        total_amount: parseFloat(txn.amount) + parseFloat(txn.retro_amount || 0),
        formatted_regular_amount: `₱${parseFloat(txn.amount).toLocaleString('en-PH', { minimumFractionDigits: 2 })}`,
        formatted_retro_amount: `₱${parseFloat(txn.retro_amount || 0).toLocaleString('en-PH', { minimumFractionDigits: 2 })}`,
        formatted_total_amount: `₱${(parseFloat(txn.amount) + parseFloat(txn.retro_amount || 0)).toLocaleString('en-PH', { minimumFractionDigits: 2 })}`,
        amount: parseFloat(txn.amount) + parseFloat(txn.retro_amount || 0),
        formatted_amount: `₱${(parseFloat(txn.amount) + parseFloat(txn.retro_amount || 0)).toLocaleString('en-PH', { minimumFractionDigits: 2 })}`,
        amount_in_words: numberToWords(parseFloat(txn.amount) + parseFloat(txn.retro_amount || 0)),

        // Staff Details
        released_by: txn.ReleasedByStaff ? `${txn.ReleasedByStaff.first_name} ${txn.ReleasedByStaff.last_name}` : 'N/A',
        released_by_email: txn.ReleasedByStaff?.email,

        // Proof Details
        signature_available: !!txn.signature_data,
        photo_proof_available: !!txn.photo_proof,

        // Receipt Metadata
        receipt_generated_at: new Date().toISOString(),
        receipt_type: 'Official Distribution Receipt',
      },
    });
  } catch (error) {
    next(error);
  }
});

// Helper function to convert number to words (for receipt)
function numberToWords(num) {
  const ones = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine'];
  const tens = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
  const teens = ['Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];

  if (num === 0) return 'Zero Pesos';

  let intPart = Math.floor(num);
  const decPart = Math.round((num - intPart) * 100);

  let words = '';

  if (intPart >= 1000000) {
    words += ones[Math.floor(intPart / 1000000)] + ' Million ';
    intPart %= 1000000;
  }

  if (intPart >= 1000) {
    const thousands = Math.floor(intPart / 1000);
    if (thousands >= 100) {
      words += ones[Math.floor(thousands / 100)] + ' Hundred ';
    }
    const remainThousands = thousands % 100;
    if (remainThousands >= 20) {
      words += tens[Math.floor(remainThousands / 10)] + ' ';
      words += ones[remainThousands % 10] + ' ';
    } else if (remainThousands >= 10) {
      words += teens[remainThousands - 10] + ' ';
    } else if (remainThousands > 0) {
      words += ones[remainThousands] + ' ';
    }
    words += 'Thousand ';
    intPart %= 1000;
  }

  if (intPart >= 100) {
    words += ones[Math.floor(intPart / 100)] + ' Hundred ';
    intPart %= 100;
  }

  if (intPart >= 20) {
    words += tens[Math.floor(intPart / 10)] + ' ';
    words += ones[intPart % 10] + ' ';
  } else if (intPart >= 10) {
    words += teens[intPart - 10] + ' ';
  } else if (intPart > 0) {
    words += ones[intPart] + ' ';
  }

  words += 'Pesos';

  if (decPart > 0) {
    words += ' and ' + decPart + '/100';
  }

  return words.trim();
}

// ── GET /dashboard/stats ── Get distribution dashboard statistics
router.get('/dashboard/stats', authorize('admin', 'staff', 'barangay'), async (req, res, next) => {
  try {
    console.log('[DASHBOARD STATS] Request from user:', req.user.role, req.user.id);

    const where = {};

    // DSWD field staff see statistics for their registered barangay only.
    if (['staff', 'barangay'].includes(req.user.role)) {
      where.barangay_id = req.user.barangay_id ? Number(req.user.barangay_id) : -1;
    } else if (req.query.barangay_id && req.query.barangay_id !== 'all') {
      where.barangay_id = parseInt(req.query.barangay_id, 10);
    }

    // Agency & Sector-level scoping
    if (isSeniorRole(req.user.role)) {
      where.agency = 'MSWDO';
      where[Op.and] = where[Op.and] || [];
      where[Op.and].push({
        [Op.or]: [
          { created_by: req.user.id },
          { target_category: { [Op.like]: '%Senior%' } },
          { title: { [Op.like]: '%Senior%' } },
          { title: { [Op.like]: '%OSCA%' } },
        ]
      });
      where[Op.and].push({
        [Op.not]: { target_category: { [Op.like]: '%PWD%' } }
      });
    } else if (isPwdRole(req.user.role)) {
      where.agency = 'MSWDO';
      where[Op.and] = where[Op.and] || [];
      where[Op.and].push({
        [Op.or]: [
          { created_by: req.user.id },
          { target_category: { [Op.like]: '%PWD%' } },
          { target_category: { [Op.like]: '%Disabil%' } },
          { title: { [Op.like]: '%PWD%' } },
          { title: { [Op.like]: '%PDAO%' } },
          { title: { [Op.like]: '%Disabilit%' } },
        ]
      });
      where[Op.and].push({
        [Op.not]: { target_category: { [Op.like]: '%Senior%' } }
      });
    } else if (isMswdoRole(req.user.role) || req.user.role === 'mswdo_staff') {
      where.agency = 'MSWDO';
    } else if (['admin', 'staff', 'barangay'].includes(req.user.role)) {
      where.agency = req.query.agency || 'DSWD';
    }

    // Auto-complete any ongoing events where all beneficiaries have already claimed
    const ongoingEventsToComplete = await DistributionEvent.findAll({
      where: {
        ...where,
        status: 'ongoing',
        total_beneficiaries: { [Op.gt]: 0 },
      },
    });
    for (const evt of ongoingEventsToComplete) {
      if (evt.total_released >= evt.total_beneficiaries) {
        evt.status = 'completed';
        evt.completed_at = evt.completed_at || new Date();
        await evt.save();
      }
    }

    // Total events by status
    const totalEvents = await DistributionEvent.count({ where });
    const draftEvents = await DistributionEvent.count({ where: { ...where, status: 'draft' } });
    const scheduledEvents = await DistributionEvent.count({ where: { ...where, status: 'scheduled' } });
    const ongoingEvents = await DistributionEvent.count({ where: { ...where, status: 'ongoing' } });
    const completedEvents = await DistributionEvent.count({ where: { ...where, status: 'completed' } });

    console.log('[DASHBOARD STATS] Event counts for role', req.user.role, ':', { totalEvents, draftEvents, scheduledEvents, ongoingEvents, completedEvents });

    // Get event IDs for this user's scope
    const events = await DistributionEvent.findAll({ where, attributes: ['id'] });
    const eventIds = events.map(e => e.id);

    console.log('[DASHBOARD STATS] Found', eventIds.length, 'events for agency filter');

    let transactionStats = {
      total_transactions: 0,
      pending_transactions: 0,
      released_transactions: 0,
      total_amount_allocated: 0,
      total_amount_released: 0,
      total_amount_pending: 0,
    };

    if (eventIds.length > 0) {
      transactionStats.total_transactions = await DistributionTransaction.count({
        where: { distribution_event_id: eventIds },
      });

      transactionStats.pending_transactions = await DistributionTransaction.count({
        where: { distribution_event_id: eventIds, status: 'pending' },
      });

      transactionStats.released_transactions = await DistributionTransaction.count({
        where: { distribution_event_id: eventIds, status: 'released' },
      });

      const regularAllocated = await DistributionTransaction.sum('amount', {
        where: { distribution_event_id: eventIds },
      }) || 0;

      const regularReleased = await DistributionTransaction.sum('amount', {
        where: { distribution_event_id: eventIds, status: 'released' },
      }) || 0;

      const retroReleased = await DistributionTransaction.sum('retro_amount', {
        where: { distribution_event_id: eventIds, status: 'released' },
      }) || 0;

      transactionStats.total_amount_allocated = parseFloat(regularAllocated);
      transactionStats.total_amount_released = parseFloat(regularReleased) + parseFloat(retroReleased);
      transactionStats.total_amount_pending = Math.max(0, transactionStats.total_amount_allocated - parseFloat(regularReleased));

      console.log('[DASHBOARD STATS] Transaction stats:', transactionStats);
    }

    // Release percentage
    const releasePercentage = transactionStats.total_transactions > 0
      ? ((transactionStats.released_transactions / transactionStats.total_transactions) * 100).toFixed(0)
      : 0;

    console.log('[DASHBOARD STATS] Success - sending response');

    res.json({
      success: true,
      data: {
        events: {
          total: totalEvents,
          draft: draftEvents,
          scheduled: scheduledEvents,
          ongoing: ongoingEvents,
          completed: completedEvents,
        },
        transactions: {
          ...transactionStats,
          total_amount_allocated: parseFloat(transactionStats.total_amount_allocated).toFixed(2),
          total_amount_released: parseFloat(transactionStats.total_amount_released).toFixed(2),
          total_amount_pending: parseFloat(transactionStats.total_amount_pending).toFixed(2),
          release_percentage: parseFloat(releasePercentage),
        },
        scope: ['admin', 'mswdo_admin', 'senior_citizen_admin', 'pwd_admin', 'senior_citizen_staff', 'pwd_staff', 'mswdo_staff'].includes(req.user.role) ? 'all_barangays' : 'assigned_barangay',
        generated_at: new Date().toISOString(),
      },
    });
  } catch (error) {
    console.error('[DASHBOARD STATS] Error:', error);
    console.error('[DASHBOARD STATS] Error stack:', error.stack);
    next(error);
  }
});

// ── POST /verify-beneficiary ── Verify by RFID/QR/ID/Manual search
router.post('/verify-beneficiary', authorize('admin', 'staff', 'barangay'), async (req, res, next) => {
  try {
    const { event_id, search_type, search_value } = req.body;

    if (!event_id || !search_type || !search_value) {
      return res.status(400).json({
        success: false,
        message: 'event_id, search_type, and search_value are required',
        required_fields: ['event_id', 'search_type', 'search_value'],
        valid_search_types: ['rfid', 'qr', 'id', 'manual'],
      });
    }

    // Verify event exists and staff has access
    const event = await DistributionEvent.findByPk(event_id, {
      include: [
        { model: BenefitProgram, as: 'Program' },
        { model: Barangay }
      ],
    });

    if (!event) {
      return res.status(404).json({ success: false, message: 'Distribution event not found' });
    }

    // STRICT: Staff can only verify beneficiaries in their assigned barangay
    if ((req.user.role === 'staff' || req.user.role === 'barangay') && !['admin', 'mswdo_admin', 'senior_citizen_admin', 'pwd_admin'].includes(req.user.role)) {
      if (Number(req.user.barangay_id) !== Number(event.barangay_id)) {
        return res.status(403).json({
          success: false,
          message: 'Access Denied: You can only verify beneficiaries in your assigned barangay',
          error_code: 'WRONG_BARANGAY_STAFF',
        });
      }
    }

    // Find beneficiary by search method
    let beneficiaryWhere = { status: 'Approved', barangay_id: event.barangay_id };
    if (['staff', 'barangay'].includes(req.user.role)) {
      beneficiaryWhere[Op.and] = [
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

    switch (search_type.toLowerCase()) {
      case 'rfid':
        beneficiaryWhere.RFID_number = search_value.trim();
        break;
      case 'qr': {
        const raw = search_value.trim();
        const parsedToken = Beneficiary.parseQrInput ? Beneficiary.parseQrInput(raw) : null;
        beneficiaryWhere[Op.or] = [
          ...(parsedToken ? [{ qr_token: parsedToken }] : []),
          { qr_token: raw },
          { beneficiary_id_code: raw },
        ];
        break;
      }
      case 'id':
        beneficiaryWhere.beneficiary_id_code = search_value.trim();
        break;
      case 'manual': {
        const raw = search_value.trim();
        const parsedToken = Beneficiary.parseQrInput ? Beneficiary.parseQrInput(raw) : null;
        beneficiaryWhere[Op.or] = [
          { first_name: { [Op.like]: `%${raw}%` } },
          { last_name: { [Op.like]: `%${raw}%` } },
          { beneficiary_id_code: { [Op.like]: `%${raw}%` } },
          ...(raw.match(/^\d+$/) ? [{ RFID_number: raw }] : []),
          ...(parsedToken ? [{ qr_token: parsedToken }] : []),
          { qr_token: raw },
        ];
        break;
      }
      default:
        return res.status(400).json({
          success: false,
          message: 'Invalid search_type. Use: rfid, qr, id, or manual'
        });
    }

    const beneficiaries = await Beneficiary.findAll({
      where: beneficiaryWhere,
      include: [{ model: Barangay, attributes: ['id', 'barangay_name', 'barangay_code'] }],
      limit: 10,
    });

    if (beneficiaries.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'No beneficiary found matching the search criteria',
        search_type,
        search_value,
      });
    }

    // For each found beneficiary, check if they have a transaction in this event
    const results = [];
    for (const b of beneficiaries) {
      const txn = await DistributionTransaction.findOne({
        where: { distribution_event_id: event_id, beneficiary_id: b.id },
      });

      // Enrollment check (only required if event has program_id)
      let enrollment = null;
      if (event.program_id) {
        enrollment = await Enrollment.findOne({
          where: {
            beneficiary_id: b.id,
            program_id: event.program_id,
            status: 'active',
          },
        });
      }

      const checks = {
        registered: true,
        eligible: b.status === 'Approved',
        enrolled_in_program: event.program_id ? !!enrollment : true,
        has_transaction: !!txn,
        not_yet_claimed: txn ? txn.status === 'pending' : false,
        correct_barangay: b.barangay_id === event.barangay_id,
        included_in_batch: !!txn,
      };

      const allValid = Object.values(checks).every(Boolean);

      results.push({
        beneficiary: {
          id: b.id,
          first_name: b.first_name,
          last_name: b.last_name,
          middle_name: b.middle_name,
          full_name: `${b.first_name} ${b.middle_name || ''} ${b.last_name}`.trim(),
          category: b.category,
          RFID_number: b.RFID_number,
          beneficiary_id_code: b.beneficiary_id_code,
          qr_token: b.qr_token,
          qr_code: b.qr_token ? `EBMS-QR:${b.qr_token}` : null,
          profile_photo: b.profile_picture || b.profile_photo,
          contact_number: b.contact_number,
          barangay: b.Barangay?.barangay_name,
          status: b.status,
        },
        transaction: txn ? {
          id: txn.id,
          transaction_number: txn.transaction_number,
          amount: parseFloat(txn.amount),
          formatted_amount: `₱${parseFloat(txn.amount).toLocaleString('en-PH', { minimumFractionDigits: 2 })}`,
          regular_amount: parseFloat(txn.amount),
          retro_amount: parseFloat(txn.retro_amount || 0),
          retro_periods: txn.retro_periods || 0,
          retro_details: txn.retro_details ? (typeof txn.retro_details === 'string' ? JSON.parse(txn.retro_details) : txn.retro_details) : [],
          total_payout: parseFloat(txn.amount) + parseFloat(txn.retro_amount || 0),
          formatted_total_payout: `₱${(parseFloat(txn.amount) + parseFloat(txn.retro_amount || 0)).toLocaleString('en-PH', { minimumFractionDigits: 2 })}`,
          formatted_retro_amount: `₱${parseFloat(txn.retro_amount || 0).toLocaleString('en-PH', { minimumFractionDigits: 2 })}`,
          status: txn.status,
          released_at: txn.released_at,
          verification_method: txn.verification_method,
        } : null,
        event: {
          id: event.id,
          title: event.title,
          program: event.Program?.name,
          distribution_date: event.distribution_date,
          venue: event.venue,
          status: event.status,
        },
        verification: {
          verified: allValid,
          can_release: allValid && txn?.status === 'pending',
          checks,
        },
      });
    }

    // Log verification attempt
    await AuditLog.create({
      user_id: req.user.id,
      action: `Searched beneficiary using ${search_type}: "${search_value}" - ${results.length} result(s)`,
      module: 'distributions',
      details: JSON.stringify({ event_id, search_type, results_count: results.length }),
    });

    res.json({
      success: true,
      data: results,
      count: results.length,
      search_criteria: { event_id, search_type, search_value },
    });
  } catch (error) {
    next(error);
  }
});

// ── DELETE /events/:id ── Delete a distribution event (Admin only)
router.delete('/events/:id', authorize('admin'), async (req, res, next) => {
  try {
    const event = await DistributionEvent.findByPk(req.params.id);
    if (!event) {
      return res.status(404).json({ success: false, message: 'Distribution event not found' });
    }

    if ((isMswdoRole(req.user.role) || req.user.role === 'mswdo_staff') && event.agency !== 'MSWDO') {
      return res.status(403).json({ success: false, message: 'Access Denied: MSWDO Admin cannot delete DSWD distribution events.' });
    }

    // Only draft events can be deleted
    if (event.status !== 'draft') {
      return res.status(400).json({ success: false, message: 'Only draft events can be deleted' });
    }

    await DistributionTransaction.destroy({ where: { distribution_event_id: event.id } });
    await event.destroy();

    await AuditLog.create({
      user_id: req.user.id,
      action: `Deleted distribution event: ${event.title}`,
      module: 'distributions',
    });

    res.json({ success: true, message: 'Distribution event deleted successfully' });
  } catch (error) {
    next(error);
  }
});

// ══════════════════════════════════════════════════
//  HYBRID DIGITAL PAYOUT SYSTEM
// ══════════════════════════════════════════════════

// ── Helper: generate payout reference number ──
const generatePayoutReference = (provider, eventId, index) => {
  const date = new Date();
  const dateStr = `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, '0')}${String(date.getDate()).padStart(2, '0')}`;
  const providerCode = (provider || 'PAY').toUpperCase().replace(/\s+/g, '');
  const random = String(Math.floor(Math.random() * 99999)).padStart(5, '0');
  return `${providerCode}-REF-${dateStr}-${String(eventId).padStart(4, '0')}-${random}`;
};

// ── GET /events/:id/payout-summary ── Get breakdown of digital vs cash_otc transactions
router.get('/events/:id/payout-summary', authorize('admin', 'staff', 'barangay', 'mswdo_admin'), restrictToAssignedBarangay, async (req, res, next) => {
  try {
    const event = await DistributionEvent.findByPk(req.params.id);
    if (!event) {
      return res.status(404).json({ success: false, message: 'Distribution event not found' });
    }

    if ((isMswdoRole(req.user.role) || req.user.role === 'mswdo_staff') && event.agency !== 'MSWDO') {
      return res.status(403).json({ success: false, message: 'Access Denied: MSWDO Admin cannot view payout summary for DSWD distribution events.' });
    }

    // Count digital transactions
    const digitalTotal = await DistributionTransaction.count({
      where: { distribution_event_id: event.id, disbursement_type: 'digital' },
    });
    const digitalReleased = await DistributionTransaction.count({
      where: { distribution_event_id: event.id, disbursement_type: 'digital', status: 'released' },
    });
    const digitalPending = await DistributionTransaction.count({
      where: { distribution_event_id: event.id, disbursement_type: 'digital', status: 'pending' },
    });
    const digitalAmountReleased = (await DistributionTransaction.sum('amount', {
      where: { distribution_event_id: event.id, disbursement_type: 'digital', status: 'released' },
    })) || 0;
    const digitalRetroReleased = (await DistributionTransaction.sum('retro_amount', {
      where: { distribution_event_id: event.id, disbursement_type: 'digital', status: 'released' },
    })) || 0;

    // Count cash_otc transactions
    const cashTotal = await DistributionTransaction.count({
      where: { distribution_event_id: event.id, disbursement_type: 'cash_otc' },
    });
    const cashReleased = await DistributionTransaction.count({
      where: { distribution_event_id: event.id, disbursement_type: 'cash_otc', status: 'released' },
    });
    const cashPending = await DistributionTransaction.count({
      where: { distribution_event_id: event.id, disbursement_type: 'cash_otc', status: 'pending' },
    });
    const cashAmountReleased = (await DistributionTransaction.sum('amount', {
      where: { distribution_event_id: event.id, disbursement_type: 'cash_otc', status: 'released' },
    })) || 0;
    const cashRetroReleased = (await DistributionTransaction.sum('retro_amount', {
      where: { distribution_event_id: event.id, disbursement_type: 'cash_otc', status: 'released' },
    })) || 0;

    const isMswdoEventSummary = event.agency === 'MSWDO' || ['mswdo_admin', 'mswdo_staff', 'senior_citizen_admin', 'pwd_admin', 'senior_citizen_staff', 'pwd_staff'].includes(req.user.role);
    if (isMswdoEventSummary) {
      const allTotal = digitalTotal + cashTotal;
      const allReleased = digitalReleased + cashReleased;
      const allPending = digitalPending + cashPending;
      const allAmount = parseFloat(digitalAmountReleased) + parseFloat(digitalRetroReleased) + parseFloat(cashAmountReleased) + parseFloat(cashRetroReleased);
      return res.json({
        success: true,
        data: {
          event_id: event.id,
          event_status: event.status,
          digital: { total: 0, released: 0, pending: 0, amount_released: 0 },
          cash_otc: {
            total: allTotal,
            released: allReleased,
            pending: allPending,
            amount_released: allAmount,
          },
          overall: {
            total: allTotal,
            released: allReleased,
            pending: allPending,
            amount_released: allAmount,
          },
        },
      });
    }

    res.json({
      success: true,
      data: {
        event_id: event.id,
        event_status: event.status,
        digital: {
          total: digitalTotal,
          released: digitalReleased,
          pending: digitalPending,
          amount_released: parseFloat(digitalAmountReleased) + parseFloat(digitalRetroReleased),
        },
        cash_otc: {
          total: cashTotal,
          released: cashReleased,
          pending: cashPending,
          amount_released: parseFloat(cashAmountReleased) + parseFloat(cashRetroReleased),
        },
        overall: {
          total: digitalTotal + cashTotal,
          released: digitalReleased + cashReleased,
          pending: digitalPending + cashPending,
        },
      },
    });
  } catch (error) {
    next(error);
  }
});

// ── POST /events/:id/disburse-digital ── Batch process all pending digital payout transactions (DSWD Admin only)
// Digital disbursement is EXCLUSIVE to DSWD. MSWDO is strictly physical claiming via RFID card or QR pass.
router.post('/events/:id/disburse-digital', authorize('admin'), async (req, res, next) => {
  const dbTransaction = await sequelize.transaction();

  try {
    console.log('[DISBURSE DIGITAL] Request for event ID:', req.params.id);

    const event = await DistributionEvent.findByPk(req.params.id, {
      include: [{ model: BenefitProgram, as: 'Program' }],
      transaction: dbTransaction,
    });

    if (!event) {
      await dbTransaction.rollback();
      return res.status(404).json({ success: false, message: 'Distribution event not found' });
    }

    if (isMswdoRole(req.user.role) || req.user.role === 'mswdo_staff' || event.agency === 'MSWDO' || event.Program?.agency === 'MSWDO') {
      await dbTransaction.rollback();
      return res.status(403).json({
        success: false,
        message: 'Ang Digital Disbursement ay eksklusibo lamang para sa DSWD. Ang MSWDO distribution ay para sa Physical Claiming gamit ang RFID Card o QR Pass.',
      });
    }

    if (event.claiming_mode === 'physical_rfid') {
      await dbTransaction.rollback();
      return res.status(400).json({
        success: false,
        message: 'Ang event na ito ay naka-set para sa Physical Claiming gamit ang RFID Card lamang, hindi para sa Direct E-Wallet disbursement.',
      });
    }

    if (!['scheduled', 'ongoing'].includes(event.status)) {
      await dbTransaction.rollback();
      return res.status(400).json({
        success: false,
        message: `Cannot process digital payouts for events with status "${event.status}". Event must be scheduled or ongoing.`,
      });
    }

    // Get all pending digital transactions
    const pendingDigitalTxns = await DistributionTransaction.findAll({
      where: {
        distribution_event_id: event.id,
        disbursement_type: 'digital',
        status: 'pending',
      },
      include: [{ model: Beneficiary }],
      transaction: dbTransaction,
    });

    if (pendingDigitalTxns.length === 0) {
      await dbTransaction.rollback();
      return res.json({
        success: true,
        message: 'No pending digital payout transactions to process.',
        data: { processed: 0, total_amount: 0 },
      });
    }

    console.log(`[DISBURSE DIGITAL] Processing ${pendingDigitalTxns.length} digital payouts...`);

    // Simulate processing delay (realistic gateway behavior)
    const processedTxns = [];
    let totalAmount = 0;

    for (let i = 0; i < pendingDigitalTxns.length; i++) {
      const txn = pendingDigitalTxns[i];
      const beneficiary = txn.Beneficiary;
      const provider = txn.payout_provider || beneficiary?.payout_provider || 'DIGITAL';
      const refNumber = generatePayoutReference(provider, event.id, i + 1);

      const regularAmount = parseFloat(txn.amount || 0);
      const retroAmount = parseFloat(txn.retro_amount || 0);
      const totalPayout = regularAmount + retroAmount;

      // Update transaction: mark as released with digital payout details
      await txn.update({
        status: 'released',
        released_at: new Date(),
        released_by_staff_id: req.user.id,
        payout_reference_number: refNumber,
        payout_provider: provider,
        verification_method: 'digital_payout',
      }, { transaction: dbTransaction });

      // Cancel previous unclaimed transactions covered by this retroactive payment
      if (txn.retro_details) {
        try {
          const retroItems = typeof txn.retro_details === 'string' ? JSON.parse(txn.retro_details) : txn.retro_details;
          const originalTxnIds = (Array.isArray(retroItems) ? retroItems : [])
            .filter(item => item.type === 'unclaimed' && item.original_transaction_id)
            .map(item => item.original_transaction_id);

          if (originalTxnIds.length > 0) {
            console.log('[DISBURSE DIGITAL] Cancelling old unclaimed transactions covered by retro:', originalTxnIds);
            await DistributionTransaction.update(
              {
                status: 'cancelled',
                notes: `Cancelled: Retroactive payment disbursed digitally under transaction ${txn.transaction_number} (Event #${event.id})`,
              },
              {
                where: {
                  id: { [Op.in]: originalTxnIds },
                  status: 'pending',
                },
                transaction: dbTransaction,
              }
            );
          }
        } catch (e) {
          console.error('[DISBURSE DIGITAL] Error parsing retro_details for cancellation:', e);
        }
      }

      totalAmount += totalPayout;

      processedTxns.push({
        transaction_id: txn.id,
        transaction_number: txn.transaction_number,
        beneficiary_name: beneficiary ? `${beneficiary.first_name} ${beneficiary.last_name}` : 'Unknown',
        provider,
        account_number: beneficiary?.payout_account_number || 'N/A',
        amount: regularAmount,
        retro_amount: retroAmount,
        total_payout: totalPayout,
        reference_number: refNumber,
      });

      // Send notification to beneficiary
      if (beneficiary?.user_id) {
        const retroText = retroAmount > 0 ? ` (kasama ang ₱${retroAmount.toLocaleString('en-PH', { minimumFractionDigits: 2 })} retroactive backpay)` : '';
        await Notification.create({
          user_id: beneficiary.user_id,
          title: '💰 Digital Payout Credited',
          message: `Magandang araw ${beneficiary.first_name}! Ang iyong ${event.Program?.name || 'benefit'} na ₱${totalPayout.toLocaleString('en-PH', { minimumFractionDigits: 2 })}${retroText} ay matagumpay nang naipasok sa iyong ${provider} account. Reference: ${refNumber}.`,
          type: 'distribution',
          reference_id: event.id,
        }, { transaction: dbTransaction });
      }
    }

    // Update event counters
    const releasedCount = await DistributionTransaction.count({
      where: { distribution_event_id: event.id, status: 'released' },
      transaction: dbTransaction,
    });
    const regularSum = (await DistributionTransaction.sum('amount', {
      where: { distribution_event_id: event.id, status: 'released' },
      transaction: dbTransaction,
    })) || 0;
    const retroSum = (await DistributionTransaction.sum('retro_amount', {
      where: { distribution_event_id: event.id, status: 'released' },
      transaction: dbTransaction,
    })) || 0;
    const releasedAmount = parseFloat(regularSum) + parseFloat(retroSum);

    // Auto-transition event status
    const updateData = {
      total_released: releasedCount,
      total_amount_released: releasedAmount,
    };

    // If not yet ongoing, start the session
    if (event.status === 'scheduled') {
      updateData.status = 'ongoing';
      updateData.started_at = new Date();
    }

    // Auto-complete if all released
    const totalBeneficiaries = event.total_beneficiaries;
    if (releasedCount >= totalBeneficiaries && totalBeneficiaries > 0) {
      updateData.status = 'completed';
      updateData.completed_at = new Date();
    }

    await event.update(updateData, { transaction: dbTransaction });

    // Audit log
    await AuditLog.create({
      user_id: req.user.id,
      action: `Digital payout batch: ${processedTxns.length} transactions processed, total ₱${totalAmount.toFixed(2)} for event "${event.title}"`,
      module: 'distributions',
    }, { transaction: dbTransaction });

    await dbTransaction.commit();

    console.log(`[DISBURSE DIGITAL] Successfully processed ${processedTxns.length} transactions, total ₱${totalAmount.toFixed(2)}`);

    res.json({
      success: true,
      message: `Matagumpay! ${processedTxns.length} digital payout transactions ang na-process. Kabuuang halaga: ₱${totalAmount.toLocaleString('en-PH', { minimumFractionDigits: 2 })}.`,
      data: {
        processed: processedTxns.length,
        total_amount: totalAmount,
        transactions: processedTxns,
        event_status: updateData.status || event.status,
      },
    });
  } catch (error) {
    await dbTransaction.rollback();
    console.error('[DISBURSE DIGITAL] Error:', error);
    next(error);
  }
});

// ── POST /transactions/:id/acknowledge ── Beneficiary confirms digital payout receipt in app
router.post('/transactions/:id/acknowledge', authorize('beneficiary', 'admin'), async (req, res, next) => {
  try {
    const txn = await DistributionTransaction.findByPk(req.params.id, {
      include: [
        { model: Beneficiary, as: 'Beneficiary' },
        { model: DistributionEvent, as: 'Event' },
      ],
    });

    if (!txn) {
      return res.status(404).json({ success: false, message: 'Transaction not found' });
    }

    // If caller is beneficiary, ensure it belongs to them
    if (req.user.role === 'beneficiary') {
      const myBen = await Beneficiary.findOne({ where: { user_id: req.user.id } });
      if (!myBen || txn.beneficiary_id !== myBen.id) {
        return res.status(403).json({ success: false, message: 'Not authorized to acknowledge this transaction' });
      }
    }

    if (txn.status !== 'released') {
      return res.status(400).json({ success: false, message: 'Only released payouts can be acknowledged' });
    }

    if (txn.beneficiary_acknowledged_at) {
      return res.status(400).json({ success: false, message: 'Transaction already acknowledged' });
    }

    const { notes } = req.body || {};

    await txn.update({
      beneficiary_acknowledged_at: new Date(),
      beneficiary_acknowledgment_notes: notes || 'Confirmed received via e-wallet/bank by beneficiary',
    });

    // Audit Log
    await AuditLog.create({
      user_id: req.user.id,
      action: `Beneficiary ${txn.Beneficiary ? `${txn.Beneficiary.first_name} ${txn.Beneficiary.last_name}` : ''} acknowledged digital payout of ₱${(parseFloat(txn.amount) + parseFloat(txn.retro_amount || 0)).toFixed(2)} (Ref: ${txn.payout_reference_number || 'N/A'})`,
      module: 'distributions',
    });

    res.json({
      success: true,
      message: 'Matagumpay na nakumpirma ang pagtanggap ng digital payout!',
      data: txn,
    });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
