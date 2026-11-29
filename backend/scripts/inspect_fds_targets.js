const mysql = require('mysql2/promise');

async function main() {
  const connection = await mysql.createConnection({
    host: 'iriguchi.proxy.rlwy.net',
    port: 37927,
    user: 'root',
    password: 'oaOohOIeGTUVJWzhbJyriGxGurwEsfKJ',
    database: 'railway',
  });

  const [barangays] = await connection.query(
    'SELECT id, barangay_name FROM barangays WHERE barangay_name LIKE ?',
    ['%Lisap%']
  );
  console.log('BARANGAYS', JSON.stringify(barangays));

  const [announcements] = await connection.query(
    'SELECT id, title, status, target_barangays, target_sitios, recipient_count FROM announcements WHERE title LIKE ? OR title LIKE ? ORDER BY id DESC',
    ['%Family Development Session%', '%FDS%']
  );
  console.log('ANNOUNCEMENTS', JSON.stringify(announcements));

  await connection.end();
}

main().catch(async (error) => {
  console.error(error.code || error.message);
  process.exit(1);
});
