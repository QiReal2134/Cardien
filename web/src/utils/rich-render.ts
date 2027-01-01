/* ==========================================================================
   Safe Rich Rendering Enhancers (Code Highlighting, TeX Math & Mermaid SVG)
   All outputs are constructed strictly via DOM nodes / SVG createElementNS,
   avoiding raw HTML injection and keeping DOMPurify policies 100% intact.
   ========================================================================== */

const KEYWORDS = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default',
  'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'from', 'function',
  'if', 'implements', 'import', 'in', 'instanceof', 'interface', 'let', 'new', 'null', 'of', 'package',
  'private', 'protected', 'public', 'return', 'static', 'super', 'switch', 'this', 'throw', 'true',
  'try', 'type', 'typeof', 'undefined', 'var', 'void', 'while', 'with', 'yield',
  'def', 'elif', 'except', 'lambda', 'None', 'pass', 'raise', 'True', 'False', 'with', 'as',
  'fn', 'impl', 'match', 'mut', 'pub', 'struct', 'trait', 'use', 'where',
  'func', 'go', 'chan', 'defer', 'range', 'select',
  'SELECT', 'FROM', 'WHERE', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE', 'JOIN',
  'LEFT', 'RIGHT', 'INNER', 'ON', 'AND', 'OR', 'NOT', 'NULL', 'CREATE', 'TABLE', 'INDEX', 'ORDER', 'BY', 'LIMIT',
]);

const TOKEN_RE = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|#[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b)/g;

export function highlightCodeElement(codeEl: HTMLElement, lang: string): void {
  const src = codeEl.textContent || '';
  if (!src || src.length > 40_000) return;

  const frag = document.createDocumentFragment();
  let lastIndex = 0;
  TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;

  while ((m = TOKEN_RE.exec(src)) !== null) {
    const tok = m[0]!;
    let cls = '';
    if (tok.startsWith('//') || tok.startsWith('/*') || (tok.startsWith('#') && !['css', 'html'].includes(lang))) {
      cls = 'hl-cmt';
    } else if (tok.startsWith('"') || tok.startsWith("'") || tok.startsWith('`')) {
      cls = 'hl-str';
    } else if (/^\d/.test(tok)) {
      cls = 'hl-num';
    } else if (KEYWORDS.has(tok) || KEYWORDS.has(tok.toUpperCase())) {
      cls = 'hl-kw';
    }

    // Leave unstyled identifiers in the surrounding text run.
    if (!cls) continue;
    if (m.index > lastIndex) frag.append(src.slice(lastIndex, m.index));
    const span = document.createElement('span');
    span.className = cls;
    span.textContent = tok;
    frag.appendChild(span);
    lastIndex = m.index + tok.length;
  }

  if (lastIndex < src.length) frag.append(src.slice(lastIndex));

  codeEl.replaceChildren(frag);
}

/* ---------- Safe TeX Math Formatter (Zero innerHTML) ---------- */

const GREEK_MAP: Record<string, string> = {
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', zeta: 'ζ', eta: 'η', theta: 'θ',
  iota: 'ι', kappa: 'κ', lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', rho: 'ρ', sigma: 'σ',
  tau: 'τ', upsilon: 'υ', phi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π', Sigma: 'Σ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  sum: '∑', prod: '∏', int: '∫', infty: '∞', partial: '∂', nabla: '∇',
  pm: '±', mp: '∓', times: '×', div: '÷', cdot: '·', le: '≤', leq: '≤', ge: '≥', geq: '≥', ne: '≠', neq: '≠',
  approx: '≈', equiv: '≡', in: '∈', notin: '∉', subset: '⊂', subseteq: '⊆', cup: '∪', cap: '∩',
  to: '→', rightarrow: '→', leftarrow: '←', Rightarrow: '⇒', Leftarrow: '⇐', iff: '⇔',
  forall: '∀', exists: '∃', empty: '∅', ldots: '…', cdots: '⋯',
};

