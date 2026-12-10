const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';

const STATIC_ELEMENTS = new Set([
  'a', 'abbr', 'address', 'article', 'aside', 'b', 'bdi', 'bdo', 'blockquote', 'br',
  'caption', 'cite', 'code', 'col', 'colgroup', 'dd', 'del', 'details', 'dfn', 'div',
  'dl', 'dt', 'em', 'figcaption', 'figure', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5',
  'h6', 'header', 'hr', 'i', 'img', 'ins', 'kbd', 'li', 'main', 'mark', 'nav', 'ol',
  'p', 'pre', 'q', 's', 'samp', 'section', 'small', 'span', 'strong', 'style', 'sub',
  'summary', 'sup', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'time', 'tr', 'u',
  'ul', 'var', 'wbr',
]);

const STATIC_ATTRIBUTES = new Set([
  'alt', 'class', 'colspan', 'datetime', 'dir', 'height', 'id', 'lang', 'open',
  'rowspan', 'scope', 'span', 'start', 'style', 'title', 'value', 'width',
]);

const EMBEDDED_RASTER = /^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/]+={0,2}$/i;

export function buildStaticHtmlPreview(source: string): string {
  // A template parses the document fragment without inserting any of it into the live DOM.
  const template = document.createElement('template');
  template.innerHTML = source;

  for (const element of template.content.querySelectorAll('*')) {
    if (element.namespaceURI !== HTML_NAMESPACE || !STATIC_ELEMENTS.has(element.localName)) {
      element.remove();
      continue;
    }
    for (const { name, value } of Array.from(element.attributes)) {
      const embeddedImage = element.localName === 'img' && name === 'src' && EMBEDDED_RASTER.test(value);
      if (!STATIC_ATTRIBUTES.has(name) && !embeddedImage) element.removeAttribute(name);
    }
  }

  // The CSP must precede the sanitized content, including its inline styles.
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">${template.innerHTML}`;
}
