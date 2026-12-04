import React, { useState, useEffect, useCallback } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  Bell,
  CheckCircle2,
  Calendar,
  Clock,
  MapPin,
  AlertCircle,
  Megaphone,
  User,
  Check,
  RefreshCw,
  Info,
  Filter,
  UserCheck,
  XCircle,
} from 'lucide-react';
import { announcementApi, notificationApi, beneficiaryApi, assistanceRequestApi, messageApi } from '../services/api';
import { useAuth } from '../context/AuthContext';

const isDswdFourPsFdsAnnouncement = (announcement) => {
  const creatorRole = announcement?.CreatedBy?.role || announcement?.created_by_role;
  if (!['admin', 'staff', 'barangay'].includes(creatorRole)) return false;

  let targets = announcement?.target_programs || [];
  if (typeof targets === 'string') {
    try { targets = JSON.parse(targets); } catch { targets = [targets]; }
  }
  const targetText = Array.isArray(targets) ? targets.join(' ') : String(targets || '');
  const searchableText = `${announcement?.title || ''} ${announcement?.message || ''} ${announcement?.program || ''} ${announcement?.sector || ''} ${targetText}`.toLowerCase();
  return /\b4\s*ps\b|\bfds\b|family development session/.test(searchableText);
};

const isUnnotifiedFourPsFdsNotification = (notification) => {
  const referenceType = String(notification?.reference_type || '').toLowerCase();
  const type = String(notification?.type || '').toLowerCase();
  const isAnnouncementNotification = referenceType.startsWith('announcement')
    || referenceType === 'event'
    || type === 'announcement';
  const message = `${notification?.title || ''} ${notification?.message || ''}`.toLowerCase();
  return isAnnouncementNotification && /\b4\s*ps\b|\bfds\b|family development session/.test(message);
};

