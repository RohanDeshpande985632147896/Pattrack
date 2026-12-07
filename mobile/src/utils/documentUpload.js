const MIME_ALIASES = {
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
  'image/x-png': 'image/png'
};

const EXT_TO_MIME = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf'
};

const MIME_TO_EXT = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'application/pdf': '.pdf'
};

export function normalizeDocumentMimeType(fileName, mimeType) {
  const rawMime = String(mimeType || '').split(';')[0].trim().toLowerCase();
  if (MIME_ALIASES[rawMime]) {
    return MIME_ALIASES[rawMime];
  }
  if (rawMime && rawMime !== 'application/octet-stream' && !rawMime.endsWith('/*')) {
    return rawMime;
  }

  const lowerName = String(fileName || '').toLowerCase();
  const matchedExt = Object.keys(EXT_TO_MIME).find((ext) => lowerName.endsWith(ext));
  if (matchedExt) {
    return EXT_TO_MIME[matchedExt];
  }

  return 'image/jpeg';
}

export function normalizeDocumentFileName(fileName, normalizedMime, fallbackBase = 'document') {
  const base = String(fileName || '').trim() || fallbackBase;
  const lower = base.toLowerCase();
  if (Object.keys(EXT_TO_MIME).some((ext) => lower.endsWith(ext))) {
    return base;
  }
  const ext = MIME_TO_EXT[normalizedMime] || '.jpg';
  return `${base}${ext}`;
}

export function buildDriverDocumentFormData(documentType, doc, fallbackBase = documentType || 'document') {
  if (!doc || !doc.uri) {
    throw new Error('Please select a valid document file before uploading.');
  }
  const type = normalizeDocumentMimeType(doc.name, doc.mimeType || doc.type);
  const name = normalizeDocumentFileName(doc.name, type, fallbackBase);

  const formData = new FormData();
  formData.append('document_type', String(documentType));
  formData.append('document', {
    uri: doc.uri,
    name,
    type
  });
  return formData;
}
