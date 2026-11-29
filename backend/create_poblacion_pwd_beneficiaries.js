require('dotenv').config();
const bcrypt = require('bcrypt');
const {
  connectDatabase,
  Beneficiary,
  Barangay,
  User,
  sequelize,
} = require('./db');

const SITIOS = ['Sitio Batohan', 'Sitio K.I.', 'Sitio K.I. 2', 'Sitio Mararog'];
const middleInitials = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'J', 'L', 'M', 'N', 'P', 'R', 'S', 'T', 'V', 'W', 'Y', 'Z'];

const firstNames = [
  'Juan', 'Maria', 'Jose', 'Ana', 'Pedro', 'Rosa', 'Carlos', 'Elena',
  'Miguel', 'Sofia', 'Antonio', 'Carmen', 'Ricardo', 'Teresa', 'Fernando',
  'Isabel', 'Eduardo', 'Lucia', 'Roberto', 'Patricia'
];

const lastNames = [
  'Dela Cruz', 'Santos', 'Reyes', 'Cruz', 'Bautista', 'Gonzales',
  'Lopez', 'Garcia', 'Mendoza', 'Torres', 'Ramos', 'Aquino',
  'Castro', 'Rivera', 'Fernandez', 'Villanueva', 'Hernandez', 'Perez',
  'Martinez', 'Flores'
];

function randomDate(startYear, endYear) {
  const year = startYear + Math.floor(Math.random() * (endYear - startYear + 1));
  const month = 1 + Math.floor(Math.random() * 12);
  const day = 1 + Math.floor(Math.random() * 28);
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function randomPhone(index) {
  const prefixes = ['0917', '0918', '0919', '0920', '0921', '0925', '0927', '0928', '0939', '0945', '0956', '0966', '0977', '0998', '0999'];
  const suffix = String(1000000 + ((index * 1373 + 456789) % 9000000)).padStart(7, '0');
  return prefixes[index % prefixes.length] + suffix;
}

function shuffledApprovalDate(index) {
  const day = 9 + ((index * 7) % 7);
  return `2026-11-${String(day).padStart(2, '0')}`;
}

async function createPoblacionPwdBeneficiaries({ closeConnection = false } = {}) {
  try {
    if (closeConnection) {
      await connectDatabase();
    }

    const [barangay] = await Barangay.findOrCreate({
      where: { barangay_name: 'Poblacion' },
      defaults: {
        barangay_name: 'Poblacion',
        barangay_code: 'POBLACION',
      },
    });

    const approvingStaff = await User.findOne({
      where: { role: ['admin', 'pwd_admin', 'staff', 'pwd_staff'] },
    });

    let created = 0;

    for (let sitioIndex = 0; sitioIndex < SITIOS.length; sitioIndex++) {
      const sitio = SITIOS[sitioIndex];

      for (let i = 0; i < 5; i++) {
        const index = sitioIndex * 5 + i;
        const code = `BEN-PWD-${String(index + 1).padStart(3, '0')}`;
        const existingBen = await Beneficiary.findOne({ where: { beneficiary_id_code: code } });
        if (existingBen) {
          continue;
        }

        const sex = index % 2 === 0 ? 'Male' : 'Female';
        const firstName = firstNames[index];
        const lastName = lastNames[index];

        let usernameToUse = firstName;
        const existingUser = await User.findOne({ where: { username: usernameToUse } });
        if (existingUser) {
          usernameToUse = `${firstName.toLowerCase()}_pwd_${String(index + 1).padStart(2, '0')}`;
        }

        const user = await User.create({
          first_name: firstName,
          last_name: lastName,
          email: null,
          username: usernameToUse,
          password: await bcrypt.hash('12345', 10),
          contact_number: randomPhone(index),
          address: `${sitio}, Poblacion`,
          barangay_id: barangay.id,
          role: 'beneficiary',
          status: 'active',
        });

        await Beneficiary.create({
          user_id: user.id,
          first_name: firstName,
          last_name: lastName,
          middle_name: middleInitials[index],
          sex,
          birthdate: randomDate(1985, 2003),
          civil_status: ['Single', 'Married', 'Separated', 'Widowed'][index % 4],
          address: `${sitio}, Poblacion`,
          barangay_id: barangay.id,
          category: 'Persons with Disabilities (PWD)',
          ip_classification: 'Non-IP',
          sitio,
          RFID_number: null,
          contact_number: randomPhone(index),
          status: 'Approved',
          beneficiary_id_code: code,
          national_id_number: `NAT-POBLACION-PWD-${String(index + 1).padStart(3, '0')}`,
          psa_birth_cert_number: `PSA-POBLACION-PWD-${String(index + 1).padStart(3, '0')}`,
          approval_date: shuffledApprovalDate(index),
          approved_at: new Date(`${shuffledApprovalDate(index)}T10:${String((index * 17) % 60).padStart(2, '0')}:00`),
          approving_staff_id: approvingStaff ? approvingStaff.id : null,
        });

        created++;
      }
    }

    if (created > 0) {
      console.log(`Successfully created ${created} PWD beneficiaries in Poblacion.`);
    }
    return { created };
  } catch (error) {
    console.error('Error creating Poblacion PWD beneficiaries:', error.message);
    if (closeConnection) {
      process.exitCode = 1;
    }
    throw error;
  } finally {
    if (closeConnection) {
      await sequelize.close();
    }
  }
}

module.exports = { createPoblacionPwdBeneficiaries };

if (require.main === module) {
  createPoblacionPwdBeneficiaries({ closeConnection: true });
}