function texSpan(cls: string, ...children: (Node | string)[]) {
  const span = document.createElement('span');
  if (cls) span.className = cls;
  span.append(...children);
  return span;
}

function buildTexNodes(tex: string): DocumentFragment {
  const frag = document.createDocumentFragment();
  let i = 0;
  function group() {
    while (tex[i] === ' ') i++;
    if (i === tex.length) return '';
    if (tex[i] !== '{') return tex[i++];
    const start = ++i;
    let depth = 1;
    while (i < tex.length) {
      const ch = tex[i++];
      if (ch === '{') depth++;
      else if (ch === '}' && --depth === 0) return tex.slice(start, i - 1);
    }
    return tex.slice(start);
  }
  while (i < tex.length) {
    const ch = tex[i]!;
    if (ch === '\\') {
      const cmdMatch = /^\\([A-Za-z]+)/.exec(tex.slice(i));
      if (cmdMatch) {
        const cmd = cmdMatch[1]!;
        i += cmdMatch[0]!.length;
        if (cmd === 'frac') {
          frag.appendChild(texSpan('md-tex-frac',
            texSpan('md-tex-num', buildTexNodes(group())),
            texSpan('md-tex-den', buildTexNodes(group())),
          ));
        } else if (cmd === 'sqrt') {
          frag.appendChild(texSpan('md-tex-sqrt',
            texSpan('', '√'), texSpan('md-tex-sqrt-body', buildTexNodes(group())),
          ));
        } else if (cmd === 'text' || cmd === 'mathrm') {
          frag.appendChild(texSpan('md-tex-text', group()));
        } else {
          frag.append(GREEK_MAP[cmd] || cmd);
        }
        continue;
      }
      if (tex[i + 1]) {
        frag.append(tex[i + 1]);
        i += 2;
        continue;
      }
    }
    if (ch === '^' || ch === '_') {
      i++;
      const el = document.createElement(ch === '^' ? 'sup' : 'sub');
      el.appendChild(buildTexNodes(group()));
      frag.appendChild(el);
      continue;
    }
    if (ch === '{' || ch === '}') {
      i++;
      continue;
    }
    const start = i++;
    while (i < tex.length && !'\\^_{}'.includes(tex[i])) i++;
    frag.append(tex.slice(start, i));
  }
  return frag;
}

const MATH_RE = /(\$\$[\s\S]+?\$\$|\$(?!\s)([^$\n]+?)(?<!\s)\$)/g;

