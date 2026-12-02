export const VALID_ID_DOCUMENT_LABEL = 'Valid Government ID / National ID';

const VALID_ID_DOCUMENT_ALIASES = new Set([
  'valid government id / national id',
  'valid government id/national id',
  'valid id',
  'national id',
  'valid government id',
  'national id card',
]);

const normalizeDocumentType = (value) => String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');

export const isValidIdDocumentType = (value) => VALID_ID_DOCUMENT_ALIASES.has(normalizeDocumentType(value));

export const beneficiaryDocumentMatches = (requiredType, uploadedType) => {
  if (isValidIdDocumentType(requiredType) && isValidIdDocumentType(uploadedType)) return true;
  return normalizeDocumentType(requiredType) === normalizeDocumentType(uploadedType);
};

export const findBeneficiaryDocument = (documents, requiredType) =>
  (documents || []).find((document) => beneficiaryDocumentMatches(requiredType, document.document_type));
