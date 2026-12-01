import type { ComponentType } from 'react'
import type { CompanionInfo } from '@shared/companions'
import type { IconName } from './components/Icon'
import type { ToolDefinition } from './tools/types'

export function mergeCompanionTools(
  tools: readonly ToolDefinition[],
  companions: readonly CompanionInfo[],
  componentFor: (id: string) => ComponentType
): ToolDefinition[] {
  const active = companions.filter(companion => companion.active)
  const activeIds = new Set(active.map(companion => companion.id))
  const merged = tools.filter(tool => !activeIds.has(tool.id)).map(tool => ({ ...tool }))
  active.forEach((companion, index) => {
    merged.push({
      id: companion.id,
      name: companion.name,
      description: 'Signed MCP-powered companion for models and runtimes.',
      icon: 'spark' as IconName,
      accent: '#7c9cff',
      order: 90 + index,
      component: componentFor(companion.id),
      companion: true
    })
  })
  return merged
}
