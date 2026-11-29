const mysql = require('mysql2/promise');

function clean(value) {
  return value ? String(value).trim() : '';
}

function isBlank(value) {
  const text = clean(value);
  return !text || ['-', '—', 'null', 'undefined', 'walang mobile'].includes(text.toLowerCase());
}

function dummyNumber(index) {
  const prefix = index % 2 === 0 ? '0917' : '0938';
  const suffix = String(1000000 + ((index * 7919) % 9000000)).padStart(7, '0');
  return `${prefix}${suffix}`;
}

async function main() {
  const connection = await mysql.createConnection({
    host: 'iriguchi.proxy.rlwy.net',
    port: 37927,
    user: 'root',
    password: 'oaOohOIeGTUVJWzhbJyriGxGurwEsfKJ',
    database: 'railway',
  });

  const [users] = await connection.query(
    "SELECT u.id, u.contact_number, b.id AS beneficiary_id, b.contact_number AS beneficiary_contact FROM users u LEFT JOIN beneficiaries b ON b.user_id = u.id WHERE u.role = 'beneficiary' ORDER BY u.id"
  );

  let updated = 0;
  const used = new Set();

  for (let i = 0; i < users.length; i++) {
    const row = users[i];
    let contact = clean(row.contact_number);
    if (isBlank(contact)) contact = clean(row.beneficiary_contact);

    if (isBlank(contact)) {
      let candidate = dummyNumber(i);
      let attempt = i;
      while (used.has(candidate)) {
        attempt++;
        candidate = dummyNumber(attempt);
      }
      contact = candidate;
    }

    used.add(contact);

    await connection.query(
      'UPDATE users SET contact_number = ? WHERE id = ?',
      [contact, row.id]
    );

    if (row.beneficiary_id) {
      await connection.query(
        'UPDATE beneficiaries SET contact_number = ? WHERE id = ?',
        [contact, row.beneficiary_id]
      );
    }

    updated++;
  }

  console.log(JSON.stringify({ beneficiaryUsers: users.length, updated }));
  await connection.end();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
