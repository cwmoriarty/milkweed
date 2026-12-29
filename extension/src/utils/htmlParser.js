/**
 * Cross-Environment HTML Document Parser.
 * Uses native DOMParser in browser window/popup contexts and falls back to a
 * lightweight, zero-dependency DOM tree + CSS selector engine inside MV3
 * Service Workers and Node.js test environments.
 */

const VOID_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "param", "source", "track", "wbr"
]);

function decodeEntities(str) {
  if (!str) return "";
  return String(str).replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (match, ent) => {
    const low = ent.toLowerCase();
    if (low === "amp") return "&";
    if (low === "lt") return "<";
    if (low === "gt") return ">";
    if (low === "quot") return '"';
    if (low === "apos") return "'";
    if (low === "nbsp") return " ";
    if (low.startsWith("#x")) {
      const cp = parseInt(low.slice(2), 16);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    }
    if (low.startsWith("#")) {
      const cp = parseInt(low.slice(1), 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    }
    return match;
  });
}

function parseAttributes(attrString) {
  const attrs = {};
  if (!attrString) return attrs;
  const re = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = re.exec(attrString)) !== null) {
    const key = m[1].toLowerCase();
    const val = m[2] ?? m[3] ?? m[4] ?? "";
    attrs[key] = decodeEntities(val);
  }
  return attrs;
}

class LiteNode {
  constructor(tagName, attributes = {}, parent = null) {
    this.tagName = tagName ? tagName.toLowerCase() : "#document";
    this.attributes = attributes;
    this.parent = parent;
    this.children = [];
    this._rawText = "";
  }

  getAttribute(name) {
    const val = this.attributes[String(name).toLowerCase()];
    return val !== undefined ? val : null;
  }

  get id() {
    return this.attributes.id || "";
  }

  get classList() {
    const cls = this.attributes.class || "";
    return cls.split(/\s+/).filter(Boolean);
  }

  get body() {
    return this._bodyOverride !== undefined ? this._bodyOverride : (this.querySelector("body") || this);
  }

  set body(val) {
    this._bodyOverride = val;
  }

  get parentElement() {
    if (this._parentElementOverride !== undefined) return this._parentElementOverride;
    return this.parent && this.parent.tagName !== "#document" ? this.parent : null;
  }

  set parentElement(val) {
    this._parentElementOverride = val;
  }

  get previousElementSibling() {
    const siblings = this.parent?.children;
    if (!Array.isArray(siblings)) return null;
    const idx = siblings.indexOf(this);
    for (let i = idx - 1; i >= 0; i--) {
      if (siblings[i] && typeof siblings[i] !== "string") return siblings[i];
    }
    return null;
  }

  get textContent() {
    let out = this._rawText;
    for (const child of this.children) {
      if (typeof child === "string") {
        out += child;
      } else if (child.tagName !== "script" && child.tagName !== "style") {
        out += child.textContent;
      }
    }
    return out;
  }

  querySelectorAll(selectorGroup) {
    if (!selectorGroup) return [];
    const selectors = selectorGroup.split(",").map(s => s.trim()).filter(Boolean);
    const results = [];
    const seen = new Set();

    const visit = node => {
      for (const child of node.children) {
        if (typeof child === "string") continue;
        if (selectors.some(sel => matchesChain(child, sel)) && !seen.has(child)) {
          seen.add(child);
          results.push(child);
        }
        visit(child);
      }
    };
    visit(this);
    return results;
  }

  querySelector(selectorGroup) {
    const all = this.querySelectorAll(selectorGroup);
    return all.length > 0 ? all[0] : null;
  }
}

function matchesSimpleSelector(el, token) {
  if (!el || typeof el === "string" || el.tagName === "#document") return false;
  let rest = token.trim();
  if (!rest) return false;

  // Handle :last-child pseudo-class
  if (rest.endsWith(":last-child")) {
    rest = rest.slice(0, -":last-child".length);
    const elementSiblings = (el.parent?.children || []).filter(c => typeof c !== "string");
    if (elementSiblings[elementSiblings.length - 1] !== el) return false;
    if (!rest) return true;
  }

  // Extract attribute selectors [attr], [attr='v'], [attr*="v"]
  const attrChecks = [];
  rest = rest.replace(/\[([a-zA-Z0-9_:-]+)(?:([*^$]?=)(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g, (_, name, op, v1, v2, v3) => {
    attrChecks.push({ name: name.toLowerCase(), op: op || null, val: v1 ?? v2 ?? v3 ?? "" });
    return "";
  });

  // Extract #id
  let requiredId = null;
  rest = rest.replace(/#([a-zA-Z0-9_-]+)/g, (_, idVal) => {
    requiredId = idVal;
    return "";
  });

  // Extract .classes
  const requiredClasses = [];
  rest = rest.replace(/\.([a-zA-Z0-9_-]+)/g, (_, clsVal) => {
    requiredClasses.push(clsVal);
    return "";
  });

  const requiredTag = rest.trim().toLowerCase();
  if (requiredTag && requiredTag !== "*" && el.tagName !== requiredTag) {
    return false;
  }
  if (requiredId && el.id !== requiredId) {
    return false;
  }
  if (requiredClasses.length > 0) {
    const classes = el.classList;
    for (const c of requiredClasses) {
      if (!classes.includes(c)) return false;
    }
  }
  for (const chk of attrChecks) {
    const actual = el.getAttribute(chk.name);
    if (actual === null) return false;
    if (chk.op === "=") {
      if (actual !== chk.val) return false;
    } else if (chk.op === "*=") {
      if (!actual.includes(chk.val)) return false;
    } else if (chk.op === "^=") {
      if (!actual.startsWith(chk.val)) return false;
    } else if (chk.op === "$=") {
      if (!actual.endsWith(chk.val)) return false;
    }
  }
  return true;
}

function matchesChain(el, selector) {
  const parts = [];
  let buf = "";
  let quote = null;
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i];
    if (quote) {
      buf += ch;
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
    } else if (/\s/.test(ch)) {
      if (buf) {
        parts.push(buf);
        buf = "";
      }
    } else {
      buf += ch;
    }
  }
  if (buf) parts.push(buf);
  if (parts.length === 0) return false;
  if (!matchesSimpleSelector(el, parts[parts.length - 1])) return false;

  let curr = el.parent;
  for (let i = parts.length - 2; i >= 0; i--) {
    while (curr && !matchesSimpleSelector(curr, parts[i])) {
      curr = curr.parent;
    }
    if (!curr) return false;
    curr = curr.parent;
  }
  return true;
}

