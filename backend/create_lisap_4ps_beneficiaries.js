require('dotenv').config();
const bcrypt = require('bcrypt');
const { Op } = require('sequelize');
const { connectDatabase, Beneficiary, Barangay, User, sequelize } = require('./db');

const SITIO_COUNTS = [
  { sitio: 'Centro', count: 5 },
  { sitio: 'Fabunan', count: 10 },
  { sitio: 'Atoy', count: 15 },
];

const people = [
  ['Juan','Santos','A','Male','1988-03-14','Married'], ['Maria','Reyes','B','Female','1992-07-22','Married'],
  ['Pedro','Garcia','C','Male','1986-11-05','Separated'], ['Ana','Dela Cruz','D','Female','1995-01-18','Single'],
  ['Jose','Mendoza','E','Male','1989-09-27','Married'], ['Rosa','Flores','F','Female','1991-04-11','Widowed'],
  ['Carlos','Torres','G','Male','1987-06-30','Married'], ['Elena','Ramos','H','Female','1994-12-08','Married'],
  ['Miguel','Aquino','J','Male','1990-02-16','Single'], ['Sofia','Castro','L','Female','1985-05-19','Married'],
  ['Antonio','Rivera','M','Male','1993-08-23','Separated'], ['Carmen','Fernandez','N','Female','1988-10-12','Married'],
  ['Ricardo','Villanueva','P','Male','1987-01-29','Married'], ['Teresa','Hernandez','R','Female','1996-03-07','Single'],
  ['Fernando','Perez','S','Male','1989-07-25','Married'], ['Isabel','Martinez','T','Female','1992-09-15','Separated'],
  ['Eduardo','Flores','V','Male','1986-12-03','Married'], ['Lucia','Bautista','W','Female','1991-06-21','Widowed'],
  ['Roberto','Lopez','Y','Male','1994-04-09','Married'], ['Patricia','Gonzales','Z','Female','1985-08-28','Married'],
  ['Ramon','Cruz','A','Male','1990-10-17','Separated'], ['Gloria','Navarro','B','Female','1988-02-26','Widowed'],
  ['Manuel','Domingo','C','Male','1993-05-04','Married'], ['Cecilia','Morales','D','Female','1989-11-13','Married'],
  ['Gabriel','Pascual','E','Male','1986-07-31','Single'], ['Esperanza','Mercado','F','Female','1995-12-20','Single'],
  ['Luis','Santiago','G','Male','1991-03-02','Married'], ['Amelia','Marquez','H','Female','1987-09-16','Separated'],
  ['Andres','Valdez','J','Male','1988-06-10','Married'], ['Josefa','Soriano','L','Female','1993-01-24','Widowed'],
];

function phone(index) {
  const prefixes = ['0917','0918','0919','0920','0921','0925','0927','0928','0939','0945','0956','0966','0977','0998','0999'];
  const suffix = String(1000000 + ((index * 1531 + 724319) % 9000000)).padStart(7, '0');
  return prefixes[index % prefixes.length] + suffix;
}

async function createLisap4PsBeneficiaries(options = {}) {
  try {
    if (options.connect !== false) await connectDatabase();

    const [barangay] = await Barangay.findOrCreate({
      where: { barangay_name: 'Lisap' },
      defaults: { barangay_name: 'Lisap', barangay_code: 'LISAP' },
    });

    const approvingStaff = await User.findOne({
      where: { role: { [Op.in]: ['admin','pwd_admin','senior_citizen_admin','mswdo_admin','staff','barangay'] } },
    });

    let index = 0;
    let created = 0;
    for (const allocation of SITIO_COUNTS) {
      for (let i = 0; i < allocation.count; i++, index++) {
        const [firstName,lastName,middleInitial,sex,birthdate,civilStatus] = people[index];
        const mobile = phone(index);
        const username = `${firstName.toLowerCase()}lisap${String(index + 1).padStart(2, '0')}`;

        const beneficiaryId = `4PS-LISAP-${String(index + 1).padStart(3, '0')}`;
        const householdId = `HH-LISAP-4PS-${String(index + 1).padStart(3, '0')}`;
        const existing = await Beneficiary.findOne({
          where: { [Op.or]: [{ beneficiary_id_code: beneficiaryId }, { household_id_number: householdId }] },
        });
        if (existing) continue;

        const user = await User.create({
          first_name: firstName,
          last_name: lastName,
          username,
          email: null,
          password: await bcrypt.hash('12345', 10),
          contact_number: mobile,
          address: `${allocation.sitio}, Lisap, Bongabong, Oriental Mindoro`,
          barangay_id: barangay.id,
          role: 'beneficiary',
          status: 'active',
        });

        const approvalDay = 9 + (index % 15);
        const approvalDate = `2026-11-${String(approvalDay).padStart(2, '0')}`;

        await Beneficiary.create({
          user_id: user.id,
          first_name: firstName,
          last_name: lastName,
          middle_name: middleInitial,
          sex,
          birthdate,
          civil_status: civilStatus,
          address: `${allocation.sitio}, Lisap, Bongabong, Oriental Mindoro`,
          barangay_id: barangay.id,
          category: '4Ps Household Beneficiaries',
          ip_classification: 'Non-IP',
          sitio: allocation.sitio,
          RFID_number: null,
          contact_number: mobile,
          status: 'Approved',
          beneficiary_id_code: `4PS-LISAP-${String(index + 1).padStart(3, '0')}`,
          national_id_number: `NAT-LISAP-4PS-${String(index + 1).padStart(3, '0')}`,
          psa_birth_cert_number: `PSA-LISAP-4PS-${String(index + 1).padStart(3, '0')}`,
          household_id_number: `HH-LISAP-4PS-${String(index + 1).padStart(3, '0')}`,
          approval_date: approvalDate,
          approved_at: new Date(`${approvalDate}T10:${String((index * 13) % 60).padStart(2, '0')}:00`),
          approving_staff_id: approvingStaff ? approvingStaff.id : null,
        });
        created++;
      }
    }

    console.log(`Lisap 4Ps seed complete. Created ${created} missing beneficiaries:`);
    for (const item of SITIO_COUNTS) console.log(`  ${item.sitio}: ${item.count}`);
  } catch (error) {
    console.error('Error creating Lisap 4Ps beneficiaries:', error.message);
    process.exitCode = 1;
  } finally {
    if (options.closeConnection !== false) await sequelize.close();
  }
}

if (require.main === module) {
  createLisap4PsBeneficiaries();
}

module.exports = { createLisap4PsBeneficiaries };
