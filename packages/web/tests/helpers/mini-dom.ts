export function installMiniDom(): { readonly host: HTMLElement; readonly restore: () => void } {
  const before = new Map(
    ['window', 'document', 'Node', 'Element', 'HTMLElement', 'IS_REACT_ACT_ENVIRONMENT'].map(
      (k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)],
    ),
  );
  class MiniNode extends EventTarget {
    readonly nodeType: number;
    nodeName: string;
    parentNode: MiniNode | null = null;
    readonly childNodes: MiniNode[] = [];
    ownerDocument: unknown = null;
    nodeValue: string | null = null;
    constructor(nodeType: number, nodeName: string) {
      super();
      this.nodeType = nodeType;
      this.nodeName = nodeName;
    }
    get firstChild(): MiniNode | null {
      return this.childNodes[0] ?? null;
    }
    get lastChild(): MiniNode | null {
      return this.childNodes[this.childNodes.length - 1] ?? null;
    }
    get nextSibling(): MiniNode | null {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
    }
    get isConnected(): boolean {
      let cur: MiniNode | null = this;
      while (cur) {
        if (cur === doc) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    appendChild(child: MiniNode): MiniNode {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore(child: MiniNode, ref: MiniNode | null): MiniNode {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      const idx = ref ? this.childNodes.indexOf(ref) : -1;
      if (idx < 0) this.childNodes.push(child);
      else this.childNodes.splice(idx, 0, child);
      return child;
    }
    removeChild(child: MiniNode): MiniNode {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) this.childNodes.splice(idx, 1);
      child.parentNode = null;
      return child;
    }
    get textContent(): string {
      if (this.nodeType === 3) return this.nodeValue ?? '';
      return this.childNodes.map((c) => c.textContent).join('');
    }
    set textContent(value: string) {
      this.childNodes.length = 0;
      if (value) this.appendChild(new MiniText(value));
    }
  }
  class MiniText extends MiniNode {
    constructor(text: string) {
      super(3, '#text');
      this.nodeValue = text;
      this.ownerDocument = doc;
    }
  }
  class MiniElement extends MiniNode {
    readonly tagName: string;
    readonly namespaceURI = 'http://www.w3.org/1999/xhtml';
    readonly attrs = new Map<string, string>();
    readonly style: Record<string, string> = {};
    open = false;
    tabIndex = 0;
    clientWidth = 600;
    scrollHeight = 400;
    scrollTop = 0;
    clientHeight = 400;
    constructor(tag: string) {
      super(1, tag.toUpperCase());
      this.tagName = tag.toUpperCase();
      this.ownerDocument = doc;
    }
    get className(): string {
      return this.attrs.get('class') ?? '';
    }
    set className(v: string) {
      this.attrs.set('class', v);
    }
    setAttribute(name: string, value: string): void {
      this.attrs.set(name, String(value));
    }
    getAttribute(name: string): string | null {
      return this.attrs.get(name) ?? null;
    }
    removeAttribute(name: string): void {
      this.attrs.delete(name);
    }
    hasAttribute(name: string): boolean {
      return this.attrs.has(name);
    }
    showModal(): void {
      this.open = true;
    }
    close(): void {
      this.open = false;
      this.dispatchEvent(new Event('close'));
    }
    focus(): void {
      doc.activeElement = this;
    }
    scrollIntoView(): void {}
    remove(): void {
      this.parentNode?.removeChild(this);
    }
    click(): void {
      const ev = new Event('click', { bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'target', { value: this, configurable: true });
      let cur: MiniNode | null = this;
      while (cur) {
        cur.dispatchEvent(ev);
        cur = cur.parentNode;
      }
    }
    closest(selector: string): MiniElement | null {
      const selectors = selector.split(',').map((s) => s.trim());
      let cur: MiniNode | null = this;
      while (cur) {
        if (cur instanceof MiniElement && selectors.some((s) => matchesSimple(cur as MiniElement, s))) {
          return cur;
        }
        cur = cur.parentNode;
      }
      return null;
    }
    querySelectorAll(selector: string): MiniElement[] {
      const out: MiniElement[] = [];
      const walk = (node: MiniNode) => {
        for (const child of node.childNodes) {
          if (child instanceof MiniElement) {
            if (matchesSimple(child, selector)) out.push(child);
            walk(child);
          }
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector: string): MiniElement | null {
      return this.querySelectorAll(selector)[0] ?? null;
    }
  }
  function matchesSimple(el: MiniElement, selector: string): boolean {
    const parts = selector.trim().split(/\s+/);
    const last = parts[parts.length - 1] ?? '';
    const matchSingle = (node: MiniElement, sel: string): boolean => {
      const attrMatch = sel.match(/^([a-z0-9_-]*)\[([a-z0-9_-]+)(?:="([^"]*)")?\]$/i);
      if (attrMatch) {
        const [, tag, attr, val] = attrMatch;
        if (tag && node.tagName !== tag.toUpperCase()) return false;
        if (!attr) return false;
        if (val !== undefined) return node.getAttribute(attr) === val;
        return node.hasAttribute(attr);
      }
      return node.tagName === sel.toUpperCase();
    };
    if (!matchSingle(el, last)) return false;
    if (parts.length === 1) return true;
    let cur = el.parentNode;
    for (let i = parts.length - 2; i >= 0; i--) {
      const ancestorSel = parts[i] ?? '';
      while (cur && (!(cur instanceof MiniElement) || !matchSingle(cur, ancestorSel))) {
        cur = cur.parentNode;
      }
      if (!cur) return false;
      cur = cur.parentNode;
    }
    return true;
  }

  const doc = Object.assign(new MiniNode(9, '#document'), {
    activeElement: null as MiniElement | null,
    visibilityState: 'visible',
    body: null as unknown as MiniElement,
    defaultView: null as unknown,
    createElement: (tag: string) => new MiniElement(tag),
    createElementNS: (_ns: string, tag: string) => new MiniElement(tag),
    createTextNode: (text: string) => new MiniText(text),
    querySelector: (sel: string) => doc.body.querySelector(sel),
  });
  doc.body = new MiniElement('body');
  doc.appendChild(doc.body);
  const win = Object.assign(new EventTarget(), {
    document: doc,
    event: undefined,
    HTMLIFrameElement: class {},
    Node: MiniNode,
    Element: MiniElement,
    HTMLElement: MiniElement,
  });
  doc.defaultView = win;
  for (const [k, v] of Object.entries({
    window: win,
    document: doc,
    Node: MiniNode,
    Element: MiniElement,
    HTMLElement: MiniElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  }
  const host = new MiniElement('div');
  doc.body.appendChild(host);
  return {
    host: host as unknown as HTMLElement,
    restore: () => {
      for (const [k, desc] of before) {
        if (desc) Object.defineProperty(globalThis, k, desc);
        else Reflect.deleteProperty(globalThis, k);
      }
    },
  };
}
