import type { json2satrec, SatRec } from 'satellite.js';

export interface SatelliteOrbit {
  name: string;
  orbit: SatRec;
}

type OrbitElements = Parameters<typeof json2satrec>[0];

// Inmarsat-4 F1 through F3, Alphasat (I-4A), and the I-6 F1 L-band payload.
const inmarsatCatalogIds = new Set(['28628', '28899', '33278', '39215', '50319']);

const numericFields = [
  'MEAN_MOTION', 'ECCENTRICITY', 'INCLINATION', 'RA_OF_ASC_NODE',
  'ARG_OF_PERICENTER', 'MEAN_ANOMALY', 'BSTAR', 'MEAN_MOTION_DOT', 'MEAN_MOTION_DDOT'
] as const;

function readRow(line: string): string[] {
  // CelesTrak writes one record per line. Quoted fields can contain commas and escaped quotes.
  const record = ',' + line;
  const fields = [];
  const pattern = /,(?:"((?:[^"]|"")*)"|([^",]*))(?=,|$)/gy;
  let end = 0;
  for (const match of record.matchAll(pattern)) {
    const [field, quoted, plain] = match;
    fields.push((quoted?.replace(/""/g, '"') ?? plain).trim());
    end += field.length;
  }
  return end === record.length ? fields : [];
}

export function parseInmarsatCsv(csv: string): OrbitElements[] {
  const [header, ...rows] = csv.trim().split(/\r?\n/);
  const columns = readRow(header);
  const satellites: OrbitElements[] = [];
  for (const row of rows) {
    const values = readRow(row);
    if (values.length !== columns.length) {
      continue;
    }
    const fields = Object.fromEntries(columns.map((column, index) => [column, values[index]]));
    const { OBJECT_NAME, OBJECT_ID, NORAD_CAT_ID, ELEMENT_SET_NO, EPOCH } = fields;
    if (!inmarsatCatalogIds.has(NORAD_CAT_ID) ||
        !EPOCH || !Number.isFinite(Date.parse(EPOCH.endsWith('Z') ? EPOCH : `${EPOCH}Z`)) ||
        numericFields.some(field => !fields[field] || !Number.isFinite(Number(fields[field]))) ||
        Number(fields.MEAN_MOTION) <= 0 || Number(fields.ECCENTRICITY) < 0 || Number(fields.ECCENTRICITY) >= 1) {
      continue;
    }

    const name = OBJECT_NAME || `NORAD ${NORAD_CAT_ID}`;
    satellites.push({
      OBJECT_NAME: name,
      OBJECT_ID: OBJECT_ID ?? '',
      NORAD_CAT_ID,
      ELEMENT_SET_NO: ELEMENT_SET_NO ?? '',
      EPOCH,
      MEAN_MOTION: fields.MEAN_MOTION,
      ECCENTRICITY: fields.ECCENTRICITY,
      INCLINATION: fields.INCLINATION,
      RA_OF_ASC_NODE: fields.RA_OF_ASC_NODE,
      ARG_OF_PERICENTER: fields.ARG_OF_PERICENTER,
      MEAN_ANOMALY: fields.MEAN_ANOMALY,
      BSTAR: fields.BSTAR,
      MEAN_MOTION_DOT: fields.MEAN_MOTION_DOT,
      MEAN_MOTION_DDOT: fields.MEAN_MOTION_DDOT
    });
  }
  return satellites;
}

export function mergeInmarsatCsv(inmarsat: string, alphasat: string): string {
  const [header, ...rows] = alphasat.trim().split(/\r?\n/);
  if (header !== inmarsat.trim().split(/\r?\n/, 1)[0] || !rows.length) {
    throw new Error('CelesTrak returned mismatched Inmarsat CSV data.');
  }
  return [inmarsat.trim(), ...rows].join('\n');
}
