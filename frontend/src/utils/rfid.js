export const isRepeatedRfidRead = (value) => {
  const code = String(value || '').trim();
  if (!code || code.length % 2 !== 0) return false;

  const halfLength = code.length / 2;
  return code.slice(0, halfLength) === code.slice(halfLength);
};

export const repeatedRfidMessage = 'Na-detect ang dobleng tap. I-scan ang RFID card nang isang beses lang.';
