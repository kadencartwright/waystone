export function approvedColumn(name: string, allowed: readonly string[]) {
  return (
    allowed.includes(name) &&
    !/(?:^|_)(?:user_id|distinct_id|person_id|session_id|email|properties|uuid|unit|token|secret|password|subject|phone|address|authorization)(?:_|$)/i.test(
      name.replace(/([a-z])([A-Z])/g, "$1_$2"),
    )
  )
}
