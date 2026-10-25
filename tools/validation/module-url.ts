import type { Expression, SpreadElement } from 'acorn';

export function isModuleUrl(node: Expression | SpreadElement | undefined): boolean {
  return node?.type === 'MemberExpression' && !node.computed
    && node.object.type === 'MetaProperty' && node.object.meta.name === 'import' && node.object.property.name === 'meta'
    && node.property.type === 'Identifier' && node.property.name === 'url';
}
