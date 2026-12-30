// ---------------------------------------------------------------------------
// Prompt safety helpers.
//
// Il contesto dell'assistente è diviso in blocchi <<TAG>> … <<END_TAG>>. Testo
// controllato dai server monitorati (query text, messaggi di alert, nomi DB,
// @@SERVERNAME, root cause degli incident) non deve mai poter chiudere un
// blocco e aprirne uno falso (es. un <<PREDEFINED_QUERY>> forgiato dentro un
// commento T-SQL). neutralizeUntrusted() rende quei marker inerti.
// ---------------------------------------------------------------------------

// Caratteri di controllo (newline inclusi), bidi override e zero-width:
// collassati in spazio così il frammento resta su una riga e non può simulare
// una struttura del prompt.
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2064\ufeff]+/g

/**
 * Rende inerte un frammento di testo non fidato prima di inserirlo nel prompt:
 * niente marker di blocco, niente a-capo/caratteri invisibili, lunghezza limitata.
 */
export function neutralizeUntrusted(text: string, maxLen = 300): string {
  const cleaned = text
    .replace(CONTROL_RE, ' ')
    // "<<" e ">>" (anche con spazi in mezzo) → guillemet: leggibili ma non marker
    .replace(/<\s*</g, '«')
    .replace(/>\s*>/g, '»')
    .replace(/\s{2,}/g, ' ')
    .trim()
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned
}
