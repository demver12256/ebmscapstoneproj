const mysql = require('mysql2/promise');

async function main() {
  const connection = await mysql.createConnection({
    host: 'iriguchi.proxy.rlwy.net',
    port: 37927,
    user: 'root',
    password: 'oaOohOIeGTUVJWzhbJyriGxGurwEsfKJ',
    database: 'railway',
  });
  const [rows] = await connection.query('SHOW COLUMNS FROM announcement_recipients');
  console.log(JSON.stringify(rows));
  await connection.end();
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
