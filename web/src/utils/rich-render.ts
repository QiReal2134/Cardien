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
    if (m.index > lastIndex) {
      frag.appendChild(document.createTextNode(src.slice(lastIndex, m.index)));
    }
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

    if (cls) {
      const span = document.createElement('span');
      span.className = cls;
      span.textContent = tok;
      frag.appendChild(span);
    } else {
      frag.appendChild(document.createTextNode(tok));
    }
    lastIndex = m.index + tok.length;
  }

  if (lastIndex < src.length) {
    frag.appendChild(document.createTextNode(src.slice(lastIndex)));
  }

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

function readBracedGroup(src: string, start: number): { content: string; next: number } {
  if (src[start] !== '{') {
    return { content: src[start] || '', next: Math.min(src.length, start + 1) };
  }
  let depth = 0;
  for (let i = start; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) {
        return { content: src.slice(start + 1, i), next: i + 1 };
      }
    }
  }
  return { content: src.slice(start + 1), next: src.length };
}

function buildTexNodes(tex: string): DocumentFragment {
  const frag = document.createDocumentFragment();
  let i = 0;
  while (i < tex.length) {
    const ch = tex[i]!;
    if (ch === '\\') {
      const cmdMatch = /^\\([A-Za-z]+)/.exec(tex.slice(i));
      if (cmdMatch) {
        const cmd = cmdMatch[1]!;
        i += cmdMatch[0]!.length;
        if (cmd === 'frac') {
          while (tex[i] === ' ') i++;
          const num = readBracedGroup(tex, i);
          i = num.next;
          while (tex[i] === ' ') i++;
          const den = readBracedGroup(tex, i);
          i = den.next;
          const wrap = document.createElement('span');
          wrap.className = 'md-tex-frac';
          const numEl = document.createElement('span');
          numEl.className = 'md-tex-num';
          numEl.appendChild(buildTexNodes(num.content));
          const denEl = document.createElement('span');
          denEl.className = 'md-tex-den';
          denEl.appendChild(buildTexNodes(den.content));
          wrap.append(numEl, denEl);
          frag.appendChild(wrap);
          continue;
        }
        if (cmd === 'sqrt') {
          while (tex[i] === ' ') i++;
          const inner = readBracedGroup(tex, i);
          i = inner.next;
          const wrap = document.createElement('span');
          wrap.className = 'md-tex-sqrt';
          const sym = document.createElement('span');
          sym.textContent = '√';
          const body = document.createElement('span');
          body.className = 'md-tex-sqrt-body';
          body.appendChild(buildTexNodes(inner.content));
          wrap.append(sym, body);
          frag.appendChild(wrap);
          continue;
        }
        if (cmd === 'text' || cmd === 'mathrm') {
          while (tex[i] === ' ') i++;
          const inner = readBracedGroup(tex, i);
          i = inner.next;
          const span = document.createElement('span');
          span.className = 'md-tex-text';
          span.textContent = inner.content;
          frag.appendChild(span);
          continue;
        }
        if (GREEK_MAP[cmd]) {
          frag.appendChild(document.createTextNode(GREEK_MAP[cmd]!));
          continue;
        }
        frag.appendChild(document.createTextNode(cmd));
        continue;
      }
      if (tex[i + 1]) {
        frag.appendChild(document.createTextNode(tex[i + 1]!));
        i += 2;
        continue;
      }
    }
    if (ch === '^' || ch === '_') {
      const tag = ch === '^' ? 'sup' : 'sub';
      i++;
      while (tex[i] === ' ') i++;
      const grp = readBracedGroup(tex, i);
      i = grp.next;
      const el = document.createElement(tag);
      el.appendChild(buildTexNodes(grp.content));
      frag.appendChild(el);
      continue;
    }
    if (ch === '{' || ch === '}') {
      i++;
      continue;
    }
    frag.appendChild(document.createTextNode(ch));
    i++;
  }
  return frag;
}

