import { expect, it, vi } from 'vitest'
import { workspacePreferences } from '../src/workspace-settings.mjs'

function preferences(client) {
  const saved = []
  const ws = {
    reviewerSettings: {
      async save(revision, selected) {
        saved.push({ revision, selected })
        return { revision: revision + 1 }
      },
    },
  }
  const handler = workspacePreferences(ws, {
    signal: new AbortController().signal,
    emit: () => {},
    selectedClient: async () => client,
    fullAccess: false,
  })
  return { handler, saved }
}

it('disposes the selected route-proof client after saving workspace reviewer settings', async () => {
  const client = {
    binding: { profile: 'north', model: 'cedar', fingerprint: 'a'.repeat(64) },
    dispose: vi.fn(async () => {}),
  }
  const { handler, saved } = preferences(client)
  const result = await handler('settings/save-reviewer', {
    revision: 4,
    selection: { profile: 'north', model: 'cedar' },
  })
  expect(result).toEqual({ revision: 5, fullAccess: false })
  expect(saved).toEqual([
    {
      revision: 4,
      selected: {
        selection: { profile: 'north', model: 'cedar' },
        fingerprint: 'a'.repeat(64),
      },
    },
  ])
  expect(client.dispose).toHaveBeenCalledTimes(1)
})

it('disposes the selected route-proof client when the route is unverifiable', async () => {
  const client = {
    binding: { profile: 'north', model: 'cedar' },
    dispose: vi.fn(async () => {}),
  }
  const { handler, saved } = preferences(client)
  await expect(
    handler('settings/save-reviewer', {
      revision: 4,
      selection: { profile: 'north', model: 'cedar' },
    }),
  ).rejects.toMatchObject({ code: 'REVIEW_ROUTE_UNVERIFIABLE' })
  expect(saved).toEqual([])
  expect(client.dispose).toHaveBeenCalledTimes(1)
})
