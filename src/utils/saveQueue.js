// Runs saves one after another, so a late reply can never beat a newer one.
export function createSaveQueue() {
  let last = Promise.resolve()
  const waiting = new Map() // key -> save that has not started yet

  const add = (task) => {
    const done = last.then(task)
    last = done.catch(() => {})
    return done
  }

  return {
    // Saves the newest value for a key. If an earlier save of the same key has not
    // started, it takes the newer value instead of being sent first.
    save(key, value, write) {
      const queued = waiting.get(key)
      if (queued) {
        queued.value = value
        queued.write = write
        return queued.done
      }
      const next = { value, write }
      waiting.set(key, next)
      next.done = add(() => {
        if (waiting.get(key) === next) waiting.delete(key)
        return next.write(next.value)
      })
      return next.done
    },

    // Runs a task after every save made before it and before every save made after it
    runAlone(task) {
      waiting.clear()
      return add(task)
    },
  }
}
