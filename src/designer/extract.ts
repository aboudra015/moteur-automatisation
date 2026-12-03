import mammoth from 'mammoth';
import { extractText, getDocumentProxy } from 'unpdf';

export class ExtractionError extends Error {
  readonly statusCode = 400;
}

const MAX_CHARS = 200_000;

/**
 * Extrait le texte d'une procédure : Word (.docx), PDF (texte, pas scanné),
 * texte brut ou Markdown. Un PDF scanné (image) renvoie un texte vide : il faut alors un OCR.
 */
export async function extractProcedureText(filename: string, content: Buffer): Promise<string> {
  const ext = filename.toLowerCase().split('.').pop() ?? '';
  let text: string;
  switch (ext) {
    case 'docx': {
      const result = await mammoth.extractRawText({ buffer: content });
      text = result.value;
      break;
    }
    case 'pdf': {
      const pdf = await getDocumentProxy(new Uint8Array(content));
      const result = await extractText(pdf, { mergePages: true });
      text = Array.isArray(result.text) ? result.text.join('\n') : result.text;
      break;
    }
    case 'txt':
    case 'md':
    case 'markdown':
      text = content.toString('utf8');
      break;
    case 'doc':
      throw new ExtractionError('le format .doc (Word 97-2003) n\'est pas lu : enregistrer le fichier en .docx');
    default:
      throw new ExtractionError(`format « .${ext} » non pris en charge (docx, pdf, txt, md)`);
  }
  text = text.replace(/\r\n/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (text.length < 40) {
    throw new ExtractionError('le document ne contient presque pas de texte (PDF scanné ? un OCR est nécessaire)');
  }
  if (text.length > MAX_CHARS) {
    throw new ExtractionError(`procédure trop longue (${text.length} caractères, maximum ${MAX_CHARS}) : la découper par processus`);
  }
  return text;
}
