const mysql = require('mysql2/promise');

async function main() {
  const connection = await mysql.createConnection({
    host: 'iriguchi.proxy.rlwy.net',
    port: 37927,
    user: 'root',
    password: 'oaOohOIeGTUVJWzhbJyriGxGurwEsfKJ',
    database: 'railway',
  });

  const announcementIds = [106, 107];
  const [recipients] = await connection.query(
    `SELECT ar.id, ar.beneficiary_id
     FROM announcement_recipients ar
     JOIN beneficiaries b ON b.id = ar.beneficiary_id
     JOIN barangays brgy ON brgy.id = b.barangay_id
     WHERE ar.announcement_id IN (?, ?)
       AND brgy.barangay_name = 'Lisap'
       AND ar.attendance_status = 'Present'
       AND LOWER(TRIM(b.sitio)) IN ('centro', 'fabunan', 'fanuban')
     ORDER BY ar.id`,
    announcementIds
  );

  const minutes = [];
  for (let minute = 0; minute <= 90; minute++) minutes.push(minute);
  for (let i = minutes.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [minutes[i], minutes[j]] = [minutes[j], minutes[i]];
  }

  let updatedRecipients = 0;
  let updatedAttendances = 0;

  for (let i = 0; i < recipients.length; i++) {
    const minute = minutes[i % minutes.length];
    const hour = String(Math.floor(minute / 60)).padStart(2, '0');
    const minutePart = String(minute % 60).padStart(2, '0');
    const scannedAt = `2026-11-11 ${hour}:${minutePart}:00`;

    await connection.query(
      'UPDATE announcement_recipients SET scanned_at = ?, updated_at = NOW() WHERE id = ?',
      [scannedAt, recipients[i].id]
    );
    updatedRecipients++;

    const [attendanceResult] = await connection.query(
      'UPDATE attendances SET attendance_date = ?, time_in = ?, status = ?, remarks = ?, updated_at = NOW() WHERE announcement_id IN (?, ?) AND beneficiary_id = ?',
      ['2026-11-11', `${hour}:${minutePart}:00`, 'Present', 'Scanned by Maricar Labog', 106, 107, recipients[i].beneficiary_id]
    );
    updatedAttendances += attendanceResult.affectedRows;
  }

  console.log(JSON.stringify({ recipientCount: recipients.length, updatedRecipients, updatedAttendances, range: '8:00 AM to 9:30 AM' }));
  await connection.end();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
