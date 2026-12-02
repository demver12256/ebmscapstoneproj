const flattenValues = (value) => {
  if (value === null || value === undefined || value === '') return [];
  if (Array.isArray(value)) return value.flatMap(flattenValues);
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      try {
        return flattenValues(JSON.parse(trimmed));
      } catch {
        // Keep non-JSON strings as audience text.
      }
    }
    return [value];
  }
  return [String(value)];
};

const announcementText = (announcement, fields) => fields
  .flatMap((field) => flattenValues(announcement?.[field]))
  .join(' ')
  .toLowerCase();

export const isFourPsFdsAnnouncement = (announcement) => {
  const text = announcementText(announcement, [
    'title',
    'program',
    'sector',
    'target_categories',
    'target_programs',
  ]);
  return /\b4\s*ps\b|\bfds\b|family development session/.test(text);
};

export const isDswdFourPsFdsAnnouncement = (announcement) => {
  const creatorRole = announcement?.CreatedBy?.role;
  return ['admin', 'staff', 'barangay'].includes(creatorRole)
    && isFourPsFdsAnnouncement(announcement);
};

export const isSeniorAnnouncementVisibleToUser = (announcement, user) => {
  if (isFourPsFdsAnnouncement(announcement)) return false;

  const authorRoles = ['senior_citizen_admin', 'senior_citizen_staff'];
  const isSeniorAuthor = authorRoles.includes(announcement?.CreatedBy?.role)
    || Number(announcement?.created_by_user_id) === Number(user?.id);
  const isAssigned = Number(announcement?.assigned_staff_id) === Number(user?.id);
  const targets = flattenValues(announcement?.target_programs);
  const textMatch = targets.some((target) => target.toLowerCase().includes('senior'));
  const title = String(announcement?.title || '').toLowerCase();
  const titleMatch = title.includes('senior') || title.includes('osca');
  const isNotified = user?.role === 'senior_citizen_admin'
    && (Boolean(announcement?.notify_senior) || textMatch || titleMatch);

  return isSeniorAuthor || isAssigned || isNotified;
};

export const isPwdAnnouncementVisibleToUser = (announcement, user) => {
  if (isDswdFourPsFdsAnnouncement(announcement)) return false;

  const isPwdAuthor = ['pwd_admin', 'pwd_staff'].includes(announcement?.CreatedBy?.role)
    || Number(announcement?.created_by_user_id) === Number(user?.id);
  const isAssigned = Number(announcement?.assigned_staff_id) === Number(user?.id);
  const targets = flattenValues(announcement?.target_programs);
  const textMatch = targets.some((target) => {
    const normalized = target.toLowerCase();
    return normalized.includes('pwd') || normalized.includes('disabil');
  });
  const title = String(announcement?.title || '').toLowerCase();
  const titleMatch = title.includes('pwd') || title.includes('pdao');
  const isNotified = user?.role === 'pwd_admin'
    && (Boolean(announcement?.notify_pwd) || textMatch || titleMatch);

  return isPwdAuthor || isAssigned || isNotified;
};