export function renderMathInContainer(root: HTMLElement): void {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (!node.nodeValue?.includes('$')) return NodeFilter.FILTER_REJECT;
      let cur = node.parentElement;
      while (cur && cur !== root) {
        if (cur.tagName === 'CODE' || cur.tagName === 'PRE' || cur.tagName === 'A' || cur.classList.contains('md-tex')) {
          return NodeFilter.FILTER_REJECT;
        }
        cur = cur.parentElement;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  const textNodes: Text[] = [];
  let n: Node | null;
  while ((n = walker.nextNode())) {
    textNodes.push(n as Text);
  }

  for (const textNode of textNodes) {
    const val = textNode.nodeValue || '';
    MATH_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    let last = 0;
    const frag = document.createDocumentFragment();

    while ((m = MATH_RE.exec(val)) !== null) {
      if (m.index > last) frag.append(val.slice(last, m.index));
      const raw = m[0]!;
      const isBlock = raw.startsWith('$$');
      const inner = isBlock ? raw.slice(2, -2).trim() : raw.slice(1, -1).trim();
      const box = document.createElement(isBlock ? 'div' : 'span');
      box.className = isBlock ? 'md-tex md-tex-block' : 'md-tex md-tex-inline';
      box.setAttribute('aria-label', inner);
      box.appendChild(buildTexNodes(inner));
      frag.appendChild(box);
      last = m.index + raw.length;
    }

    if (last > 0) {
      if (last < val.length) frag.append(val.slice(last));
      textNode.replaceWith(frag);
    }
  }
}

/* ---------- Safe Mermaid Flowchart / Sequence SVG Renderer ---------- */

const SVG_NS = 'http://www.w3.org/2000/svg';

function svgEl<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

function diagramSvg(width: number, height: number, markerId: string) {
  const svg = svgEl('svg', { viewBox: `0 0 ${width} ${height}`, width: '100%', class: 'md-mermaid-svg' });
  const defs = svgEl('defs', {});
  const marker = svgEl('marker', { id: markerId, markerWidth: 8, markerHeight: 8, refX: 6, refY: 4, orient: 'auto' });
  marker.appendChild(svgEl('path', { d: 'M0,1 L7,4 L0,7 Z', fill: 'currentColor' }));
  defs.appendChild(marker);
  svg.appendChild(defs);
  return svg;
}

function svgLabel(x: number, y: number, text: string, cls = 'mm-text') {
  const label = svgEl('text', { x, y, 'text-anchor': 'middle', class: cls });
  label.textContent = text;
  return label;
}

function parseNodeToken(raw: string): { id: string; label: string; shape: 'rect' | 'round' | 'diamond' } {
  const t = raw.trim();
  const rectM = /^([A-Za-z0-9_]+)\[([^\]]+)\]$/.exec(t);
  if (rectM) return { id: rectM[1]!, label: rectM[2]!, shape: 'rect' };
  const roundM = /^([A-Za-z0-9_]+)\(([^)]+)\)$/.exec(t);
  if (roundM) return { id: roundM[1]!, label: roundM[2]!, shape: 'round' };
  const diaM = /^([A-Za-z0-9_]+)\{([^}]+)\}$/.exec(t);
  if (diaM) return { id: diaM[1]!, label: diaM[2]!, shape: 'diamond' };
  const idOnly = /^([A-Za-z0-9_]+)/.exec(t);
  const id = idOnly ? idOnly[1]! : t.slice(0, 16);
  return { id, label: id, shape: 'rect' };
}

