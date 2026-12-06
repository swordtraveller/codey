const balanceSubject = String.raw`(?:余额|额度|\b(?:balance|quota|credits?|funds)\b)`
const shortage = String.raw`(?:不足(?!检查|检测)|\b(?:insufficient|not\s+enough)\b)`
const connector = String.raw`[\s:"'=]*(?:(?:is|are|was|were|available|remaining|account|billing|monetary)\s+|可用|剩余|账户)*`
const balanceShortage = new RegExp(`${balanceSubject}${connector}${shortage}|${shortage}${connector}${balanceSubject}`, 'g')
const resourceQuota = /\b(?:tokens?|context|requests?|rate|daily|per\s+(?:minute|day|second))\b|上下文|令牌|请求数|请求次数|频率|每日|每天|每分钟/

/** Apply only to failed model-call events; resource quotas and rate limits stay failures. */
export function isBillingQuotaFailure(reason: string | undefined): boolean {
  if (!reason) return false
  const message = reason.normalize('NFKC').toLowerCase()
  if (/(?:^|[\s:：,，。;；\]】])用户额度不足(?=$|[\s,，。:：;；])/.test(message)) return true
  if (/(?:^|[\s:：,，。;；\]】])当前凭证的可用额度已用完(?=$|[\s,，。:：;；])/.test(message)) return true

  // Monetary evidence distinguishes these quota errors from token/context limits.
  const precharge = message.match(/预扣费额度失败[,，]\s*用户剩余额度:\s*\$\s*(-?\d+(?:\.\d+)?)[,，]\s*需要预扣费额度:\s*\$\s*(\d+(?:\.\d+)?)/)
  const tokenQuota = message.match(/\btoken quota is not enough[,，]\s*token remain quota:\s*\$\s*(-?\d+(?:\.\d+)?)[,，]\s*need quota:\s*\$\s*(\d+(?:\.\d+)?)/)
  const amounts = precharge ?? tokenQuota
  if (amounts) return Number(amounts[1]) < Number(amounts[2])

  // Pair the terms within a phrase, including underscore-separated vendor codes.
  const normalized = message.replace(/[_-]+/g, ' ')
  const clauses = normalized.split(/[,，。;；!！?？\r\n{}]|\b(?:but|however)\b|但是|然而/)
  return clauses.some((clause) => {
    if (/\b(?:not|no)\s+insufficient\b|并非|不是/.test(clause)) return false
    return [...clause.matchAll(balanceShortage)].some(([match]) => {
      if (/额度|\bquota\b/.test(match) && resourceQuota.test(clause)) return false
      return true
    })
  })
}
