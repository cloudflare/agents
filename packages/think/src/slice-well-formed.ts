/** `text.slice(0, end)`, backing off one unit rather than split a surrogate pair. */
export function sliceWellFormed(text: string, end: number): string {
  if (end > 0 && end < text.length) {
    const unit = text.charCodeAt(end - 1);
    const next = text.charCodeAt(end);
    if (unit >= 0xd800 && unit <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      end--;
    }
  }
  return text.slice(0, end);
}