export function parseLightweightHtml(html) {
  const root = new LiteNode("#document");
  if (!html) return root;

  // Tokenize <script>/<style> BEFORE HTML comments so `<!--` inside JS/JSON strings never deletes subsequent tags like __NEXT_DATA__
  const src = String(html);
  const tokenRe = /<script\b((?:"[^"]*"|'[^']*'|[^>"'])*)>([\s\S]*?)<\/script>|<style\b((?:"[^"]*"|'[^']*'|[^>"'])*)>([\s\S]*?)<\/style>|<!--[\s\S]*?-->|<\/([a-zA-Z0-9:-]+)\s*>|<([a-zA-Z0-9:-]+)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>/gi;

  let stack = [root];
  let lastIndex = 0;
  let m;

  while ((m = tokenRe.exec(src)) !== null) {
    if (m.index > lastIndex) {
      const text = decodeEntities(src.slice(lastIndex, m.index));
      if (text) stack[stack.length - 1].children.push(text);
    }
    lastIndex = tokenRe.lastIndex;

    if (m[1] !== undefined) {
      // <script ...>...</script>
      const node = new LiteNode("script", parseAttributes(m[1]), stack[stack.length - 1]);
      node._rawText = m[2] || "";
      stack[stack.length - 1].children.push(node);
    } else if (m[3] !== undefined) {
      // <style ...>...</style>
      const node = new LiteNode("style", parseAttributes(m[3]), stack[stack.length - 1]);
      node._rawText = m[4] || "";
      stack[stack.length - 1].children.push(node);
    } else if (m[5] !== undefined) {
      // Closing tag </tag>
      const closeTag = m[5].toLowerCase();
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i].tagName === closeTag) {
          stack.length = i;
          break;
        }
      }
    } else if (m[6] !== undefined) {
      // Opening tag <tag ...>
      const tag = m[6].toLowerCase();
      // HTML implicit closing for common unclosed table/list/paragraph tags (classic Amazon invoices)
      const IMPLICIT_CLOSE_MAP = {
        tr: ["tr", "td", "th"],
        td: ["td", "th"],
        th: ["td", "th"],
        li: ["li"],
        p: ["p"],
        option: ["option"],
      };
      const autoCloseSet = IMPLICIT_CLOSE_MAP[tag];
      if (autoCloseSet && stack.length > 1) {
        const stopAt = tag === "tr" ? "table" : tag === "td" || tag === "th" ? "tr" : tag === "li" ? "ul" : tag === "option" ? "select" : null;
        for (let i = stack.length - 1; i >= 1; i--) {
          const st = stack[i].tagName;
          if (autoCloseSet.includes(st)) {
            stack.length = i;
          } else if (st === stopAt || (stopAt === "ul" && st === "ol") || st === "tbody" || st === "thead") {
            break;
          }
        }
      }
      const attrs = parseAttributes(m[7]);
      const selfClosing = Boolean(m[8]) || VOID_TAGS.has(tag);
      const node = new LiteNode(tag, attrs, stack[stack.length - 1]);
      stack[stack.length - 1].children.push(node);
      if (!selfClosing) {
        stack.push(node);
      }
    }
    // Otherwise HTML comment token matched — skipped cleanly without disturbing script payloads
  }

  if (lastIndex < src.length) {
    const tail = decodeEntities(src.slice(lastIndex));
    if (tail) stack[stack.length - 1].children.push(tail);
  }

  return root;
}

export function parseHtmlDocument(html) {
  if (typeof DOMParser !== "undefined") {
    return new DOMParser().parseFromString(String(html || ""), "text/html");
  }
  return parseLightweightHtml(html);
}