const MATH_RE = /(\$\$[\s\S]+?\$\$|\$(?!\s)([^$\n]+?)(?<!\s)\$)/g;

export function renderMathInContainer(root: HTMLElement): void {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      let cur = node.parentElement;
      while (cur && cur !== root) {
        if (cur.tagName === 'CODE' || cur.tagName === 'PRE' || cur.tagName === 'A' || cur.classList.contains('md-tex')) {
          return NodeFilter.FILTER_REJECT;
        }
        cur = cur.parentElement;
      }
      return node.nodeValue && node.nodeValue.includes('$')
        ? NodeFilter.FILTER_ACCEPT
        : NodeFilter.FILTER_REJECT;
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
    let matched = false;
    const frag = document.createDocumentFragment();

    while ((m = MATH_RE.exec(val)) !== null) {
      matched = true;
      if (m.index > last) {
        frag.appendChild(document.createTextNode(val.slice(last, m.index)));
      }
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

    if (matched) {
      if (last < val.length) frag.appendChild(document.createTextNode(val.slice(last)));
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
    const actors: string[] = [];
    const ensureActor = (name: string) => {
      if (!actors.includes(name)) actors.push(name);
      return actors.indexOf(name);
    };
    const msgs: Array<{ from: string; to: string; text: string; dashed: boolean }> = [];
    for (const line of lines.slice(1)) {
      const partM = /^participant\s+([A-Za-z0-9_\u4e00-\u9fa5-]+)/i.exec(line);
      if (partM) {
        ensureActor(partM[1]!);
        continue;
      }
      const msgM = /^([A-Za-z0-9_\u4e00-\u9fa5-]+)\s*(--?>?>)\s*([A-Za-z0-9_\u4e00-\u9fa5-]+)\s*:\s*(.+)$/.exec(line);
      if (msgM) {
        ensureActor(msgM[1]!);
        ensureActor(msgM[3]!);
        msgs.push({ from: msgM[1]!, to: msgM[3]!, dashed: msgM[2]!.startsWith('--'), text: msgM[4]!.trim() });
      }
    }
    if (actors.length === 0) return null;
    const colW = 140;
    const width = Math.max(320, actors.length * colW + 40);
    const height = Math.max(160, 80 + msgs.length * 46 + 30);
    const svg = svgEl('svg', { viewBox: `0 0 ${width} ${height}`, width: '100%', class: 'md-mermaid-svg' });

    const defs = svgEl('defs', {});
    const marker = svgEl('marker', { id: 'mm-arrow', markerWidth: 8, markerHeight: 8, refX: 6, refY: 4, orient: 'auto' });
    marker.appendChild(svgEl('path', { d: 'M0,1 L7,4 L0,7 Z', fill: 'currentColor' }));
    defs.appendChild(marker);
    svg.appendChild(defs);

    actors.forEach((act, idx) => {
      const cx = 20 + colW * idx + colW / 2;
      svg.appendChild(svgEl('rect', { x: cx - 48, y: 12, width: 96, height: 32, rx: 6, class: 'mm-node' }));
      const txt = svgEl('text', { x: cx, y: 32, 'text-anchor': 'middle', class: 'mm-text' });
      txt.textContent = act;
      svg.appendChild(txt);
      svg.appendChild(svgEl('line', { x1: cx, y1: 44, x2: cx, y2: height - 16, class: 'mm-lifeline' }));
    });

    msgs.forEach((msg, idx) => {
      const y = 76 + idx * 46;
      const x1 = 20 + colW * actors.indexOf(msg.from) + colW / 2;
      const x2 = 20 + colW * actors.indexOf(msg.to) + colW / 2;
      const lineAttrs: Record<string, string | number> = {
        x1, y1: y, x2: x2 + (x2 >= x1 ? -4 : 4), y2: y,
        class: 'mm-edge', 'marker-end': 'url(#mm-arrow)',
      };
      if (msg.dashed) lineAttrs['stroke-dasharray'] = '5 4';
      svg.appendChild(svgEl('line', lineAttrs));
      const lbl = svgEl('text', { x: (x1 + x2) / 2, y: y - 6, 'text-anchor': 'middle', class: 'mm-edge-label' });
      lbl.textContent = msg.text;
      svg.appendChild(lbl);
    });
    return svg;
  }

  // 2. Flowchart / Graph (TD / TB / LR)
  const flowM = /^(?:flowchart|graph)\s+(TD|TB|LR|RL)\b/i.exec(header);
  if (!flowM) return null;
  const horizontal = /^L|^R/i.test(flowM[1]!);

  const nodes = new Map<string, { id: string; label: string; shape: 'rect' | 'round' | 'diamond' }>();
  const edges: Array<{ from: string; to: string; label?: string }> = [];

  for (const line of lines.slice(1)) {
    const edgeM = /^(.+?)\s*(?:-->|---)\s*(?:\|([^|]+)\|\s*)?(.+)$/.exec(line);
    if (edgeM) {
      const a = parseNodeToken(edgeM[1]!);
      const b = parseNodeToken(edgeM[3]!);
      if (!nodes.has(a.id)) nodes.set(a.id, a);
      else if (a.label !== a.id) nodes.set(a.id, a);
      if (!nodes.has(b.id)) nodes.set(b.id, b);
      else if (b.label !== b.id) nodes.set(b.id, b);
      edges.push({ from: a.id, to: b.id, label: edgeM[2]?.trim() });
    } else {
      const single = parseNodeToken(line);
      if (single.id && !nodes.has(single.id)) nodes.set(single.id, single);
    }
  }

  if (nodes.size === 0) return null;
  const nodeList = [...nodes.values()];
  const pos = new Map<string, { x: number; y: number }>();
  const nodeW = 132;
  const nodeH = 42;
  const gap = 52;

  nodeList.forEach((nd, i) => {
    const row = horizontal ? Math.floor(i / 4) : i;
    const col = horizontal ? i % 4 : 0;
    pos.set(nd.id, {
      x: 24 + col * (nodeW + gap),
      y: 24 + row * (nodeH + gap),
    });
  });

  const maxX = Math.max(...[...pos.values()].map((p) => p.x)) + nodeW + 24;
  const maxY = Math.max(...[...pos.values()].map((p) => p.y)) + nodeH + 24;
  const svg = svgEl('svg', { viewBox: `0 0 ${maxX} ${maxY}`, width: '100%', class: 'md-mermaid-svg' });

  const defs = svgEl('defs', {});
  const marker = svgEl('marker', { id: 'mm-flow-arrow', markerWidth: 8, markerHeight: 8, refX: 6, refY: 4, orient: 'auto' });
  marker.appendChild(svgEl('path', { d: 'M0,1 L7,4 L0,7 Z', fill: 'currentColor' }));
  defs.appendChild(marker);
  svg.appendChild(defs);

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
    if (edge.label) {
      const lbl = svgEl('text', { x: midX, y: midY - 4, 'text-anchor': 'middle', class: 'mm-edge-label' });
      lbl.textContent = edge.label;
      svg.appendChild(lbl);
    }
  }

  for (const nd of nodeList) {
    const p = pos.get(nd.id)!;
    const rx = nd.shape === 'round' ? 20 : nd.shape === 'diamond' ? 12 : 6;
    svg.appendChild(svgEl('rect', { x: p.x, y: p.y, width: nodeW, height: nodeH, rx, class: 'mm-node' }));
    const txt = svgEl('text', { x: p.x + nodeW / 2, y: p.y + nodeH / 2 + 5, 'text-anchor': 'middle', class: 'mm-text' });
    txt.textContent = nd.label.slice(0, 18);
    svg.appendChild(txt);
  }

  return svg;
}
