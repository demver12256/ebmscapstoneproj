import { useAuth } from '../../context/AuthContext';
import { useNavigate } from 'react-router-dom';
import { Search, Bell, Moon, Sun, ChevronDown, CheckCheck, Users, MessageSquare, Megaphone, UserPlus, Package, Clock, X, Menu, ExternalLink, AlertCircle, UserCheck, Info, HandHeart, FileText, CreditCard, User, Lock, LogOut, KeyRound, Eye, EyeOff, Smartphone } from 'lucide-react';
import { useState, useEffect, useRef, useCallback } from 'react';
import { notificationApi, beneficiaryApi, messageApi, assistanceRequestApi, authApi } from '../../services/api';
import { useDarkMode } from '../../hooks/useDarkMode';
import { API_ORIGIN } from '../../config/api';
import GlobalSearch from './GlobalSearch';

export default function Header({ mobileMenuOpen = false, onOpenMobileMenu }) {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const { isDark, toggle: toggleDarkMode } = useDarkMode();
  const [unreadCount, setUnreadCount] = useState(0);

  // Notification dropdown state
  const [showDropdown, setShowDropdown] = useState(false);
  const [notifications, setNotifications] = useState([]);
  const [pendingApplications, setPendingApplications] = useState([]);
  const [pendingAssistance, setPendingAssistance] = useState([]);
  const [unreadMessages, setUnreadMessages] = useState(0);
  const [dropdownLoading, setDropdownLoading] = useState(false);
  const [activeTab, setActiveTab] = useState('all'); // 'all' or 'unread'
  const dropdownRef = useRef(null);
  const bellRef = useRef(null);

  // User profile dropdown state
  const [showUserMenu, setShowUserMenu] = useState(false);
  const userMenuRef = useRef(null);
  const userAvatarRef = useRef(null);

  // Beneficiary profile picture
  const [beneficiaryProfilePic, setBeneficiaryProfilePic] = useState(null);
  const [beneficiaryStatus, setBeneficiaryStatus] = useState(null);

  // Change password modal state
  const [showChangePwModal, setShowChangePwModal] = useState(false);
  const [pwForm, setPwForm] = useState({ current_password: '', new_password: '', confirm_password: '' });
  const [pwLoading, setPwLoading] = useState(false);
  const [pwError, setPwError] = useState(null);
  const [pwSuccess, setPwSuccess] = useState(null);
  const [showPwFields, setShowPwFields] = useState({ current: false, new: false, confirm: false });

  const isDswdStaff = user?.role === 'staff' || user?.role === 'barangay';
  const isDswdAdmin = user?.role === 'admin' || isDswdStaff;
  const isSeniorAdmin = user?.role === 'senior_citizen_admin' || user?.role === 'senior_citizen_staff';
  const isPwdAdmin = user?.role === 'pwd_admin' || user?.role === 'pwd_staff';
  const isMswdoAdmin = user?.role === 'mswdo_admin' || user?.role === 'mswdo_staff';
  const canReviewApps = isDswdAdmin || isSeniorAdmin || isPwdAdmin;
  const canReviewAssistance = ['admin', 'staff', 'barangay', 'mswdo_admin', 'mswdo_staff'].includes(user?.role);
  const isAdmin = ['admin', 'mswdo_admin', 'senior_citizen_admin', 'pwd_admin'].includes(user?.role);
  const isStaff = user?.role === 'staff' || user?.role === 'barangay';
  const adminScannerLabel = {
    admin: '4Ps Beneficiary RFID Scanner',
    senior_citizen_admin: 'Senior Citizen Beneficiary RFID Scanner',
    pwd_admin: 'PWD Beneficiary RFID Scanner',
  }[user?.role];

  const filterPendingApps = useCallback((apps) => {
    return apps.filter(a => {
      const isPendingStatus = a.status === 'pending' || a.status === 'Pending' ||
        a.status === 'Pending Review' || a.status === 'pending_review' ||
        a.status === 'Under Review' || a.status === 'under_review';
      if (!isPendingStatus) return false;
      if (user?.role === 'admin' || user?.role === 'staff' || user?.role === 'barangay') {
        const cat = String(a.category || '').toLowerCase();
        return cat.includes('4ps') || cat.includes('pantawid');
      }
      if (user?.role === 'senior_citizen_admin' || user?.role === 'senior_citizen_staff') {
        const cat = String(a.category || '').toLowerCase();
        return cat.includes('senior');
      }
      if (user?.role === 'pwd_admin' || user?.role === 'pwd_staff') {
        const cat = String(a.category || '').toLowerCase();
        return cat.includes('pwd') || cat.includes('disabilit');
      }
      return false; // MSWDO and other roles do not manage applications
    });
  }, [user?.role]);

  const filterPendingAssistance = useCallback((requests) => {
    return (requests || []).filter(r => {
      const isPending = r.status === 'Pending' || r.status === 'pending' ||
        r.status === 'Under Review' || r.status === 'under_review';
      if (!isPending) return false;
      // DSWD strictly sees only DSWD requests; MSWDO strictly sees only MSWDO requests
      if (['admin', 'staff', 'barangay'].includes(user?.role)) {
        return r.agency === 'DSWD';
      }
      if (['mswdo_admin', 'mswdo_staff'].includes(user?.role)) {
        return r.agency === 'MSWDO';
      }
      return false; // Senior and PWD never receive assistance requests
    });
  }, [user?.role]);

  // Time ago helper
  const timeAgo = (dateStr) => {
    if (!dateStr) return '';
    const now = new Date();
    const date = new Date(dateStr);
    const diffMs = now - date;
    const diffMins = Math.floor(diffMs / 60000);
    const diffHours = Math.floor(diffMs / 3600000);
    const diffDays = Math.floor(diffMs / 86400000);
    const diffWeeks = Math.floor(diffDays / 7);

    if (diffMins < 1) return 'Just now';
    if (diffMins < 60) return `${diffMins}m ago`;
    if (diffHours < 24) return `${diffHours}h ago`;
    if (diffDays < 7) return `${diffDays}d ago`;
    return `${diffWeeks}w ago`;
  };

  const fetchUnreadCount = useCallback(async () => {
    try {
      const res = await notificationApi.unreadCount();
      setUnreadCount(res.data?.data?.count || 0);
    } catch (err) {
      console.error('Failed to fetch unread count:', err);
    }
  }, []);

  // Compute total badge count from all sources
  const computeTotalBadge = useCallback(() => {
    let total = unreadCount;
    if (canReviewApps) {
      total += pendingApplications.length;
    }
    if (canReviewAssistance) {
      total += pendingAssistance.length;
    }
    if (unreadMessages > 0) total += unreadMessages;
    return total;
  }, [unreadCount, canReviewApps, pendingApplications.length, canReviewAssistance, pendingAssistance.length, unreadMessages]);

  useEffect(() => {
    if (user) {
      if (user.role !== 'beneficiary' || beneficiaryStatus === 'Approved') {
        fetchUnreadCount();
      }
      // Pre-fetch pending beneficiary applications for sector admins only
      if (canReviewApps) {
        beneficiaryApi.listApplications().then(res => {
          const apps = res.data?.data || [];
          setPendingApplications(filterPendingApps(apps));
        }).catch(() => {});
      } else {
        setPendingApplications([]);
      }

      if (canReviewAssistance) {
        assistanceRequestApi.list().then(res => {
          const requests = res.data?.data || [];
          setPendingAssistance(filterPendingAssistance(requests));
        }).catch(() => {});
      } else {
        setPendingAssistance([]);
      }

      messageApi.unreadCount().then(res => {
        setUnreadMessages(res.data?.data?.count || res.data?.count || 0);
      }).catch(() => {});

      const handleUpdate = () => fetchUnreadCount();
      window.addEventListener('notificationsUpdated', handleUpdate);
      const interval = setInterval(() => {
        if (user.role !== 'beneficiary' || beneficiaryStatus === 'Approved') {
        fetchUnreadCount();
      }
        // Refresh counts periodically
        if (canReviewApps) {
          beneficiaryApi.listApplications().then(res => {
            const apps = res.data?.data || [];
            setPendingApplications(filterPendingApps(apps));
          }).catch(() => {});
        }
        if (canReviewAssistance) {
          assistanceRequestApi.list().then(res => {
            const requests = res.data?.data || [];
            setPendingAssistance(filterPendingAssistance(requests));
          }).catch(() => {});
        } else {
          setPendingAssistance([]);
        }
        messageApi.unreadCount().then(res => {
          setUnreadMessages(res.data?.data?.count || res.data?.count || 0);
        }).catch(() => {});
      }, 30000);
      return () => {
        window.removeEventListener('notificationsUpdated', handleUpdate);
        clearInterval(interval);
      };
    }
  }, [user, fetchUnreadCount, isAdmin, isStaff]);

  // Close dropdown on click outside
  useEffect(() => {
    const handleClickOutside = (e) => {
      if (
        dropdownRef.current && !dropdownRef.current.contains(e.target) &&
        bellRef.current && !bellRef.current.contains(e.target)
      ) {
        setShowDropdown(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Load dropdown data when opened
  const loadDropdownData = useCallback(async () => {
    setDropdownLoading(true);
    try {
      // Notifications
      const notifRes = await notificationApi.list();
      setNotifications(notifRes.data?.data || []);

      // Pending beneficiary applications for sector admins only
      if (canReviewApps) {
        try {
          const appRes = await beneficiaryApi.listApplications();
          const apps = appRes.data?.data || [];
          setPendingApplications(filterPendingApps(apps));
        } catch (e) {
          console.error('Failed to load applications:', e);
        }
      } else {
        setPendingApplications([]);
      }

      // Pending assistance requests
      if (canReviewAssistance) {
        try {
          const assistRes = await assistanceRequestApi.list();
          const requests = assistRes.data?.data || [];
          setPendingAssistance(filterPendingAssistance(requests));
        } catch (e) {
          console.error('Failed to load assistance requests:', e);
        }
      } else {
        setPendingAssistance([]);
      }

      // Unread messages
      try {
        const msgRes = await messageApi.unreadCount();
        setUnreadMessages(msgRes.data?.data?.count || msgRes.data?.count || 0);
      } catch (e) {
        console.error('Failed to load unread messages:', e);
      }
    } catch (err) {
      console.error('Failed to load dropdown data:', err);
    } finally {
      setDropdownLoading(false);
    }
  }, [isAdmin, isStaff]);

  const toggleDropdown = () => {
    const willOpen = !showDropdown;
    setShowDropdown(willOpen);
    if (willOpen) {
      loadDropdownData();
    }
  };

  const handleMarkAsRead = async (notifId, e) => {
    e.stopPropagation();
    try {
      await notificationApi.markAsRead(notifId);
      setNotifications(prev => prev.map(n => n.id === notifId ? { ...n, is_read: true } : n));
      if (user.role !== 'beneficiary' || beneficiaryStatus === 'Approved') {
        fetchUnreadCount();
      }
      window.dispatchEvent(new Event('notificationsUpdated'));
    } catch (err) {
      console.error('Failed to mark as read:', err);
    }
  };

  const handleMarkAllAsRead = async () => {
    try {
      await notificationApi.markAllAsRead();
      setNotifications(prev => prev.map(n => ({ ...n, is_read: true })));
      setUnreadCount(0);
      window.dispatchEvent(new Event('notificationsUpdated'));
    } catch (err) {
      console.error('Failed to mark all as read:', err);
    }
  };

  // Get notification icon based on type
  const getNotifIcon = (notif) => {
    const type = notif.reference_type || notif.type || '';
    if (type.includes('payout') || notif.reference_type === 'payout_verification') {
      return <CreditCard className="w-4 h-4 text-purple-600" />;
    }
    if (type.includes('announcement') || type.includes('megaphone')) {
      return <Megaphone className="w-4 h-4 text-blue-500" />;
    }
    if (type.includes('enrollment') || type.includes('enroll')) {
      return <UserPlus className="w-4 h-4 text-green-500" />;
    }
    if (type.includes('distribution') || type.includes('benefit')) {
      return <Package className="w-4 h-4 text-purple-500" />;
    }
    if (type.includes('approval') || type.includes('approved')) {
      return <UserCheck className="w-4 h-4 text-emerald-500" />;
    }
    if (type.includes('message')) {
      return <MessageSquare className="w-4 h-4 text-indigo-500" />;
    }
    return <Info className="w-4 h-4 text-blue-500" />;
  };

  // Get icon background color
  const getNotifIconBg = (notif) => {
    const type = notif.reference_type || notif.type || '';
    if (type.includes('payout') || notif.reference_type === 'payout_verification') return 'bg-purple-100';
    if (type.includes('announcement')) return 'bg-blue-100';
    if (type.includes('enrollment') || type.includes('enroll')) return 'bg-green-100';
    if (type.includes('distribution') || type.includes('benefit')) return 'bg-purple-100';
    if (type.includes('approval') || type.includes('approved')) return 'bg-emerald-100';
    if (type.includes('message')) return 'bg-indigo-100';
    return 'bg-blue-100';
  };

  // Filter notifications based on tab
  const filteredNotifications = activeTab === 'unread'
    ? notifications.filter(n => !n.is_read)
    : notifications;

  // Check if there are any items to show
  const hasAnyItems = (isAdmin || isStaff)
    ? (pendingApplications.length > 0 || (canReviewAssistance && pendingAssistance.length > 0) || unreadMessages > 0 || filteredNotifications.length > 0)
    : (unreadMessages > 0 || filteredNotifications.length > 0);

  const totalBadge = computeTotalBadge();

  // Generate initials for avatar
  const getInitials = () => {
    if (!user) return 'U';
    return `${user.first_name?.[0] || ''}${user.last_name?.[0] || ''}`.toUpperCase();
  };

  const getUserRoleLabel = () => {
    if (!user) return '';
    if (user.role === 'admin') return 'DSWD Administrator';
    if (user.role === 'mswdo_admin') return 'MSWDO Administrator';
    if (user.role === 'senior_citizen_admin') return 'OSCA Administrator';
    if (user.role === 'pwd_admin') return 'PDAO Administrator';
    if (['staff', 'barangay'].includes(user.role)) return 'DSWD Staff';
    if (user.role === 'mswdo_staff') return 'MSWDO Staff';
    if (user.role === 'senior_citizen_staff') return 'OSCA Staff';
    if (user.role === 'pwd_staff') return 'PDAO Staff';
    if (user.role === 'beneficiary') return 'Beneficiary Member';
    return user.role;
  };

  const getBackendBaseUrl = () => {
    return API_ORIGIN;
  };

  // Fetch beneficiary profile picture
  useEffect(() => {
    if (user?.role === 'beneficiary') {
      beneficiaryApi.getMe().then(res => {
        const b = res.data?.data;
        if (b) setBeneficiaryStatus(b.status);
        const pic = b?.profile_picture;
        if (pic) setBeneficiaryProfilePic(`${getBackendBaseUrl()}/${pic}`);
      }).catch(() => {});
    }
  }, [user]);

  const isBeneficiary = user?.role === 'beneficiary';
  const isApprovedBeneficiary = isBeneficiary && beneficiaryStatus === 'Approved';
  const showNotificationBell = !isBeneficiary || isApprovedBeneficiary;

  // Close user menu on outside click
  useEffect(() => {
    const handleClickOutside = (e) => {
      if (
        userMenuRef.current && !userMenuRef.current.contains(e.target) &&
        userAvatarRef.current && !userAvatarRef.current.contains(e.target)
      ) {
        setShowUserMenu(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const handleChangePassword = async (e) => {
    e.preventDefault();
    setPwError(null);
    setPwSuccess(null);
    if (pwForm.new_password !== pwForm.confirm_password) {
      setPwError('Ang bagong password at confirm password ay hindi magkatugma.');
      return;
    }
    if (pwForm.new_password.length < 6) {
      setPwError('Ang bagong password ay dapat hindi bababa sa 6 characters.');
      return;
    }
    setPwLoading(true);
    try {
      await authApi.changePassword({ current_password: pwForm.current_password, new_password: pwForm.new_password });
      setPwSuccess('Matagumpay na napalitan ang iyong password!');
      setPwForm({ current_password: '', new_password: '', confirm_password: '' });
      setTimeout(() => { setShowChangePwModal(false); setPwSuccess(null); }, 2000);
    } catch (err) {
      setPwError(err.response?.data?.message || 'Hindi mapalitan ang password. Subukan muli.');
    } finally {
      setPwLoading(false);
    }
  };

  const handleLogout = () => {
    logout();
    navigate('/?login=true');
  };

  return (
    <>
    <header className="sticky top-0 z-30 flex min-w-0 items-center justify-between border-b border-slate-200 bg-white px-3 py-3 shadow-sm sm:px-6 sm:py-4">
      {/* Functional Global Search Input Bar */}
      <GlobalSearch />
      <div className="flex shrink-0 items-center gap-2 sm:ml-4">
        <button
          type="button"
          onClick={onOpenMobileMenu}
          aria-label="Open navigation menu"
          aria-haspopup="dialog"
          aria-expanded={mobileMenuOpen}
          aria-controls="mobile-navigation-panel"
          className="rounded-lg p-2 text-slate-600 transition hover:bg-slate-100 lg:hidden"
        >
          <Menu className="h-5 w-5" />
        </button>
        <div className="flex items-center gap-2 text-base font-bold tracking-tight text-dswd-blue sm:hidden">
          <img src="/beniaid-logo.png" alt="BeneAid logo" className="h-8 w-8 rounded-full bg-white object-contain shadow-xs" />
          <span>BeneAid</span>
        </div>
      </div>

      {/* Right Side Header Items */}
      <div className="ml-auto flex shrink-0 items-center gap-2 sm:gap-5">
        {/* Notifications Bell with Dropdown (only for staff/admin or approved beneficiaries) */}
        {showNotificationBell && (
        <div className="relative">
          <button 
            ref={bellRef}
            onClick={toggleDropdown}
            className={`relative rounded-xl p-1.5 transition sm:p-2 ${showDropdown ? 'bg-blue-100 text-blue-600' : 'bg-slate-50 hover:bg-slate-100 text-slate-600'}`}
          >
            <Bell className="h-5 w-5" />
            {totalBadge > 0 && (
              <span className="absolute -top-0.5 -right-0.5 flex h-5 w-5 items-center justify-center rounded-full bg-red-500 text-[9px] font-bold text-white shadow-sm ring-2 ring-white">
                {totalBadge > 99 ? '99+' : totalBadge}
              </span>
            )}
          </button>

          {/* Notification Dropdown Panel */}
          {showDropdown && (
            <div
              ref={dropdownRef}
              className="fixed inset-x-3 top-[4.5rem] z-50 max-h-[85dvh] overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl md:absolute md:inset-x-auto md:right-0 md:top-full md:mt-2 md:max-h-[540px] md:w-[400px]"
              style={{ boxShadow: '0 12px 48px rgba(0,0,0,0.18)' }}
            >
              {/* Header */}
              <div className="px-4 pt-4 pb-2 border-b border-slate-100">
                <div className="flex items-center justify-between mb-3">
                  <h3 className="text-xl font-bold text-slate-900">Notifications</h3>
                  <button
                    onClick={() => setShowDropdown(false)}
                    className="p-1.5 rounded-lg hover:bg-slate-100 text-slate-400 hover:text-slate-600 transition"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>

                {/* Tabs */}
                <div className="flex gap-1 items-center">
                  <button
                    onClick={() => setActiveTab('all')}
                    className={`px-3.5 py-1.5 rounded-full text-xs font-semibold transition ${
                      activeTab === 'all'
                        ? 'bg-blue-600 text-white'
                        : 'text-slate-500 hover:bg-slate-100'
                    }`}
                  >
                    All
                  </button>
                  <button
                    onClick={() => setActiveTab('unread')}
                    className={`px-3.5 py-1.5 rounded-full text-xs font-semibold transition ${
                      activeTab === 'unread'
                        ? 'bg-blue-600 text-white'
                        : 'text-slate-500 hover:bg-slate-100'
                    }`}
                  >
                    Unread
                  </button>
                  {unreadCount > 0 && (
                    <button
                      onClick={handleMarkAllAsRead}
                      className="ml-auto flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-medium text-blue-600 hover:bg-blue-50 transition"
                      title="Mark all as read"
                    >
                      <CheckCheck className="w-3.5 h-3.5" />
                      Mark all read
                    </button>
                  )}
                </div>
              </div>

              {/* Scrollable Content */}
              <div className="overflow-y-auto max-h-[390px] px-2 py-1" style={{ scrollbarWidth: 'thin' }}>
                {dropdownLoading ? (
                  <div className="flex flex-col items-center justify-center py-12">
                    <div className="h-8 w-8 animate-spin rounded-full border-3 border-blue-500 border-t-transparent" />
                    <p className="text-xs text-slate-400 mt-3">Loading notifications...</p>
                  </div>
                ) : !hasAnyItems ? (
                  /* Empty State */
                  <div className="flex flex-col items-center justify-center py-12">
                    <div className="w-16 h-16 rounded-full bg-slate-100 flex items-center justify-center mb-3">
                      <Bell className="w-7 h-7 text-slate-300" />
                    </div>
                    <p className="text-sm font-semibold text-slate-500">No notifications yet</p>
                    <p className="text-xs text-slate-400 mt-1">You're all caught up! 🎉</p>
                  </div>
                ) : (
                  <>
                    {/* ━━━ Pending Beneficiary Applications (Admin only) ━━━ */}
                    {canReviewApps && pendingApplications.length > 0 && (
                      <div className="py-1">
                        <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest px-2 py-2">
                          🔔 {isSeniorAdmin ? 'Pending Senior Citizen Approvals' : isPwdAdmin ? 'Pending PWD Approvals' : 'Pending 4Ps Approvals'} ({pendingApplications.length})
                        </p>
                        {pendingApplications.slice(0, 5).map((app) => (
                          <button
                            key={`app-${app.id}`}
                            onClick={() => {
                              setShowDropdown(false);
                              navigate('/dashboard/beneficiaries?pending=true', { state: { openPending: true } });
                            }}
                            className="w-full flex items-start gap-3 px-3 py-3 rounded-xl hover:bg-amber-50 transition text-left group"
                          >
                            <div className="flex-shrink-0">
                              <div className="h-11 w-11 rounded-full bg-gradient-to-br from-amber-400 to-orange-500 flex items-center justify-center shadow-sm relative">
                                <Users className="w-5 h-5 text-white" />
                                <span className="absolute -bottom-0.5 -right-0.5 w-4.5 h-4.5 rounded-full bg-amber-500 border-2 border-white flex items-center justify-center">
                                  <Clock className="w-2.5 h-2.5 text-white" />
                                </span>
                              </div>
                            </div>
                            <div className="flex-1 min-w-0">
                              <p className="text-[13px] text-slate-800 leading-snug">
                                <span className="font-bold">{app.first_name} {app.last_name}</span>
                                {' '}submitted a beneficiary application
                              </p>
                              <div className="flex items-center gap-2 mt-1">
                                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-amber-100 text-amber-700 text-[10px] font-semibold">
                                  <Clock className="w-2.5 h-2.5" />
                                  {app.status}
                                </span>
                                <span className="text-[11px] text-slate-400">{timeAgo(app.createdAt)}</span>
                              </div>
                            </div>
                            <div className="flex-shrink-0 mt-2">
                              <span className="w-3 h-3 rounded-full bg-amber-400 block animate-pulse" />
                            </div>
                          </button>
                        ))}
                        {pendingApplications.length > 5 && (
                          <button
                            onClick={() => {
                              setShowDropdown(false);
                              navigate('/dashboard/beneficiaries?pending=true', { state: { openPending: true } });
                            }}
                            className="w-full text-center py-2 text-xs font-bold text-amber-600 hover:text-amber-700 hover:bg-amber-50 rounded-lg transition"
                          >
                            View all {pendingApplications.length} pending applications →
                          </button>
                        )}
                      </div>
                    )}

                    {/* ━━━ Pending Assistance Requests (DSWD & MSWDO only) ━━━ */}
                    {canReviewAssistance && pendingAssistance.length > 0 && (
                      <div className="py-1">
                        <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest px-2 py-2">
                          🆘 Assistance Requests ({pendingAssistance.length})
                        </p>
                        {pendingAssistance.slice(0, 3).map((req) => (
                          <button
                            key={`assist-${req.id}`}
                            onClick={() => {
                              setShowDropdown(false);
                              navigate('/dashboard/assistance-requests');
                            }}
                            className="w-full flex items-start gap-3 px-3 py-3 rounded-xl hover:bg-rose-50 transition text-left group"
                          >
                            <div className="flex-shrink-0">
                              <div className="h-11 w-11 rounded-full bg-gradient-to-br from-rose-400 to-pink-500 flex items-center justify-center shadow-sm relative">
                                <HandHeart className="w-5 h-5 text-white" />
                                <span className="absolute -bottom-0.5 -right-0.5 w-4.5 h-4.5 rounded-full bg-rose-500 border-2 border-white flex items-center justify-center">
                                  <AlertCircle className="w-2.5 h-2.5 text-white" />
                                </span>
                              </div>
                            </div>
                            <div className="flex-1 min-w-0">
                              <p className="text-[13px] text-slate-800 leading-snug">
                                <span className="font-bold">
                                  {req.Beneficiary?.first_name || req.User?.first_name || 'Beneficiary'}{' '}
                                  {req.Beneficiary?.last_name || req.User?.last_name || ''}
                                </span>
                                {' '}requested <span className="font-semibold text-rose-600">{req.type}</span>
                              </p>
                              <div className="flex items-center gap-2 mt-1">
                                {req.priority && (
                                  <span className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[10px] font-semibold ${
                                    req.priority === 'Urgent' ? 'bg-red-100 text-red-700' : 'bg-orange-100 text-orange-700'
                                  }`}>
                                    {req.priority}
                                  </span>
                                )}
                                <span className="text-[11px] text-slate-400">{timeAgo(req.createdAt)}</span>
                              </div>
                            </div>
                            <div className="flex-shrink-0 mt-2">
                              <span className="w-3 h-3 rounded-full bg-rose-400 block animate-pulse" />
                            </div>
                          </button>
                        ))}
                        {pendingAssistance.length > 3 && (
                          <button
                            onClick={() => {
                              setShowDropdown(false);
                              navigate('/dashboard/assistance-requests');
                            }}
                            className="w-full text-center py-2 text-xs font-bold text-rose-600 hover:text-rose-700 hover:bg-rose-50 rounded-lg transition"
                          >
                            View all {pendingAssistance.length} requests →
                          </button>
                        )}
                      </div>
                    )}

                    {/* ━━━ Unread Messages ━━━ */}
                    {unreadMessages > 0 && (
                      <div className="py-1">
                        <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest px-2 py-2">
                          💬 Messages
                        </p>
                        <button
                          onClick={() => {
                            setShowDropdown(false);
                            navigate('/dashboard/messages');
                          }}
                          className="w-full flex items-start gap-3 px-3 py-3 rounded-xl hover:bg-indigo-50 transition text-left group"
                        >
                          <div className="flex-shrink-0">
                            <div className="h-11 w-11 rounded-full bg-gradient-to-br from-indigo-400 to-purple-500 flex items-center justify-center shadow-sm relative">
                              <MessageSquare className="w-5 h-5 text-white" />
                              <span className="absolute -bottom-0.5 -right-0.5 min-w-[18px] h-[18px] rounded-full bg-indigo-600 border-2 border-white flex items-center justify-center">
                                <span className="text-[8px] font-bold text-white">{unreadMessages > 9 ? '9+' : unreadMessages}</span>
                              </span>
                            </div>
                          </div>
                          <div className="flex-1 min-w-0">
                            <p className="text-[13px] text-slate-800 leading-snug">
                              You have <span className="font-bold text-indigo-600">{unreadMessages} unread message{unreadMessages > 1 ? 's' : ''}</span>
                            </p>
                            <p className="text-[11px] text-indigo-500 font-medium mt-0.5">
                              Tap to view your conversations
                            </p>
                          </div>
                          <div className="flex-shrink-0 mt-2">
                            <span className="w-3 h-3 rounded-full bg-indigo-400 block animate-pulse" />
                          </div>
                        </button>
                      </div>
                    )}

                    {/* ━━━ System Notifications ━━━ */}
                    {filteredNotifications.length > 0 && (
                      <div className="py-1">
                        <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest px-2 py-2">
                          📋 System Notifications
                        </p>
                        {filteredNotifications.slice(0, 10).map((notif) => (
                          <button
                            key={notif.id}
                            onClick={() => {
                              if (!notif.is_read) {
                                handleMarkAsRead(notif.id, { stopPropagation: () => {} });
                              }
                              setShowDropdown(false);
                              if (notif.reference_type === 'payout_verification' || notif.title?.toLowerCase().includes('payout')) {
                                navigate('/dashboard/beneficiaries?payout_status=unverified', { state: { payout_status: 'unverified' } });
                              } else if (notif.link) {
                                navigate(notif.link);
                              } else if (notif.title?.includes('Approved') || notif.message?.includes('APPROVED') || notif.type === 'assistance') {
                                navigate('/dashboard/my-benefits');
                              } else {
                                navigate('/dashboard/notifications');
                              }
                            }}
                            className={`w-full flex items-start gap-3 px-3 py-3 rounded-xl transition text-left group ${
                              notif.is_read ? 'hover:bg-slate-50' : 'bg-blue-50/60 hover:bg-blue-50'
                            }`}
                          >
                            <div className="flex-shrink-0">
                              <div className={`h-11 w-11 rounded-full ${getNotifIconBg(notif)} flex items-center justify-center`}>
                                {getNotifIcon(notif)}
                              </div>
                            </div>
                            <div className="flex-1 min-w-0">
                              <p className={`text-[13px] leading-snug ${notif.is_read ? 'text-slate-500' : 'text-slate-800 font-medium'}`}>
                                {notif.message?.length > 90
                                  ? notif.message.substring(0, 90) + '...'
                                  : notif.message || 'New notification'}
                              </p>
                              <p className={`text-[11px] mt-0.5 ${notif.is_read ? 'text-slate-400' : 'text-blue-500 font-medium'}`}>
                                {timeAgo(notif.created_at)}
                              </p>
                            </div>
                            {!notif.is_read && (
                              <div className="flex-shrink-0 mt-2">
                                <span className="w-3 h-3 rounded-full bg-blue-500 block" />
                              </div>
                            )}
                          </button>
                        ))}
                      </div>
                    )}
                  </>
                )}
              </div>

              {/* Footer - See All */}
              <div className="border-t border-slate-100 p-2">
                <button
                  onClick={() => {
                    setShowDropdown(false);
                    navigate('/dashboard/notifications?view=received', { state: { viewMode: 'notifications' } });
                  }}
                  className="w-full flex items-center justify-center gap-1.5 py-2.5 rounded-xl text-sm font-bold text-blue-600 hover:bg-blue-50 transition"
                >
                  See all notifications
                  <ExternalLink className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          )}
        </div>

        )}

        {/* Dark Mode Toggle */}
        <button
          onClick={toggleDarkMode}
          className={`rounded-xl p-1.5 transition sm:p-2 ${isDark ? 'bg-yellow-100 hover:bg-yellow-200 text-yellow-600' : 'bg-slate-50 hover:bg-slate-100 text-slate-600'}`}
          title={isDark ? 'Switch to Light Mode' : 'Switch to Dark Mode'}
        >
          {isDark ? <Sun className="h-5 w-5" /> : <Moon className="h-5 w-5" />}
        </button>

        <div className="hidden h-6 w-px bg-slate-200 sm:block" />

        {/* User Details & Avatar with Dropdown */}
        <div className="relative">
          <button
            ref={userAvatarRef}
            onClick={() => setShowUserMenu(prev => !prev)}
            className="flex items-center gap-1.5 rounded-xl px-1 py-1.5 transition hover:bg-slate-50 sm:gap-3 sm:px-2"
          >
            {/* Avatar - shows profile pic for beneficiary, initials for others */}
            {user?.role === 'beneficiary' && beneficiaryProfilePic ? (
              <img
                src={beneficiaryProfilePic}
                alt="Profile"
                className="h-9 w-9 rounded-full object-cover shadow-md ring-2 ring-slate-100 sm:h-10 sm:w-10"
                onError={() => setBeneficiaryProfilePic(null)}
              />
            ) : (
              <div className="flex h-9 w-9 items-center justify-center rounded-full bg-gradient-to-br from-dswd-blue to-dswd-lightBlue text-sm font-bold uppercase text-white shadow-md ring-2 ring-slate-100 sm:h-10 sm:w-10">
                {getInitials()}
              </div>
            )}
            <div className="hidden md:block text-left">
              <span className="text-sm font-bold text-slate-900 block leading-tight">
                {user ? `${user.first_name} ${user.last_name}` : 'Guest User'}
              </span>
              <span className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider block mt-0.5">
                {getUserRoleLabel()}
              </span>
            </div>
            <ChevronDown className={`h-3.5 w-3.5 text-slate-400 transition-transform sm:h-4 sm:w-4 ${showUserMenu ? 'rotate-180' : ''}`} />
          </button>

          {/* User Menu Dropdown */}
          {showUserMenu && (
            <div
              ref={userMenuRef}
              className="absolute right-0 top-full mt-2 w-56 bg-white rounded-2xl shadow-2xl border border-slate-100 overflow-hidden z-50"
              style={{ boxShadow: '0 12px 40px rgba(0,0,0,0.15)' }}
            >
              {/* User info header */}
              <div className="px-4 py-3 border-b border-slate-100 bg-gradient-to-r from-slate-50 to-white">
                <p className="text-sm font-bold text-slate-900">{user ? `${user.first_name} ${user.last_name}` : 'Guest'}</p>
                <p className="text-[11px] text-slate-400 mt-0.5">{getUserRoleLabel()}</p>
              </div>

              <div className="py-1">
                {/* Profile - only for beneficiary */}
                {user?.role === 'beneficiary' && (
                  <button
                    onClick={() => { setShowUserMenu(false); navigate('/dashboard/my-profile'); }}
                    className="w-full flex items-center gap-3 px-4 py-2.5 text-sm text-slate-700 hover:bg-slate-50 transition"
                  >
                    <User className="h-4 w-4 text-slate-400" />
                    Profile
                  </button>
                )}

                {adminScannerLabel && (
                  <button
                    onClick={() => { setShowUserMenu(false); navigate('/dashboard/beneficiary-scanner'); }}
                    className="w-full flex items-center gap-3 px-4 py-2.5 text-sm text-slate-700 hover:bg-slate-50 transition"
                  >
                    <Smartphone className="h-4 w-4 text-blue-600" />
                    {adminScannerLabel}
                  </button>
                )}

                {/* Change Password */}
                <button
                  onClick={() => { setShowUserMenu(false); setShowChangePwModal(true); }}
                  className="w-full flex items-center gap-3 px-4 py-2.5 text-sm text-slate-700 hover:bg-slate-50 transition"
                >
                  <Lock className="h-4 w-4 text-slate-400" />
                  Change Password
                </button>

                <div className="border-t border-slate-100 my-1" />

                {/* Logout */}
                <button
                  onClick={handleLogout}
                  className="w-full flex items-center gap-3 px-4 py-2.5 text-sm text-red-600 hover:bg-red-50 transition"
                >
                  <LogOut className="h-4 w-4" />
                  Logout
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </header>

    {/* Change Password Modal */}
    {showChangePwModal && (
      <div className="fixed inset-0 bg-black/50 backdrop-blur-sm z-50 flex items-center justify-center p-4">
        <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md overflow-hidden">
          {/* Modal Header */}
          <div className="bg-gradient-to-r from-dswd-blue to-dswd-lightBlue px-6 py-4 flex items-center justify-between">
            <div className="flex items-center gap-3">
              <KeyRound className="h-5 w-5 text-white" />
              <h2 className="text-lg font-bold text-white">Change Password</h2>
            </div>
            <button onClick={() => { setShowChangePwModal(false); setPwError(null); setPwSuccess(null); setPwForm({ current_password: '', new_password: '', confirm_password: '' }); }} className="text-white/70 hover:text-white transition">
              <X className="h-5 w-5" />
            </button>
          </div>

          <form onSubmit={handleChangePassword} className="p-6 space-y-4">
            {pwError && (
              <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-sm text-red-700">{pwError}</div>
            )}
            {pwSuccess && (
              <div className="p-3 bg-green-50 border border-green-200 rounded-xl text-sm text-green-700">{pwSuccess}</div>
            )}

            {/* Current Password */}
            <div>
              <label className="block text-sm font-semibold text-slate-700 mb-1.5">Current Password</label>
              <div className="relative">
                <input
                  type={showPwFields.current ? 'text' : 'password'}
                  value={pwForm.current_password}
                  onChange={e => setPwForm(p => ({ ...p, current_password: e.target.value }))}
                  placeholder="Enter current password"
                  className="w-full border border-slate-200 rounded-xl px-4 py-2.5 pr-10 text-sm outline-none focus:border-dswd-lightBlue focus:ring-2 focus:ring-blue-100 transition"
                  required
                />
                <button type="button" onClick={() => setShowPwFields(p => ({ ...p, current: !p.current }))} className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600">
                  {showPwFields.current ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
            </div>

            {/* New Password */}
            <div>
              <label className="block text-sm font-semibold text-slate-700 mb-1.5">New Password</label>
              <div className="relative">
                <input
                  type={showPwFields.new ? 'text' : 'password'}
                  value={pwForm.new_password}
                  onChange={e => setPwForm(p => ({ ...p, new_password: e.target.value }))}
                  placeholder="Enter new password (min. 6 characters)"
                  className="w-full border border-slate-200 rounded-xl px-4 py-2.5 pr-10 text-sm outline-none focus:border-dswd-lightBlue focus:ring-2 focus:ring-blue-100 transition"
                  required
                />
                <button type="button" onClick={() => setShowPwFields(p => ({ ...p, new: !p.new }))} className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600">
                  {showPwFields.new ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
            </div>

            {/* Confirm Password */}
            <div>
              <label className="block text-sm font-semibold text-slate-700 mb-1.5">Confirm New Password</label>
              <div className="relative">
                <input
                  type={showPwFields.confirm ? 'text' : 'password'}
                  value={pwForm.confirm_password}
                  onChange={e => setPwForm(p => ({ ...p, confirm_password: e.target.value }))}
                  placeholder="Re-enter new password"
                  className="w-full border border-slate-200 rounded-xl px-4 py-2.5 pr-10 text-sm outline-none focus:border-dswd-lightBlue focus:ring-2 focus:ring-blue-100 transition"
                  required
                />
                <button type="button" onClick={() => setShowPwFields(p => ({ ...p, confirm: !p.confirm }))} className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600">
                  {showPwFields.confirm ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
            </div>

            <div className="flex gap-3 pt-2">
              <button
                type="button"
                onClick={() => { setShowChangePwModal(false); setPwError(null); setPwSuccess(null); setPwForm({ current_password: '', new_password: '', confirm_password: '' }); }}
                className="flex-1 px-4 py-2.5 rounded-xl border border-slate-200 text-sm font-semibold text-slate-700 hover:bg-slate-50 transition"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={pwLoading}
                className="flex-1 px-4 py-2.5 rounded-xl bg-dswd-blue text-white text-sm font-bold hover:bg-dswd-lightBlue transition disabled:opacity-60"
              >
                {pwLoading ? 'Saving...' : 'Save Password'}
              </button>
            </div>
          </form>
        </div>
      </div>
    )}
    </>
  );
}
