'use strict';

function createSerialTaskQueue(options = {}) {
  const maxPending = Number.isInteger(options.maxPending) && options.maxPending > 0
    ? options.maxPending
    : 50;
  let tail = Promise.resolve();
  let pending = 0;

  function run(task) {
    if (typeof task !== 'function') {
      return Promise.reject(new TypeError('Serial queue task must be a function.'));
    }
    if (pending >= maxPending) {
      const error = new Error('WhatsApp outbound queue is full. Try again after the current sends finish.');
      error.code = 'OUTBOUND_QUEUE_FULL';
      return Promise.reject(error);
    }

    pending += 1;
    const result = tail.then(() => task());
    // A failed item must not poison the queue; later messages still run.
    tail = result.catch(() => undefined);
    return result.finally(() => {
      pending = Math.max(0, pending - 1);
    });
  }

  return {
    run,
    get pending() { return pending; },
    idle() { return tail; }
  };
}

module.exports = { createSerialTaskQueue };
