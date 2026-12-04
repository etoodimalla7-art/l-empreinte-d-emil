// OneSignal Web SDK v16 service worker. Keep this file at the site root.
(function (workerGlobal) {
  'use strict';
  const bufferedMessageListeners = [];
  const bufferedMessageEvents = [];
  const nativeAddEventListener =
    typeof workerGlobal.addEventListener === 'function'
      ? workerGlobal.addEventListener.bind(workerGlobal)
      : null;

  if (nativeAddEventListener) {
    nativeAddEventListener('message', function onInitialMessage(event) {
      if (!bufferedMessageListeners.length) {
        bufferedMessageEvents.push(event);
        return;
      }
      for (let i = 0; i < bufferedMessageListeners.length; i += 1) {
        const entry = bufferedMessageListeners[i];
        try {
          if (typeof entry.listener === 'function') {
            entry.listener.call(workerGlobal, event);
          } else if (entry.listener && typeof entry.listener.handleEvent === 'function') {
            entry.listener.handleEvent(event);
          }
          if (entry.options && entry.options.once) {
            bufferedMessageListeners.splice(i, 1);
            i -= 1;
          }
        } catch (err) {
          console.warn('[SW] Message listener error:', err);
        }
      }
    });

    workerGlobal.addEventListener = function patchedAddEventListener(type, listener, options) {
      if (type === 'message' && listener) {
        bufferedMessageListeners.push({
          listener,
          options: typeof options === 'object' && options !== null ? options : {}
        });
        while (bufferedMessageEvents.length) {
          const pending = bufferedMessageEvents.shift();
          try {
            if (typeof listener === 'function') {
              listener.call(workerGlobal, pending);
            } else if (typeof listener.handleEvent === 'function') {
              listener.handleEvent(pending);
            }
          } catch (err) {
            console.warn('[SW] Buffered message dispatch error:', err);
          }
        }
        return;
      }
      return nativeAddEventListener(type, listener, options);
    };
  }
})(self);

importScripts('https://cdn.onesignal.com/sdks/web/v16/OneSignalSDK.sw.js');
