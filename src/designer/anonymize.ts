/**
 * Masque les données personnelles et bancaires avant l'envoi d'une procédure
 * à un modèle d'IA externe (exigence APDP). Le texte masqué garde son sens :
 * « appeler le 76 12 34 56 » devient « appeler le [TELEPHONE_1] ».
 *
 * Ce filtre vise les données structurées (courriels, téléphones, comptes, cartes,
 * identifiants). Il ne reconnaît pas les noms de personnes : une procédure ne
 * devrait pas en contenir, sinon utiliser un modèle hébergé localement.
 */
export interface AnonymizationResult {
  text: string;
  /** Nombre de valeurs masquées par catégorie. */
  counts: Record<string, number>;
}

const RULES: { label: string; pattern: RegExp }[] = [
  { label: 'COURRIEL', pattern: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g },
  // IBAN (dont les RIB UEMOA au format IBAN : ML, SN, CI, BF, NE, TG, BJ, GW).
  { label: 'IBAN', pattern: /\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){3,7}(?:[ ]?[A-Z0-9]{1,4})?\b/g },
  // Téléphones : indicatifs UEMOA (+223, +221, +225...) ou 8 chiffres groupés.
  { label: 'TELEPHONE', pattern: /(?:\+|00)22[0-9][ .-]?\d{2}(?:[ .-]?\d{2}){3}\b|\b\d{2}(?:[ .-]\d{2}){3}\b/g },
  // Longues suites de chiffres : numéros de compte, NINA, matricules.
  { label: 'NUMERO', pattern: /\b\d{9,}\b/g },
  // Numéros de carte groupés par 4 (4970 1234 5678 9012).
  { label: 'CARTE', pattern: /\b\d{4}(?:[ -]\d{4}){2}[ -]\d{1,7}\b/g },
];

export function anonymize(input: string): AnonymizationResult {
  const counts: Record<string, number> = {};
  const seen = new Map<string, string>();
  let text = input;
  for (const { label, pattern } of RULES) {
    text = text.replace(pattern, (match) => {
      const known = seen.get(match);
      if (known) return known;
      counts[label] = (counts[label] ?? 0) + 1;
      const token = `[${label}_${counts[label]}]`;
      seen.set(match, token);
      return token;
    });
  }
  return { text, counts };
}
