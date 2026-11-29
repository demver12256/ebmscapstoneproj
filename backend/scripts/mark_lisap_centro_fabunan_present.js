const mysql = require('mysql2/promise');

async function main() {
  const connection = await mysql.createConnection({
    host: 'iriguchi.proxy.rlwy.net',
    port: 37927,
    user: 'root',
    password: 'oaOohOIeGTUVJWzhbJyriGxGurwEsfKJ',
    database: 'railway',
  });

  const [lisap] = await connection.query(
    'SELECT id FROM barangays WHERE barangay_name = ?',
    ['Lisap']
  );
  if (!lisap.length) throw new Error('Lisap barangay not found');
  const lisapId = lisap[0].id;

  const [beneficiaries] = await connection.query(
    "SELECT id, user_id, first_name, last_name, sitio, category FROM beneficiaries WHERE barangay_id = ? AND status = 'Approved' AND (LOWER(TRIM(sitio)) = 'centro' OR LOWER(TRIM(sitio)) = 'fabunan' OR LOWER(TRIM(sitio)) = 'fanuban')",
    [lisapId]
  );

  const [announcements] = await connection.query(
    'SELECT id, title, status FROM announcements WHERE title LIKE ? OR title LIKE ? ORDER BY id DESC',
    ['%Family Development Session%', '%FDS%']
  );

  let recipientUpdates = 0;
  let recipientsCreated = 0;
  let attendanceUpdates = 0;
  let attendancesCreated = 0;

  for (const announcement of announcements) {
    for (const beneficiary of beneficiaries) {
      const [recipientRows] = await connection.query(
        'SELECT id, attendance_status FROM announcement_recipients WHERE announcement_id = ? AND beneficiary_id = ? LIMIT 1',
        [announcement.id, beneficiary.id]
      );

      if (recipientRows.length) {
        if (recipientRows[0].attendance_status !== 'Present') {
          await connection.query(
            'UPDATE announcement_recipients SET attendance_status = ?, scanned_at = COALESCE(scanned_at, NOW()) WHERE id = ?',
            ['Present', recipientRows[0].id]
          );
          recipientUpdates++;
        }
      } else {
        await connection.query(
          'INSERT INTO announcement_recipients (announcement_id, beneficiary_id, user_id, attendance_status, is_read, scanned_at, notification_sent, sms_sent, created_at, updated_at) VALUES (?, ?, ?, ?, 0, NOW(), 1, 0, NOW(), NOW())',
          [announcement.id, beneficiary.id, beneficiary.user_id, 'Present']
        );
        recipientsCreated++;
      }

      const [attendanceRows] = await connection.query(
        'SELECT id FROM attendances WHERE announcement_id = ? AND beneficiary_id = ? LIMIT 1',
        [announcement.id, beneficiary.id]
      );

      if (attendanceRows.length) {
        attendanceUpdates++;
      } else {
        await connection.query(
          'INSERT INTO attendances (beneficiary_id, r_f_i_d_number, event_name, attendance_date, time_in, status, announcement_id, created_at, updated_at) VALUES (?, ?, ?, CURDATE(), CURTIME(), ?, ?, NOW(), NOW())',
          [beneficiary.id, '', announcement.title, 'Present', announcement.id]
        );
        attendancesCreated++;
      }
    }

    await connection.query(
      'UPDATE announcements SET status = ?, recipient_count = (SELECT COUNT(*) FROM announcement_recipients WHERE announcement_id = ?) WHERE id = ?',
      ['completed', announcement.id, announcement.id]
    );
  }

  console.log(JSON.stringify({ lisapId, beneficiaryCount: beneficiaries.length, announcements: announcements.map(a => a.id), recipientUpdates, recipientsCreated, attendanceUpdates, attendancesCreated }));
  await connection.end();
}

main().catch(async (error) => {
  console.error(error);
  process.exit(1);
});
