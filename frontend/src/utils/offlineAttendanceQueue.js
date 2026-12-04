const DB_NAME = 'beniaid-offline-attendance';
const DB_VERSION = 1;
const QUEUE_STORE = 'attendance_scans';
const META_STORE = 'metadata';

let databasePromise;
let activeFlushPromise = null;

const openDatabase = () => {
  if (databasePromise) return databasePromise;
  if (typeof indexedDB === 'undefined' || typeof window === 'undefined' || !window.crypto?.subtle) {
    return Promise.reject(new Error('Secure offline storage is not available in this browser.'));
  }

  databasePromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(QUEUE_STORE)) {
        database.createObjectStore(QUEUE_STORE, { keyPath: 'id' });
      }
      if (!database.objectStoreNames.contains(META_STORE)) {
        database.createObjectStore(META_STORE, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Could not open offline storage.'));
    request.onblocked = () => reject(new Error('Offline storage is busy in another tab. Close other BeneAid tabs and retry.'));
  });

  return databasePromise;
};

const runRequest = async (storeName, mode, createRequest) => {
  const database = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(storeName, mode);
    const request = createRequest(transaction.objectStore(storeName));
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Offline storage request failed.'));
    transaction.onabort = () => reject(transaction.error || new Error('Offline storage transaction was interrupted.'));
  });
};

const getEncryptionKey = async () => {
  const saved = await runRequest(META_STORE, 'readonly', (store) => store.get('attendance-key-v1'));
  if (saved?.key) return saved.key;

  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  await runRequest(META_STORE, 'readwrite', (store) => store.put({ id: 'attendance-key-v1', key }));
  return key;
};

const toBase64 = (value) => {
  let binary = '';
  new Uint8Array(value).forEach((byte) => { binary += String.fromCharCode(byte); });
  return btoa(binary);
};

const fromBase64 = (value) => Uint8Array.from(atob(value), (char) => char.charCodeAt(0));

const makeId = () => {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
};

const makeAdditionalData = (userId, announcementId) =>
  new TextEncoder().encode(`${userId}:${announcementId}`);

const encryptCode = async (code, userId, announcementId) => {
  const key = await getEncryptionKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: makeAdditionalData(userId, announcementId) },
    key,
    new TextEncoder().encode(code)
  );
  return { iv: toBase64(iv), ciphertext: toBase64(ciphertext) };
};

const decryptCode = async (item) => {
  const key = await getEncryptionKey();
  const plaintext = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: fromBase64(item.iv),
      additionalData: makeAdditionalData(item.userId, item.announcementId),
    },
    key,
    fromBase64(item.ciphertext)
  );
  return new TextDecoder().decode(plaintext);
};

const getAllItems = () => runRequest(QUEUE_STORE, 'readonly', (store) => store.getAll());

export const queueAttendanceScan = async ({ announcementId, code, userId }) => {
  const cleanCode = String(code || '').trim();
  const cleanUserId = Number(userId);
  const cleanAnnouncementId = Number(announcementId);
  if (!cleanCode || !cleanUserId || !cleanAnnouncementId) {
    throw new Error('Event, card code, and signed-in account are required to queue a scan.');
  }

  const items = await getAllItems();
  for (const item of items) {
    if (
      item.status === 'pending' &&
      Number(item.userId) === cleanUserId &&
      Number(item.announcementId) === cleanAnnouncementId &&
      (await decryptCode(item)).toLowerCase() === cleanCode.toLowerCase()
    ) {
      return { id: item.id, duplicate: true, status: 'pending' };
    }
  }

  const encrypted = await encryptCode(cleanCode, cleanUserId, cleanAnnouncementId);
  const item = {
    id: makeId(),
    userId: cleanUserId,
    announcementId: cleanAnnouncementId,
    ...encrypted,
    capturedAt: new Date().toISOString(),
    createdAt: Date.now(),
    status: 'pending',
    attempts: 0,
  };
  await runRequest(QUEUE_STORE, 'readwrite', (store) => store.put(item));
  return { id: item.id, duplicate: false, status: 'pending' };
};

export const getAttendanceQueueSummary = async (userId) => {
  const items = await getAllItems();
  const userItems = items.filter((item) => Number(item.userId) === Number(userId));
  return {
    pending: userItems.filter((item) => item.status === 'pending').length,
    needsReview: userItems.filter((item) => item.status === 'needs_review').length,
  };
};

export const clearAttendanceQueueReviewItems = async (userId) => {
  const items = await getAllItems();
  const rejected = items.filter((item) => Number(item.userId) === Number(userId) && item.status === 'needs_review');
  await Promise.all(rejected.map((item) => runRequest(QUEUE_STORE, 'readwrite', (store) => store.delete(item.id))));
  return rejected.length;
};

const updateQueueItem = (item) => runRequest(QUEUE_STORE, 'readwrite', (store) => store.put(item));
const deleteQueueItem = (id) => runRequest(QUEUE_STORE, 'readwrite', (store) => store.delete(id));

export const flushAttendanceQueue = async (userId, sendScan) => {
  if (!navigator.onLine) return [];
  if (activeFlushPromise) return activeFlushPromise;

  activeFlushPromise = (async () => {
    const items = (await getAllItems())
      .filter((item) => Number(item.userId) === Number(userId) && item.status === 'pending')
      .sort((a, b) => a.createdAt - b.createdAt);
    const results = [];

    for (const item of items) {
      if (!navigator.onLine) break;
      try {
        const code = await decryptCode(item);
        const response = await sendScan(item.announcementId, {
          RFID_number: code,
          rfid_number: code,
          offline_captured_at: item.capturedAt,
        });
        await deleteQueueItem(item.id);
        results.push({ id: item.id, status: 'synced', response: response.data });
      } catch (error) {
        const status = error?.response?.status;
        if (status === 409) {
          await deleteQueueItem(item.id);
          results.push({ id: item.id, status: 'duplicate', message: error.response?.data?.message, response: error.response?.data });
          continue;
        }
        if (status === 401) {
          results.push({ id: item.id, status: 'login_required' });
          break;
        }
        if (status >= 400 && status < 500) {
          await updateQueueItem({
            ...item,
            status: 'needs_review',
            reviewMessage: error.response?.data?.message || 'Hindi tinanggap ng server ang scan. Pakisuri ang event at beneficiary.',
            attempts: (item.attempts || 0) + 1,
          });
          results.push({ id: item.id, status: 'needs_review', message: error.response?.data?.message });
          continue;
        }

        await updateQueueItem({ ...item, attempts: (item.attempts || 0) + 1, lastAttemptAt: Date.now() });
        results.push({ id: item.id, status: 'pending', message: error.message });
        break;
      }
    }

    return results;
  })();

  try {
    return await activeFlushPromise;
  } finally {
    activeFlushPromise = null;
  }
};
