import { useCallback, useEffect, useRef, useState } from 'react';
import { announcementApi } from '../services/api';
import {
  clearAttendanceQueueReviewItems,
  flushAttendanceQueue,
  getAttendanceQueueSummary,
} from '../utils/offlineAttendanceQueue';

export function useOfflineAttendanceSync(userId, onSynced) {
  const [isOnline, setIsOnline] = useState(() => (typeof navigator === 'undefined' ? true : navigator.onLine));
  const [queueSummary, setQueueSummary] = useState({ pending: 0, needsReview: 0 });
  const onSyncedRef = useRef(onSynced);
  onSyncedRef.current = onSynced;

  const refreshQueueSummary = useCallback(async () => {
    if (!userId) {
      setQueueSummary({ pending: 0, needsReview: 0 });
      return { pending: 0, needsReview: 0 };
    }
    try {
      const summary = await getAttendanceQueueSummary(userId);
      setQueueSummary(summary);
      return summary;
    } catch (error) {
      console.error('Could not read offline attendance queue:', error);
      return { pending: 0, needsReview: 0 };
    }
  }, [userId]);

  const syncNow = useCallback(async () => {
    if (!userId || !navigator.onLine) {
      await refreshQueueSummary();
      return [];
    }

    try {
      const results = await flushAttendanceQueue(userId, (announcementId, payload) =>
        announcementApi.scanRfid(announcementId, payload)
      );
      await refreshQueueSummary();
      const completed = results.filter((item) => item.status === 'synced' || item.status === 'duplicate');
      if (completed.length > 0) onSyncedRef.current?.(completed);
      return results;
    } catch (error) {
      console.error('Could not sync offline attendance scans:', error);
      await refreshQueueSummary();
      return [];
    }
  }, [userId, refreshQueueSummary]);

  const clearReviewItems = useCallback(async () => {
    if (!userId) return 0;
    const removed = await clearAttendanceQueueReviewItems(userId);
    await refreshQueueSummary();
    return removed;
  }, [userId, refreshQueueSummary]);

  useEffect(() => {
    let mounted = true;
    const refresh = async () => {
      if (!mounted) return;
      await refreshQueueSummary();
    };
    const handleOnline = () => {
      setIsOnline(true);
      syncNow();
    };
    const handleOffline = () => setIsOnline(false);

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
    refresh();
    if (navigator.onLine) syncNow();

    return () => {
      mounted = false;
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, [refreshQueueSummary, syncNow]);

  return { isOnline, queueSummary, refreshQueueSummary, syncNow, clearReviewItems };
}
