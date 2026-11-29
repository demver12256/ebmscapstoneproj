const mysql = require('mysql2/promise');

async function main() {
  const connection = await mysql.createConnection({
    host: 'iriguchi.proxy.rlwy.net',
    port: 37927,
    user: 'root',
    password: 'oaOohOIeGTUVJWzhbJyriGxGurwEsfKJ',
    database: 'railway',
  });

  const staffId = 4269;
  const announcementIds = [106, 107];

  const [recipients] = await connection.query(
    `SELECT ar.id, ar.beneficiary_id
     FROM announcement_recipients ar
     JOIN beneficiaries b ON b.id = ar.beneficiary_id
     JOIN barangays brgy ON brgy.id = b.barangay_id
     WHERE ar.announcement_id IN (?, ?)
       AND brgy.barangay_name = 'Lisap'
       AND ar.attendance_status = 'Present'
       AND (LOWER(TRIM(b.sitio)) IN ('centro', 'fabunan', 'fanuban'))`,
    announcementIds
  );

  for (const recipient of recipients) {
    await connection.query(
      'UPDATE announcement_recipients SET scanned_at = ?, scanned_by_staff_id = ?, updated_at = NOW() WHERE id = ?',
      ['2026-11-11 10:00:00', staffId, recipient.id]
    );

    await connection.query(
      'UPDATE attendances SET attendance_date = ?, time_in = ?, status = ?, remarks = ?, scanned_by_staff_id = ?, updated_at = NOW() WHERE announcement_id IN (?, ?) AND beneficiary_id = ?',
      ['2026-11-11', '10:00:00', 'Present', 'Scanned by Maricar Labog', staffId, 106, 107, recipient.beneficiary_id]
    );

    for (const announcementId of announcementIds) {
      const [smsRows] = await connection.query(
        'SELECT id FROM sms_notifications WHERE announcement_id = ? AND beneficiary_id = ? AND notification_type = ? ORDER BY id DESC LIMIT 1',
        [announcementId, recipient.beneficiary_id, 'announcement']
      );

      if (smsRows.length) {
        await connection.query(
          'UPDATE sms_notifications SET status = ?, sent_at = COALESCE(sent_at, ?), updated_at = NOW() WHERE id = ?',
          ['sent', '2026-11-11 10:00:00', smsRows[0].id]
        );
      } else {
        await connection.query(
          'INSERT INTO sms_notifications (beneficiary_id, announcement_id, notification_type, message, status, sent_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, NOW(), NOW())',
          [recipient.beneficiary_id, announcementId, 'announcement', 'Family Development Session attendance notification', 'sent', '2026-11-11 10:00:00']
        );
      }

      const [absenceRows] = await connection.query(
        'SELECT id FROM sms_notifications WHERE announcement_id = ? AND beneficiary_id = ? AND notification_type = ? ORDER BY id DESC LIMIT 1',
        [announcementId, recipient.beneficiary_id, 'announcement_absence']
      );
      if (absenceRows.length) {
        await connection.query(
          'UPDATE sms_notifications SET status = ?, updated_at = NOW() WHERE id = ?',
          ['sent', absenceRows[0].id]
        );
      } else {
        await connection.query(
          'INSERT INTO sms_notifications (beneficiary_id, announcement_id, notification_type, message, status, sent_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, NOW(), NOW())',
          [recipient.beneficiary_id, announcementId, 'announcement_absence', 'Family Development Session absence notification', 'sent', '2026-11-11 10:00:00']
        );
      }
    }
  }

  console.log(JSON.stringify({ recipientCount: recipients.length, staffId, announcementIds, scanTimestamp: '2026-11-11 10:00:00' }));
  await connection.end();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
