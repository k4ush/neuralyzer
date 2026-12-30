// No dependency on Pi's loader or a particular npm installation. The extension
// owns the registry; importing a client never enables or registers a provider.
const registry = Symbol.for('@pi-kaush/pi-neuralyzer/guard');
const blocked = Object.freeze({ status: 'blocked' });
const denied = Object.freeze({
  mode: 'blocked', isCurrent: () => false, endedOff: () => false, run: async () => blocked,
});

function ownerFor(pi, manager) {
  const owner = globalThis[registry]?.get(manager);
  if (owner !== undefined) {
    if (owner.version !== 1 || owner.signal.aborted ||
        !['off', 'on', 'locked'].includes(owner.mode) || typeof owner.scrub !== 'function') {
      throw Error('Invalid Neuralyzer registration');
    }
    return owner;
  }
  // The CLI can ignore an unregistered extension flag. Use it only as a veto,
  // never as proof of activation. Pi has no public inventory of failed loads.
  if (process.argv.includes('--neuralyzer') || process.argv.includes('--neuralyzer=true') ||
      pi.getCommands().some(c => c.source === 'extension' && /^neuralyzer(?::\d+)?$/.test(c.name))) {
    throw Error('Neuralyzer unavailable');
  }
}

function destination({ provider, id, api, baseUrl }) {
  if (typeof provider !== 'string' || !/^[^/\s]+$/.test(provider) ||
      typeof id !== 'string' || !id || /\s/.test(id) ||
      typeof api !== 'string' || !api || api === 'pi-virtual' || typeof baseUrl !== 'string') return;
  const url = new URL(baseUrl);
  if (!['https:', 'http:'].includes(url.protocol) ||
      (url.port === '8787' && ['localhost', '127.0.0.1'].includes(url.hostname))) return;
  return provider + '/' + id;
}

function snapshot(items) {
  if (!Array.isArray(items) || !items.length) throw Error('Missing fields');
  const ids = new Set();
  return Array.from(items, item => {
    const { id, text } = item;
    if (Object.keys(item).length !== 2 || typeof id !== 'string' ||
        !/^[a-zA-Z0-9_-]{1,64}$/.test(id) || ids.has(id) || typeof text !== 'string') {
      throw Error('Invalid field');
    }
    ids.add(id);
    return { id, text };
  });
}

export function guardV1(pi, ctx, signal) {
  try {
    const manager = ctx.sessionManager;
    const id = manager.getSessionId();
    const owner = ownerFor(pi, manager);
    const scope = AbortSignal.any([signal, ctx.signal, owner?.signal].filter(Boolean));
    const current = () => {
      try {
        return !scope.aborted && ctx.sessionManager === manager &&
          manager.getSessionId() === id && ownerFor(pi, manager) === owner;
      } catch {
        return false;
      }
    };
    if (!id || (owner && owner.id !== id) || !current()) return denied;

    return Object.freeze({
      mode: owner?.mode ?? 'absent',
      isCurrent: current,
      endedOff(reason) {
        return owner?.mode === 'off' && (reason === 'new' || reason === 'fork') &&
          owner.signal.aborted && owner.signal.reason === reason;
      },
      async run(request, dispatch) {
        const attempt = new AbortController();
        const lease = AbortSignal.any([scope, attempt.signal]);
        try {
          if (!current()) return blocked;
          const { model, configured } = request;
          let { items } = request;
          if (owner && owner.mode !== 'off') {
            const { api, baseUrl } = model;
            if (!configured || configured !== destination(model)) return blocked;
            const fields = snapshot(items);
            const texts = await owner.scrub(fields.map(field => field.text), lease);
            if (!Array.isArray(texts) || texts.length !== fields.length) return blocked;
            items = fields.map(({ id, text }, i) => {
              const masked = texts[i];
              if (typeof masked !== 'string' || (text && !masked)) throw Error('Incomplete scrub');
              return Object.freeze({ id, text: masked });
            });
            Object.freeze(items);
            if (model.api !== api || model.baseUrl !== baseUrl || configured !== destination(model)) return blocked;
          }
          if (!current()) return blocked;
          const value = await dispatch({ model, items, signal: lease });
          // Returning a live stream would release its lease before consumption.
          if (value != null && typeof value[Symbol.asyncIterator] === 'function') return blocked;
          return current() ? { status: 'sent', value } : blocked;
        } catch {
          return blocked;
        } finally {
          attempt.abort();
        }
      },
    });
  } catch {
    return denied;
  }
}
