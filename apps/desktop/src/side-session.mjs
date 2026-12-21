// Side conversations are normal independent workspace sessions. Their
// locators identify a parent generation, never an authorization or a tool.
const sideId = /^side-([a-f0-9]{64})-([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/

export const sideParent = id => typeof id === 'string' ? sideId.exec(id)?.[1] : undefined

export function sideSessionId(birth, token = crypto.randomUUID()) {
  const id = 'side-' + birth + '-' + token
  if (sideParent(id) !== birth || !birth) throw new Error('Invalid side chat locator')
  return id
}
