import { bookItems } from '../../plugins/book-items/index.js';
import { hostedItemResolver } from '../../src/plugins/item-resolver.js';

export { parseBookFileName } from '../../plugins/book-items/index.js';

export function createBookItemResolver() {
  return hostedItemResolver('book-items', bookItems, new AbortController().signal, () => true, work => work);
}
