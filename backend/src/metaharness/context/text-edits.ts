/** Says which edit failed, why, and what to do. An earlier edit in the same call may have changed the text this one looks for. */
export function editProblem(index: number, path: string, found: number, oldText: string): string {
  const quoted = oldText.length > 80 ? `${oldText.slice(0, 80)}…` : oldText;
  const where = `Edit ${index + 1} (old_text: "${quoted}")`;
  if (found === 0) {
    return `${where} was not found in ${path}. old_text must match the document exactly, including spaces, punctuation and line breaks` +
      `${index > 0 ? ", and edits apply in order, so an earlier edit may have changed that text" : ""}. Read the document with context.read and copy the passage. Nothing was saved.`;
  }
  return `${where} occurs ${found} times in ${path}. Add words around it so it matches exactly once. Nothing was saved.`;
}

/** How often `needle` occurs in `text`, without overlaps. */
export function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}
