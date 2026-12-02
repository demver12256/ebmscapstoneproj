import { useEffect, useState } from 'react';
import Card from '../components/ui/Card';
import Table from '../components/ui/Table';
import { attendanceApi, announcementApi } from '../services/api';
import { useAuth } from '../context/AuthContext';
import { isPwdAnnouncementVisibleToUser, isSeniorAnnouncementVisibleToUser } from '../utils/announcementAudience';

export default function AttendancePage() {
  const { user } = useAuth();
  const [records, setRecords] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    const load = async () => {
      if (!user) return;
      setLoading(true);
      try {
        const response = await attendanceApi.list();
        let attendanceRecords = response.data.data || [];

        if (['pwd_admin', 'pwd_staff', 'senior_citizen_admin', 'senior_citizen_staff'].includes(user?.role)) {
          const announcementResponse = await announcementApi.list();
          const announcements = announcementResponse.data?.data || [];
          const visibleAnnouncements = announcements.filter((announcement) => (
            user.role === 'pwd_admin' || user.role === 'pwd_staff'
              ? isPwdAnnouncementVisibleToUser(announcement, user)
              : isSeniorAnnouncementVisibleToUser(announcement, user)
          ));
          const visibleAnnouncementIds = new Set(visibleAnnouncements.map((announcement) => Number(announcement.id)));
          attendanceRecords = attendanceRecords.filter((record) => (
            record.announcement_id && visibleAnnouncementIds.has(Number(record.announcement_id))
          ));
        }

        setRecords(attendanceRecords);
      } catch (err) {
        setError(err.message || 'Unable to load attendance logs');
      } finally {
        setLoading(false);
      }
    };
    load();
  }, [user]);

  const columns = [
    { header: 'Event', accessor: 'event_name' },
    { header: 'RFID', accessor: 'RFID_number' },
    { header: 'Date', accessor: 'attendance_date' },
    { header: 'Time', accessor: 'time_in' },
    { header: 'Remarks', accessor: 'remarks' },
  ];

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-3xl font-semibold text-slate-900">RFID Attendance</h1>
        <p className="mt-2 text-sm text-slate-600">Monitor attendance logs for aid distribution events and programs.</p>
      </div>

      {error && <div className="rounded-3xl border border-red-200 bg-red-50 p-4 text-sm text-red-700">{error}</div>}

      <Card>
        {loading ? <p className="text-sm text-slate-500">Loading attendance records...</p> : <Table columns={columns} data={records} />}
      </Card>
    </div>
  );
}
