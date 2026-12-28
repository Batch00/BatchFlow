// Puts the listed items in the given order. Items not in `ids` keep their place, and
// ids that no longer exist are ignored.
export function reorder(items, ids) {
  const listed = ids.map(id => items.find(item => item.id === id)).filter(Boolean)
  let next = 0
  return items.map(item => (ids.includes(item.id) ? listed[next++] : item))
}
