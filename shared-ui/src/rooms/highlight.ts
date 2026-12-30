const escapeHtml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Marks `@Name` in rendered, already safe HTML. Only text is changed: never a tag, a link or code. */
export function highlightMentions(html: string, names: readonly string[]): string {
  if (!names.length) return html;
  const written = [...names].sort((a, b) => b.length - a.length)
    .map((name) => escapeRegex(escapeHtml(name)).replace(/"/g, '(?:"|&quot;)').replace(/'/g, "(?:'|&#39;)"));
  const mention = new RegExp(`@(?:${written.join("|")})(?![\\p{L}\\p{N}_])`, "giu");
  let inside = 0;
  return html.split(/(<[^>]*>)/).map((part) => {
    if (part.startsWith("<")) {
      if (/^<(a|code|pre)[\s>]/i.test(part)) inside += 1;
      else if (/^<\/(a|code|pre)>/i.test(part)) inside -= 1;
      return part;
    }
    return inside ? part : part.replace(mention, '<span class="ui-mention">$&</span>');
  }).join("");
}
