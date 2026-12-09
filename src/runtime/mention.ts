/** @ 判定：只看稳定 uid，不解析昵称 */
export function classifyMention(mentionedUserIds: string[] | undefined, avatarUid: string): boolean {
  if (!mentionedUserIds?.length) return false
  if (!avatarUid) return false
  return mentionedUserIds.includes(avatarUid)
}

export type MentionKind = 'avatar' | 'owner' | 'both' | 'none'

export function mentionTypeOf(
  mentionedUserIds: string[] | undefined,
  ids: { avatarUid: string; ownerUid: string },
): MentionKind {
  const set = new Set(mentionedUserIds ?? [])
  const avatar = Boolean(ids.avatarUid) && set.has(ids.avatarUid)
  const owner = Boolean(ids.ownerUid) && set.has(ids.ownerUid)
  if (avatar && owner) return 'both'
  if (avatar) return 'avatar'
  if (owner) return 'owner'
  return 'none'
}
