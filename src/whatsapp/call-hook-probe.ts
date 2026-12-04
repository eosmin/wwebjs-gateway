// The patch of whatsapp-web.js reports incoming calls by wrapping `add` and `setActiveCall` of the
// calls collection of the page, and marks each wrapper with `reportsCalls`. On a build that has
// neither it wraps nothing and says nothing, so the gateway looks for the mark once a session is
// ready. A fixed expression, evaluated in the page: nothing of a caller goes into it. `true`: a
// wrapper is there. `false`: none, or the collection is gone. `null`: the page has no module loader,
// so it cannot tell. It does not show that the build still hands its calls to a wrapped method.
export const CALL_HOOK_PROBE = `(() => {
  if (typeof window.require !== 'function') return null
  let calls
  try {
    calls = window.require('WAWebCallCollection')
  } catch {
    return false
  }
  return ['setActiveCall', 'add'].some(method => calls?.[method]?.reportsCalls === true)
})()`