export default function NotificationsPage() {
  const { user } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const [announcements, setAnnouncements] = useState([]);
  const [notifications, setNotifications] = useState([]);
  const [bellItems, setBellItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [activeTab, setActiveTab] = useState('all');
  const [viewMode, setViewMode] = useState('notifications'); // Open See All on the received notification inbox

  useEffect(() => {
    const requestedView = new URLSearchParams(location.search).get('view');
    if (requestedView === 'received' || location.state?.viewMode === 'notifications') {
      setViewMode('notifications');
    } else if (requestedView === 'announcements' || location.state?.viewMode === 'announcements') {
      setViewMode('announcements');
    } else {
      setViewMode('notifications');
    }
  }, [location.key, location.search, location.state?.viewMode]);

  const fetchAnnouncements = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await announcementApi.list();
      let list = res.data?.data || [];
      if (['staff', 'barangay'].includes(user?.role)) {
        list = list.filter((a) => Number(a.assigned_staff_id) === Number(user?.id));
      } else if (user?.role === 'mswdo_admin') {
        list = list.filter((a) => a.created_by_user_id === user.id || ['mswdo_admin', 'mswdo_staff'].includes(a.CreatedBy?.role) || Boolean(a.notify_mswdo));
      } else if (user?.role === 'mswdo_staff') {
        list = list.filter((a) => a.created_by_user_id === user.id || a.assigned_staff_id === user.id || ['mswdo_admin', 'mswdo_staff'].includes(a.CreatedBy?.role));
      } else if (user?.role === 'senior_citizen_admin') {
        list = list.filter((a) => {
          const targets = Array.isArray(a.target_programs) ? a.target_programs : [];
          const textMatch = targets.some((t) => String(t).toLowerCase().includes('senior'));
          const titleMatch = (a.title || '').toLowerCase().includes('senior') || (a.title || '').toLowerCase().includes('osca');
          return a.created_by_user_id === user.id || ['senior_citizen_admin', 'senior_citizen_staff'].includes(a.CreatedBy?.role) || Boolean(a.notify_senior) || textMatch || titleMatch;
        });
      } else if (user?.role === 'senior_citizen_staff') {
        list = list.filter((a) => a.created_by_user_id === user.id || a.assigned_staff_id === user.id || ['senior_citizen_admin', 'senior_citizen_staff'].includes(a.CreatedBy?.role));
      } else if (user?.role === 'pwd_admin') {
        list = list.filter((a) => {
          if (isDswdFourPsFdsAnnouncement(a)) return false;
          const targets = Array.isArray(a.target_programs) ? a.target_programs : [];
          const textMatch = targets.some((t) => String(t).toLowerCase().includes('pwd') || String(t).toLowerCase().includes('disabil'));
          const titleMatch = (a.title || '').toLowerCase().includes('pwd') || (a.title || '').toLowerCase().includes('pdao');
          return a.created_by_user_id === user.id || ['pwd_admin', 'pwd_staff'].includes(a.CreatedBy?.role) || Boolean(a.notify_pwd) || textMatch || titleMatch;
        });
      } else if (user?.role === 'pwd_staff') {
        list = list.filter((a) => a.created_by_user_id === user.id || a.assigned_staff_id === user.id || ['pwd_admin', 'pwd_staff'].includes(a.CreatedBy?.role));
      }
      setAnnouncements(list);
    } catch (err) {
      setError(err.message || 'Failed to load announcements');
    } finally {
      setLoading(false);
    }
  }, [user]);

  const fetchNotifications = useCallback(async () => {
    try {
      const pageSize = 200;
      const allNotifications = [];
      let offset = 0;
      while (true) {
        const res = await notificationApi.list({ limit: pageSize, offset });
        const batch = res.data?.data || [];
        allNotifications.push(...batch);
        if (!res.data?.pagination?.has_more) break;
        offset = res.data.pagination.next_offset;
      }
      setNotifications(user?.role === 'pwd_admin'
        ? allNotifications.filter((notification) => !isUnnotifiedFourPsFdsNotification(notification))
        : allNotifications);
    } catch (err) {
      console.error('Failed to load notifications:', err);
    }
  }, [user?.role]);

  const fetchBellItems = useCallback(async () => {
    const role = user?.role;
    if (!role) {
      setBellItems([]);
      return;
    }
    const canReviewApps = ['admin', 'staff', 'barangay', 'senior_citizen_admin', 'senior_citizen_staff', 'pwd_admin', 'pwd_staff'].includes(role);
    const canReviewAssistance = ['admin', 'staff', 'barangay', 'mswdo_admin', 'mswdo_staff'].includes(role);
    const emptyResponse = { data: { data: [] } };
    const [appsResult, assistanceResult, messagesResult] = await Promise.allSettled([
      canReviewApps ? beneficiaryApi.listApplications() : Promise.resolve(emptyResponse),
      canReviewAssistance ? assistanceRequestApi.list() : Promise.resolve(emptyResponse),
      messageApi.unreadCount(),
    ]);
    const pendingStatus = (status) => ['pending', 'pending review', 'pending_review', 'under review', 'under_review'].includes(String(status || '').toLowerCase());
    const items = [];

    if (appsResult.status === 'fulfilled' && canReviewApps) {
      const apps = appsResult.value.data?.data || [];
      const relevantApps = apps.filter((app) => {
        if (!pendingStatus(app.status)) return false;
        const category = String(app.category || '').toLowerCase();
        if (['admin', 'staff', 'barangay'].includes(role)) return category.includes('4ps') || category.includes('pantawid');
        if (role === 'senior_citizen_admin' || role === 'senior_citizen_staff') return category.includes('senior');
        if (role === 'pwd_admin' || role === 'pwd_staff') return category.includes('pwd') || category.includes('disabilit');
        return false;
      });
      relevantApps.forEach((app) => {
        const name = [app.first_name, app.last_name].filter(Boolean).join(' ') || 'Beneficiary';
        items.push({
          id: `pending-application-${app.id}`,
          title: 'Pending beneficiary application',
          message: `${name} submitted a beneficiary application for ${app.category || 'program review'}.`,
          type: 'application',
          reference_type: 'pending_application',
          created_at: app.updatedAt || app.updated_at || app.createdAt || app.created_at || null,
          is_read: false,
          status: app.status,
          action_path: '/dashboard/beneficiaries?pending=true',
          action_label: 'Review application',
          action_state: { openPending: true },
          synthetic: true,
        });
      });
    }

    if (assistanceResult.status === 'fulfilled' && canReviewAssistance) {
      const requests = assistanceResult.value.data?.data || [];
      const relevantRequests = requests.filter((request) => {
        if (!pendingStatus(request.status)) return false;
        if (['admin', 'staff', 'barangay'].includes(role)) return request.agency === 'DSWD';
        return request.agency === 'MSWDO';
      });
      relevantRequests.forEach((request) => {
        const name = [
          request.Beneficiary?.first_name || request.User?.first_name,
          request.Beneficiary?.last_name || request.User?.last_name,
        ].filter(Boolean).join(' ') || 'Beneficiary';
        items.push({
          id: `pending-assistance-${request.id}`,
          title: 'Pending assistance request',
          message: `${name} requested ${request.type || 'assistance'}${request.priority ? ` (${request.priority} priority)` : ''}.`,
          type: 'assistance',
          reference_type: 'pending_assistance',
          created_at: request.updatedAt || request.updated_at || request.createdAt || request.created_at || null,
          is_read: false,
          status: request.status,
          action_path: '/dashboard/assistance-requests',
          action_label: 'Review request',
          synthetic: true,
        });
      });
    }

    if (messagesResult.status === 'fulfilled') {
      const unreadMessages = messagesResult.value.data?.data?.count || messagesResult.value.data?.count || 0;
      if (unreadMessages > 0) {
        items.push({
          id: 'unread-messages-summary',
          title: 'Unread messages',
          message: `You have ${unreadMessages} unread message${unreadMessages === 1 ? '' : 's'} in your inbox.`,
          type: 'message',
          reference_type: 'message',
          is_read: false,
          action_path: '/dashboard/messages',
          action_label: 'View messages',
          synthetic: true,
        });
      }
    }

    setBellItems(items);
  }, [user?.role]);

  useEffect(() => {
    fetchAnnouncements();
    fetchNotifications();
    fetchBellItems();
  }, [fetchAnnouncements, fetchNotifications, fetchBellItems]);

  const handleMarkAnnouncementAsRead = async (annId) => {
    try {
      await announcementApi.markAsRead(annId);
      setAnnouncements((prev) =>
        prev.map((a) => (a.id === annId ? { ...a, is_read: true, read_at: new Date().toISOString() } : a))
      );
      setNotifications((prev) =>
        prev.map((n) =>
          n.reference_id === annId && isAnnouncementItem(n) ? { ...n, is_read: true } : n
        )
      );
      window.dispatchEvent(new Event('notificationsUpdated'));
    } catch (err) {
      console.error('Failed to mark announcement as read:', err);
    }
  };

  const handleMarkNotificationAsRead = async (notifId, refId = null) => {
    try {
      await notificationApi.markAsRead(notifId);
      setNotifications((prev) =>
        prev.map((n) => (n.id === notifId ? { ...n, is_read: true } : n))
      );
      if (refId) {
        setAnnouncements((prev) =>
          prev.map((a) => (a.id === refId ? { ...a, is_read: true, read_at: new Date().toISOString() } : a))
        );
      }
      window.dispatchEvent(new Event('notificationsUpdated'));
    } catch (err) {
      console.error('Failed to mark notification as read:', err);
    }
  };

  const handleMarkAllAsRead = async () => {
    try {
      await notificationApi.markAllAsRead();
      setNotifications((prev) => prev.map((n) => ({ ...n, is_read: true })));
      setAnnouncements((prev) => prev.map((a) => ({ ...a, is_read: true, read_at: new Date().toISOString() })));
      window.dispatchEvent(new Event('notificationsUpdated'));
    } catch (err) {
      console.error('Failed to mark all as read:', err);
    }
  };

  // Helper to identify whether a notification belongs to Announcements vs System
  const isAnnouncementItem = (item) => {
    if (!item) return false;
    const refType = String(item.reference_type || '').toLowerCase();
    const type = String(item.type || '').toLowerCase();
    const title = String(item.title || '').toLowerCase();
    return (
      refType.startsWith('announcement') ||
      refType === 'event' ||
      type === 'announcement' ||
      title.includes('📢') ||
      title.toLowerCase().startsWith('absent:')
    );
  };

  // Pure system notifications (assistance, applications, distributions, profile/account notices)
  const systemNotifications = notifications.filter((n) => !isAnnouncementItem(n));
  const allReceivedNotifications = [...notifications, ...bellItems].sort((a, b) => {
    const timeA = new Date(a.created_at || a.createdAt || 0).getTime() || 0;
    const timeB = new Date(b.created_at || b.createdAt || 0).getTime() || 0;
    return timeB - timeA;
  });

  // Announcement-related notifications (absence alerts, staff assignments, mswdo notices, etc.)
  const announcementNotifs = notifications.filter((n) => isAnnouncementItem(n));

  // Absence notices (attendance warning notifications)
  const absenceNotifs = announcementNotifs.filter((n) => n.reference_type === 'announcement_absence');

  // Other standalone announcement notices not already covered by a rich announcement
  const otherAnnouncementNotifs = announcementNotifs.filter(
    (n) => n.reference_type !== 'announcement_absence' && !announcements.some((a) => a.id === n.reference_id)
  );

  // Total Event Announcement items count & unread count
  const totalEventItemsCount = announcements.length + absenceNotifs.length + otherAnnouncementNotifs.length;

  const unreadAnnouncementsCount = announcements.filter((a) => !a.is_read).length;
  const unreadAbsenceNotifsCount = absenceNotifs.filter((n) => !n.is_read).length;
  const unreadOtherNotifsCount = otherAnnouncementNotifs.filter((n) => !n.is_read).length;
  const unreadEventAnnouncementsCount = unreadAnnouncementsCount + unreadAbsenceNotifsCount + unreadOtherNotifsCount;

  const unreadSystemNotificationCount = systemNotifications.filter((n) => !n.is_read).length;
  const totalUnread = unreadEventAnnouncementsCount + unreadSystemNotificationCount;

  // Filtered lists by activeTab ('all', 'unread', 'read')
  const filteredAnnouncements = announcements.filter((a) => {
    if (activeTab === 'unread') return !a.is_read;
    if (activeTab === 'read') return a.is_read;
    return true;
  });

  const filteredAbsenceNotifs = absenceNotifs.filter((n) => {
    if (activeTab === 'unread') return !n.is_read;
    if (activeTab === 'read') return n.is_read;
    return true;
  });

  const filteredOtherNotifs = otherAnnouncementNotifs.filter((n) => {
    if (activeTab === 'unread') return !n.is_read;
    if (activeTab === 'read') return n.is_read;
    return true;
  });

  const filteredReceivedNotifications = allReceivedNotifications.filter((n) => {
    if (activeTab === 'unread') return !n.is_read;
    if (activeTab === 'read') return n.is_read;
    return true;
  });
  const unreadReceivedNotificationCount = allReceivedNotifications.filter((n) => !n.is_read).length;

  return (
    <div className="max-w-5xl mx-auto space-y-6 pb-12">
      {/* Minimalist Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-2 border-b border-slate-200/80">
        <div>
          <div className="flex items-center gap-2 mb-1">
            <span className="px-2 py-0.5 text-[10px] font-extrabold uppercase tracking-wider rounded-md bg-blue-50 text-blue-700 border border-blue-100">
              Alerts & Inbox
            </span>
            <span className="text-xs text-slate-400">• Bongabong, Oriental Mindoro</span>
          </div>
          <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-slate-900">
            Notifications & Announcements
          </h1>
          <p className="text-xs text-slate-500 mt-0.5">
            Official municipal communications, absence notifications, and RFID attendance records.
          </p>
        </div>

        <div className="flex items-center gap-2 sm:gap-2.5 flex-wrap shrink-0">
          {totalUnread > 0 && (
            <>
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-xs font-bold">
                <Megaphone className="w-3.5 h-3.5 text-amber-600" />
                {totalUnread} Unread
              </span>
              <button
                type="button"
                onClick={handleMarkAllAsRead}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold transition shadow-2xs active:scale-95"
              >
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                <span>Mark All Read</span>
              </button>
            </>
          )}
        </div>
      </div>

      {/* View Mode Toggle */}
      <div className="flex items-center gap-2 bg-white border border-slate-200 rounded-2xl p-2 shadow-sm">
        <button
          onClick={() => setViewMode('announcements')}
          className={`flex-1 px-4 py-2.5 rounded-xl text-sm font-bold transition flex items-center justify-center gap-2 ${
            viewMode === 'announcements' ? 'bg-dswd-blue text-white shadow-sm' : 'text-slate-600 hover:bg-slate-100'
          }`}
        >
          <span>📢 Event Announcements ({totalEventItemsCount})</span>
          {unreadEventAnnouncementsCount > 0 && (
            <span className="bg-red-500 text-white text-xs font-black px-2 py-0.5 rounded-full">
              {unreadEventAnnouncementsCount}
            </span>
          )}
        </button>
        <button
          onClick={() => setViewMode('notifications')}
          className={`flex-1 px-4 py-2.5 rounded-xl text-sm font-bold transition flex items-center justify-center gap-2 ${
            viewMode === 'notifications' ? 'bg-dswd-blue text-white shadow-sm' : 'text-slate-600 hover:bg-slate-100'
          }`}
        >
          <span>🔔 Received Notifications ({allReceivedNotifications.length})</span>
          {unreadReceivedNotificationCount > 0 && (
            <span className="ml-1 bg-red-500 text-white text-xs font-black px-2 py-0.5 rounded-full">
              {unreadReceivedNotificationCount}
            </span>
          )}
        </button>
      </div>

      {/* Tabs */}
      <div className="flex items-center justify-between bg-white border border-slate-200 rounded-2xl p-2 shadow-sm">
        <div className="flex gap-1">
          <button
            onClick={() => setActiveTab('all')}
            className={`px-4 py-2 rounded-xl text-xs font-bold transition ${
              activeTab === 'all' ? 'bg-dswd-blue text-white shadow-sm' : 'text-slate-600 hover:bg-slate-100'
            }`}
          >
            All ({viewMode === 'announcements' ? totalEventItemsCount : allReceivedNotifications.length})
          </button>
          <button
            onClick={() => setActiveTab('unread')}
            className={`px-4 py-2 rounded-xl text-xs font-bold transition flex items-center gap-1.5 ${
              activeTab === 'unread' ? 'bg-dswd-blue text-white shadow-sm' : 'text-slate-600 hover:bg-slate-100'
            }`}
          >
            Unread ({viewMode === 'announcements' ? unreadEventAnnouncementsCount : unreadReceivedNotificationCount})
          </button>
          <button
            onClick={() => setActiveTab('read')}
            className={`px-4 py-2 rounded-xl text-xs font-bold transition ${
              activeTab === 'read' ? 'bg-dswd-blue text-white shadow-sm' : 'text-slate-600 hover:bg-slate-100'
            }`}
          >
            Read
          </button>
        </div>

        <div className="flex items-center gap-2">
          {totalUnread > 0 && (
            <button
              onClick={handleMarkAllAsRead}
              className="px-3 py-1.5 text-xs font-bold text-dswd-blue hover:bg-blue-50 rounded-lg transition flex items-center gap-1.5"
              title="Mark All as Read"
            >
              <CheckCircle2 className="w-3.5 h-3.5" />
              <span>Mark All Read</span>
            </button>
          )}
          <button
            onClick={() => {
              fetchAnnouncements();
              fetchNotifications();
              fetchBellItems();
            }}
            className="p-2 text-slate-500 hover:text-dswd-blue rounded-lg hover:bg-slate-100 transition"
            title="Refresh"
          >
            <RefreshCw className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Content */}
      {loading ? (
        <div className="bg-white border border-slate-200 rounded-2xl p-12 text-center text-slate-500 shadow-sm">
          <RefreshCw className="w-8 h-8 animate-spin mx-auto mb-2 text-dswd-blue" />
          <p className="font-semibold text-sm">Loading...</p>
        </div>
      ) : error ? (
        <div className="bg-red-50 border border-red-200 rounded-2xl p-6 text-center text-red-700">
          <AlertCircle className="w-8 h-8 mx-auto mb-2" />
          <p className="font-bold text-sm">{error}</p>
        </div>
      ) : viewMode === 'notifications' ? (
        /* SYSTEM NOTIFICATIONS VIEW */
        filteredReceivedNotifications.length === 0 ? (
          <div className="bg-white border border-slate-200 rounded-2xl p-12 text-center text-slate-500 shadow-sm">
            <Bell className="w-12 h-12 text-slate-300 mx-auto mb-3" />
            <p className="font-bold text-slate-800 text-lg">No Notifications Received</p>
            <p className="text-xs text-slate-500 mt-1">You're all caught up! No system alerts at this time.</p>
          </div>
        ) : (
          <div className="space-y-3">
            {filteredReceivedNotifications.map((notif) => (
              <div
                key={notif.id}
                className={`bg-white border rounded-2xl p-5 transition shadow-sm ${
                  !notif.is_read
                    ? 'border-red-300 ring-2 ring-red-500/20 bg-gradient-to-r from-red-50/40 via-white to-white'
                    : 'border-slate-200 opacity-90'
                }`}
              >
                <div className="flex items-start gap-4">
                  <div className={`p-3 rounded-xl ${
                    notif.type === 'distribution' 
                      ? 'bg-emerald-100' 
                      : notif.type === 'assistance'
                      ? 'bg-purple-100'
                      : notif.type === 'application'
                      ? 'bg-amber-100'
                      : 'bg-blue-100'
                  }`}>
                    {notif.type === 'distribution' ? (
                      <CheckCircle2 className="w-6 h-6 text-emerald-600" />
                    ) : notif.type === 'application' ? (
                      <UserCheck className="w-6 h-6 text-amber-600" />
                    ) : notif.type === 'assistance' ? (
                      <AlertCircle className="w-6 h-6 text-purple-600" />
                    ) : (
                      <Bell className="w-6 h-6 text-blue-600" />
                    )}
                  </div>

                  <div className="flex-1 space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <h3 className="font-black text-slate-900 text-lg">{notif.title || 'Notification'}</h3>
                      {!notif.is_read && (
                        <span className="bg-red-500 text-white text-[10px] font-black uppercase px-2 py-0.5 rounded-full">
                          NEW
                        </span>
                      )}
                    </div>

                    <p className="text-sm text-slate-700 leading-relaxed">{notif.message || 'You have a new notification.'}</p>
                    {notif.status && (
                      <span className="inline-flex rounded-full bg-amber-100 px-2.5 py-1 text-xs font-bold text-amber-800">
                        {notif.status}
                      </span>
                    )}

                    <div className="flex items-center justify-between pt-2 border-t border-slate-100">
                      <span className="text-xs text-slate-400">
                        {(notif.created_at || notif.createdAt) ? new Date(notif.created_at || notif.createdAt).toLocaleString() : ''}
                      </span>

                      {notif.synthetic && notif.action_path ? (
                        <button
                          onClick={() => navigate(notif.action_path, { state: notif.action_state })}
                          className="flex items-center gap-1.5 bg-dswd-blue hover:bg-blue-800 text-white font-bold px-3 py-1 rounded-lg text-xs transition"
                        >
                          {notif.action_label || 'Open'}
                        </button>
                      ) : !notif.is_read ? (
                        <button
                          onClick={() => handleMarkNotificationAsRead(notif.id)}
                          className="flex items-center gap-1.5 bg-dswd-blue hover:bg-blue-800 text-white font-bold px-3 py-1 rounded-lg text-xs transition"
                        >
                          <Check className="w-3 h-3" />
                          Mark as Read
                        </button>
                      ) : (
                        <span className="text-xs font-semibold text-emerald-700">Read</span>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )
      ) : (
        /* EVENT ANNOUNCEMENTS VIEW */
        filteredAnnouncements.length === 0 && filteredAbsenceNotifs.length === 0 && filteredOtherNotifs.length === 0 ? (
          <div className="bg-white border border-slate-200 rounded-2xl p-12 text-center text-slate-500 shadow-sm">
            <Megaphone className="w-12 h-12 text-slate-300 mx-auto mb-3" />
            <p className="font-bold text-slate-800 text-lg">No Announcements Here</p>
            <p className="text-xs text-slate-500 mt-1">You're all caught up! Check back later for official updates.</p>
          </div>
        ) : (
          <div className="space-y-4">
            {/* Absence Notices */}
            {filteredAbsenceNotifs.map((notif) => (
              <div
                key={`absence-${notif.id}`}
                className={`bg-white border rounded-2xl p-5 transition shadow-sm relative overflow-hidden ${
                  !notif.is_read
                    ? 'border-red-300 ring-2 ring-red-500/20 bg-gradient-to-r from-red-50/50 via-white to-white'
                    : 'border-slate-200 opacity-90'
                }`}
              >
                <div className="flex items-start gap-4">
                  <div className="p-3 rounded-xl bg-red-100 shrink-0">
                    <XCircle className="w-6 h-6 text-red-600" />
                  </div>

                  <div className="flex-1 space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="bg-red-100 text-red-800 font-extrabold px-2.5 py-0.5 rounded-md text-xs border border-red-300 flex items-center gap-1">
                          <XCircle className="w-3.5 h-3.5 text-red-600" />
                          RFID ATTENDANCE ABSENCE NOTICE
                        </span>
                        <span className="text-xs text-slate-400">
                          {new Date(notif.created_at || notif.createdAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}
                        </span>
                      </div>
                      {!notif.is_read && (
                        <span className="bg-red-500 text-white text-[10px] font-black uppercase px-2 py-0.5 rounded-full">
                          NEW
                        </span>
                      )}
                    </div>

                    <h3 className="font-black text-slate-900 text-lg">{notif.title}</h3>
                    <p className="text-sm text-slate-700 leading-relaxed">{notif.message}</p>

                    <div className="flex items-center justify-between pt-2 border-t border-slate-100">
                      <span className="text-xs text-slate-400">
                        {new Date(notif.created_at || notif.createdAt).toLocaleString()}
                      </span>

                      {!notif.is_read ? (
                        <button
                          onClick={() => handleMarkNotificationAsRead(notif.id, notif.reference_id)}
                          className="flex items-center gap-1.5 bg-red-600 hover:bg-red-700 text-white font-bold px-3 py-1 rounded-lg text-xs transition"
                        >
                          <Check className="w-3 h-3" />
                          Mark as Read
                        </button>
                      ) : (
                        <div className="flex items-center gap-1 text-emerald-700 font-bold bg-emerald-50 px-3 py-1 rounded-lg border border-emerald-200 text-xs">
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          <span>Acknowledged</span>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            ))}

            {/* Other Announcement Notices (e.g. Staff/MSWDO Notices) */}
            {filteredOtherNotifs.map((notif) => (
              <div
                key={`other-ann-${notif.id}`}
                className={`bg-white border rounded-2xl p-5 transition shadow-sm relative overflow-hidden ${
                  !notif.is_read
                    ? 'border-blue-300 ring-2 ring-blue-500/20 bg-gradient-to-r from-blue-50/50 via-white to-white'
                    : 'border-slate-200 opacity-90'
                }`}
              >
                <div className="flex items-start gap-4">
                  <div className="p-3 rounded-xl bg-blue-100 shrink-0">
                    <Megaphone className="w-6 h-6 text-blue-600" />
                  </div>

                  <div className="flex-1 space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="bg-blue-100 text-blue-800 font-extrabold px-2.5 py-0.5 rounded-md text-xs border border-blue-300 flex items-center gap-1">
                          <Megaphone className="w-3.5 h-3.5 text-blue-600" />
                          OFFICIAL ACTIVITY NOTICE
                        </span>
                        <span className="text-xs text-slate-400">
                          {new Date(notif.created_at || notif.createdAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}
                        </span>
                      </div>
                      {!notif.is_read && (
                        <span className="bg-blue-500 text-white text-[10px] font-black uppercase px-2 py-0.5 rounded-full">
                          NEW
                        </span>
                      )}
                    </div>

                    <h3 className="font-black text-slate-900 text-lg">{notif.title}</h3>
                    <p className="text-sm text-slate-700 leading-relaxed">{notif.message}</p>

                    <div className="flex items-center justify-between pt-2 border-t border-slate-100">
                      <span className="text-xs text-slate-400">
                        {new Date(notif.created_at || notif.createdAt).toLocaleString()}
                      </span>

                      {!notif.is_read ? (
                        <button
                          onClick={() => handleMarkNotificationAsRead(notif.id, notif.reference_id)}
                          className="flex items-center gap-1.5 bg-dswd-blue hover:bg-blue-800 text-white font-bold px-3 py-1 rounded-lg text-xs transition"
                        >
                          <Check className="w-3 h-3" />
                          Mark as Read
                        </button>
                      ) : (
                        <div className="flex items-center gap-1 text-emerald-700 font-bold bg-emerald-50 px-3 py-1 rounded-lg border border-emerald-200 text-xs">
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          <span>Read</span>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            ))}
            {filteredAnnouncements.map((ann) => (
              <div
                key={ann.id}
                className={`bg-white border rounded-2xl p-6 transition shadow-sm relative overflow-hidden ${
                  !ann.is_read
                    ? 'border-blue-300 ring-2 ring-blue-500/20 bg-gradient-to-r from-blue-50/40 via-white to-white'
                    : 'border-slate-200 opacity-90'
                }`}
              >
                {!ann.is_read && (
                  <div className="absolute top-0 right-0 bg-gradient-to-l from-blue-600 to-indigo-600 text-white text-[10px] font-black uppercase tracking-wider px-3 py-1 rounded-bl-xl shadow-sm">
                    NEW UNREAD ANNOUNCEMENT
                  </div>
                )}

                <div className="space-y-4">
                  <div className="flex items-start justify-between gap-4 pr-16">
                    <div className="space-y-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        {ann.priority === 'Urgent' ? (
                          <span className="bg-red-100 text-red-800 font-black px-2.5 py-0.5 rounded-md text-xs border border-red-300">
                            🔴 URGENT
                          </span>
                        ) : ann.priority === 'High' ? (
                          <span className="bg-orange-100 text-orange-800 font-bold px-2.5 py-0.5 rounded-md text-xs border border-orange-200">
                            🟠 HIGH PRIORITY
                          </span>
                        ) : ann.priority === 'Medium' ? (
                          <span className="bg-blue-100 text-blue-800 font-bold px-2.5 py-0.5 rounded-md text-xs border border-blue-200">
                            🔵 MEDIUM PRIORITY
                          </span>
                        ) : (
                          <span className="bg-slate-100 text-slate-700 font-semibold px-2.5 py-0.5 rounded-md text-xs">
                            ⚪ NOTICE
                          </span>
                        )}

                        {/* RFID Attendance Status Badge for Beneficiary */}
                        {ann.attendance_status === 'Present' ? (
                          <span className="bg-emerald-100 text-emerald-800 font-extrabold px-2.5 py-0.5 rounded-md text-xs border border-emerald-300 flex items-center gap-1">
                            <UserCheck className="w-3.5 h-3.5 text-emerald-600" />
                            ATTENDANCE CONFIRMED PRESENT
                          </span>
                        ) : ann.attendance_status === 'Absent' ? (
                          <span className="bg-red-100 text-red-800 font-extrabold px-2.5 py-0.5 rounded-md text-xs border border-red-300 flex items-center gap-1">
                            <XCircle className="w-3.5 h-3.5 text-red-600" />
                            MARKED ABSENT
                          </span>
                        ) : (
                          <span className="bg-amber-50 text-amber-800 font-bold px-2.5 py-0.5 rounded-md text-xs border border-amber-200">
                            ⏱️ ATTENDANCE PENDING
                          </span>
                        )}

                        <span className="text-xs text-slate-400">
                          Posted: {new Date(ann.created_at || ann.createdAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}
                        </span>
                      </div>

                      <h3 className="text-xl font-black text-slate-900 pt-1 leading-snug">{ann.title}</h3>
                    </div>
                  </div>

                  <div className="bg-slate-50/80 border border-slate-200/80 rounded-xl p-4 text-sm text-slate-800 leading-relaxed font-medium">
                    {ann.message}
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-3 gap-3 bg-blue-50/50 border border-blue-100 rounded-xl p-3.5 text-xs text-slate-700">
                    {ann.event_date ? (
                      <div className="flex items-center gap-2 font-bold text-blue-950">
                        <Calendar className="w-4 h-4 text-blue-600 shrink-0" />
                        <span>Date: {ann.event_date}</span>
                      </div>
                    ) : null}

                    {ann.event_time ? (
                      <div className="flex items-center gap-2 font-bold text-blue-950">
                        <Clock className="w-4 h-4 text-blue-600 shrink-0" />
                        <span>Time: {ann.event_time}</span>
                      </div>
                    ) : null}

                    {ann.venue ? (
                      <div className="flex items-center gap-2 font-bold text-red-950 md:col-span-1">
                        <MapPin className="w-4 h-4 text-red-600 shrink-0" />
                        <span className="truncate">Venue: {ann.venue}</span>
                      </div>
                    ) : null}
                  </div>

                  <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 text-xs text-amber-950 font-bold flex items-center gap-2">
                    <span>💳 Instruction: Bring your RFID card for your Attendance.</span>
                  </div>

                  {/* Attendance verification info */}
                  {ann.attendance_status === 'Present' && (
                    <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-3 text-xs text-emerald-900 flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <UserCheck className="w-4 h-4 text-emerald-600 shrink-0" />
                        <span>Your RFID card was successfully scanned at this event.</span>
                      </div>
                      <span className="font-mono text-[11px] font-bold text-emerald-700">
                        Scanned at: {ann.scanned_at ? new Date(ann.scanned_at).toLocaleString() : 'Present'}
                      </span>
                    </div>
                  )}

                  {ann.attendance_status === 'Absent' && (
                    <div className="bg-red-50 border border-red-200 rounded-xl p-3 text-xs text-red-900 flex items-center gap-2">
                      <XCircle className="w-4 h-4 text-red-600 shrink-0" />
                      <span>You were marked absent for this event. Please contact the municipal office for more information.</span>
                    </div>
                  )}

                  <div className="flex items-center justify-between pt-2 text-xs border-t border-slate-100">
                    <div className="flex items-center gap-2 text-slate-500">
                      <User className="w-3.5 h-3.5 text-slate-400" />
                      <span>Administrator: <strong className="text-slate-700">{ann.CreatedBy?.first_name || 'Admin'} {ann.CreatedBy?.last_name || ''}</strong></span>
                    </div>

                    {!ann.is_read ? (
                      <button
                        onClick={() => handleMarkAnnouncementAsRead(ann.id)}
                        className="flex items-center gap-1.5 bg-dswd-blue hover:bg-blue-800 text-white font-bold px-4 py-2 rounded-xl transition shadow-sm active:scale-95"
                      >
                        <Check className="w-4 h-4" />
                        Mark as Read
                      </button>
                    ) : (
                      <div className="flex items-center gap-1 text-emerald-700 font-bold bg-emerald-50 px-3 py-1 rounded-lg border border-emerald-200">
                        <CheckCircle2 className="w-4 h-4" />
                        <span>Read {ann.read_at ? new Date(ann.read_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''}</span>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )
      )}
    </div>
  );
}