export function renderMermaidToSvgElement(code: string): SVGSVGElement | null {
  const lines = String(code || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('%%'));

  if (lines.length === 0) return null;
  const header = lines[0]!;

  // 1. Sequence Diagram
  if (/^sequenceDiagram\b/i.test(header)) {
    const colW = 140;
    const actors = new Map<string, number>();
    const actorX = (name: string) => {
      if (!actors.has(name)) actors.set(name, 20 + colW * actors.size + colW / 2);
      return actors.get(name)!;
    };
    const msgs: Array<{ x1: number; x2: number; text: string; dashed: boolean }> = [];
    for (const line of lines.slice(1)) {
      const partM = /^participant\s+([A-Za-z0-9_\u4e00-\u9fa5-]+)/i.exec(line);
      if (partM) {
        actorX(partM[1]!);
        continue;
      }
      const msgM = /^([A-Za-z0-9_\u4e00-\u9fa5-]+)\s*(--?>?>)\s*([A-Za-z0-9_\u4e00-\u9fa5-]+)\s*:\s*(.+)$/.exec(line);
      if (msgM) {
        msgs.push({ x1: actorX(msgM[1]!), x2: actorX(msgM[3]!), dashed: msgM[2]!.startsWith('--'), text: msgM[4]!.trim() });
      }
    }
    if (actors.size === 0) return null;
    const width = Math.max(320, actors.size * colW + 40);
    const height = Math.max(160, 80 + msgs.length * 46 + 30);
    const svg = diagramSvg(width, height, 'mm-arrow');

    actors.forEach((cx, act) => {
      svg.appendChild(svgEl('rect', { x: cx - 48, y: 12, width: 96, height: 32, rx: 6, class: 'mm-node' }));
      svg.appendChild(svgLabel(cx, 32, act));
      svg.appendChild(svgEl('line', { x1: cx, y1: 44, x2: cx, y2: height - 16, class: 'mm-lifeline' }));
    });

    msgs.forEach(({ x1, x2, text, dashed }, idx) => {
      const y = 76 + idx * 46;
      const lineAttrs: Record<string, string | number> = {
        x1, y1: y, x2: x2 + (x2 >= x1 ? -4 : 4), y2: y,
        class: 'mm-edge', 'marker-end': 'url(#mm-arrow)',
      };
      if (dashed) lineAttrs['stroke-dasharray'] = '5 4';
      svg.appendChild(svgEl('line', lineAttrs));
      svg.appendChild(svgLabel((x1 + x2) / 2, y - 6, text, 'mm-edge-label'));
    });
    return svg;
  }

  // 2. Flowchart / Graph (TD / TB / LR)
  const flowM = /^(?:flowchart|graph)\s+(TD|TB|LR|RL)\b/i.exec(header);
  if (!flowM) return null;
  const horizontal = /^L|^R/i.test(flowM[1]!);

  const nodes = new Map<string, ReturnType<typeof parseNodeToken>>();
  const edges: Array<{ from: string; to: string; label?: string }> = [];

  for (const line of lines.slice(1)) {
    const edgeM = /^(.+?)\s*(?:-->|---)\s*(?:\|([^|]+)\|\s*)?(.+)$/.exec(line);
    if (edgeM) {
      const a = parseNodeToken(edgeM[1]!);
      const b = parseNodeToken(edgeM[3]!);
      if (!nodes.has(a.id) || a.label !== a.id) nodes.set(a.id, a);
      if (!nodes.has(b.id) || b.label !== b.id) nodes.set(b.id, b);
      edges.push({ from: a.id, to: b.id, label: edgeM[2]?.trim() });
    } else {
      const single = parseNodeToken(line);
      if (single.id && !nodes.has(single.id)) nodes.set(single.id, single);
    }
  }

  if (nodes.size === 0) return null;
  const pos = new Map<string, { x: number; y: number }>();
  const nodeW = 132;
  const nodeH = 42;
  const gap = 52;

  const columns = horizontal ? Math.min(4, nodes.size) : 1;
  for (const id of nodes.keys()) {
    const i = pos.size;
    pos.set(id, {
      x: 24 + (i % columns) * (nodeW + gap),
      y: 24 + Math.floor(i / columns) * (nodeH + gap),
    });
  }
  const width = 48 + columns * nodeW + (columns - 1) * gap;
  const rows = Math.ceil(nodes.size / columns);
  const height = 48 + rows * nodeH + (rows - 1) * gap;
  const svg = diagramSvg(width, height, 'mm-flow-arrow');

  for (const edge of edges) {
    const p1 = pos.get(edge.from);
    const p2 = pos.get(edge.to);
    if (!p1 || !p2) continue;
    const x1 = horizontal ? p1.x + nodeW : p1.x + nodeW / 2;
    const y1 = horizontal ? p1.y + nodeH / 2 : p1.y + nodeH;
    const x2 = horizontal ? p2.x : p2.x + nodeW / 2;
    const y2 = horizontal ? p2.y + nodeH / 2 : p2.y;
    const midX = (x1 + x2) / 2;
    const midY = (y1 + y2) / 2;
    const pathD = `M ${x1} ${y1} Q ${midX} ${y1}, ${x2} ${y2}`;
    svg.appendChild(svgEl('path', { d: pathD, fill: 'none', class: 'mm-edge', 'marker-end': 'url(#mm-flow-arrow)' }));
    if (edge.label) svg.appendChild(svgLabel(midX, midY - 4, edge.label, 'mm-edge-label'));
  }

  for (const nd of nodes.values()) {
    const p = pos.get(nd.id)!;
    const rx = nd.shape === 'round' ? 20 : nd.shape === 'diamond' ? 12 : 6;
    svg.appendChild(svgEl('rect', { x: p.x, y: p.y, width: nodeW, height: nodeH, rx, class: 'mm-node' }));
    svg.appendChild(svgLabel(p.x + nodeW / 2, p.y + nodeH / 2 + 5, nd.label.slice(0, 18)));
  }

  return svg;
}
