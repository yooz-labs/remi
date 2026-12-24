/**
 * Finds the places where source text decides by harness id: the forms a closed list of harnesses
 * takes (`no-closed-harness-lists.test.ts`). It parses the text and reads syntax only.
 *
 * Found: a comparison or `case` with an id; a union type of two or more ids; an array or object
 * literal naming two or more; an array literal used as a receiver, an indexed object literal, or
 * an array passed to `new Set` or `new Map` naming even one; a named array of ids or map entries;
 * and a constant whose value is an id. Parentheses, `as`, `satisfies`, `!` and constants of the
 * same file are seen through.
 *
 * Not found: an id that reaches the comparison through a `let`, a parameter, an object member or
 * an import (the constant itself is still found in the file that declares it), and an id that is
 * matched as part of a longer string.
 */
import { HARNESS_IDS } from '@remi/shared';
import ts from 'typescript';

export interface HarnessListMatch {
  /** The nearest named function around it, or the module-level variable, or `<module>`. */
  readonly within: string;
  /** The source text, with white space collapsed; a collection is shown as the ids it names. */
  readonly text: string;
  readonly line: number;
}

const ids: ReadonlySet<string> = new Set(HARNESS_IDS);
const comparisons: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
]);

const isWrapper = (node: ts.Node) =>
  ts.isParenthesizedExpression(node) ||
  ts.isAsExpression(node) ||
  ts.isSatisfiesExpression(node) ||
  ts.isTypeAssertionExpression(node) ||
  ts.isNonNullExpression(node);

function unwrap(node: ts.Node): ts.Node {
  let inner = node;
  while (isWrapper(inner)) inner = (inner as ts.ParenthesizedExpression).expression;
  return inner;
}

function outermost(node: ts.Node): ts.Node {
  let outer = node;
  while (isWrapper(outer.parent)) outer = outer.parent;
  return outer;
}

const isConst = (node: ts.VariableDeclaration) =>
  ts.isVariableDeclarationList(node.parent) && (node.parent.flags & ts.NodeFlags.Const) !== 0;

export function harnessLists(file: string, source: string): HarnessListMatch[] {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const constants = new Set<string>();
  const matches: HarnessListMatch[] = [];

  function literal(node: ts.Node | undefined): string | undefined {
    if (node === undefined) return undefined;
    const inner = unwrap(node);
    return ts.isStringLiteralLike(inner) && ids.has(inner.text) ? inner.text : undefined;
  }
  const names = (node: ts.Node | undefined): boolean => {
    if (literal(node) !== undefined) return true;
    const inner = node && unwrap(node);
    return inner !== undefined && ts.isIdentifier(inner) && constants.has(inner.text);
  };
  const isIdConstant = (node: ts.Node): node is ts.VariableDeclaration =>
    ts.isVariableDeclaration(node) &&
    ts.isIdentifier(node.name) &&
    isConst(node) &&
    literal(node.initializer) !== undefined;
  const elements = (node: ts.Node | undefined): readonly ts.Node[] => {
    const inner = node && unwrap(node);
    return inner && ts.isArrayLiteralExpression(inner) ? inner.elements : [];
  };
  /** An id, or a `[id, value]` entry. */
  const listed = (node: ts.Node) => names(node) || names(elements(node)[0]);
  const typeNames = (node: ts.TypeNode): boolean =>
    ts.isParenthesizedTypeNode(node)
      ? typeNames(node.type)
      : ts.isLiteralTypeNode(node) && literal(node.literal) !== undefined;
  const keyOf = ({ name }: ts.ObjectLiteralElementLike): string | undefined => {
    if (name === undefined) return undefined;
    if (ts.isComputedPropertyName(name)) return names(name.expression) ? name.getText() : undefined;
    return (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) && ids.has(name.text)
      ? name.text
      : undefined;
  };

  function listText(prefix: string, list: ts.Node | undefined, least: number): string | undefined {
    const found = elements(list).filter(listed);
    const shown = found.map((item) => {
      const id = names(item) ? item : (elements(item)[0] as ts.Node);
      return literal(id) ?? id.getText(parsed);
    });
    return found.length >= least ? `${prefix}[${shown.join(', ')}]` : undefined;
  }

  function matched(node: ts.Node): string | undefined {
    const text = () => node.getText(parsed).replaceAll(/\s+/g, ' ');
    if (ts.isBinaryExpression(node) && comparisons.has(node.operatorToken.kind))
      return names(node.left) || names(node.right) ? text() : undefined;
    if (ts.isCaseClause(node))
      return names(node.expression) ? `case ${node.expression.getText(parsed)}` : undefined;
    if (ts.isUnionTypeNode(node))
      return node.types.filter(typeNames).length >= 2 ? text() : undefined;
    if (isIdConstant(node)) return text();
    if (ts.isObjectLiteralExpression(node)) {
      const keys = node.properties.map(keyOf).filter((key) => key !== undefined);
      const outer = outermost(node);
      const indexed =
        ts.isElementAccessExpression(outer.parent) && outer.parent.expression === outer;
      return keys.length >= (indexed ? 1 : 2) ? `{ ${keys.join(', ')} }` : undefined;
    }
    if (ts.isNewExpression(node) && ['Set', 'Map'].includes(node.expression.getText(parsed)))
      return listText(`new ${node.expression.getText(parsed)}`, node.arguments?.[0], 1);
    if (ts.isArrayLiteralExpression(node)) {
      const outer = outermost(node);
      // The `new Set([...])` around it is the match.
      if (ts.isNewExpression(outer.parent) && matched(outer.parent) !== undefined) return undefined;
      const receiver =
        (ts.isPropertyAccessExpression(outer.parent) ||
          ts.isElementAccessExpression(outer.parent)) &&
        outer.parent.expression === outer;
      const named =
        ts.isVariableDeclaration(outer.parent) &&
        ts.isIdentifier(outer.parent.name) &&
        outer.parent.initializer === outer &&
        node.elements.every(listed);
      return listText('', node, receiver || named ? 1 : 2);
    }
    return undefined;
  }

  /** The name a function was declared, assigned or passed under; undefined for a plain callback. */
  function functionName(node: ts.Node): string | undefined {
    if (ts.isConstructorDeclaration(node)) return 'constructor';
    if (!ts.isFunctionLike(node)) return undefined;
    const holder = node.name ? node : outermost(node).parent;
    const named =
      ts.isVariableDeclaration(holder) || ts.isPropertyAssignment(holder) || holder === node;
    return named ? (holder as ts.NamedDeclaration).name?.getText(parsed) : undefined;
  }
  function within(node: ts.Node): string {
    let variable: string | undefined;
    for (let up = node; up; up = up.parent) {
      const name = functionName(up);
      if (name !== undefined) return name;
      if (ts.isVariableDeclaration(up)) variable = up.name.getText(parsed);
    }
    return variable ?? '<module>';
  }

  function visit(node: ts.Node, onNode: (node: ts.Node) => void): void {
    onNode(node);
    ts.forEachChild(node, (child) => visit(child, onNode));
  }
  visit(parsed, (node) => {
    if (isIdConstant(node)) constants.add((node.name as ts.Identifier).text);
  });
  visit(parsed, (node) => {
    const text = matched(node);
    if (text === undefined) return;
    const line = parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1;
    matches.push({ within: within(node), text, line });
  });
  return matches;
}
