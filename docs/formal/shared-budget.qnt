module shared_budget {
  // Finite abstraction of the run-wide admission ledger. The TypeScript
  // runtime uses the same monotonic, non-refundable admission semantics.
  pure val MAX_REQUESTS = 3
  pure val MAX_CHILD_SLOTS = 2

  var requests: int
  var childSlots: int
  var state: str

  action init = all {
    requests' = MAX_REQUESTS,
    childSlots' = MAX_CHILD_SLOTS,
    state' = "running",
  }

  action admitRequest = all {
    state == "running",
    requests > 0,
    requests' = requests - 1,
    childSlots' = childSlots,
    state' = state,
  }

  action spawnChild = all {
    state == "running",
    childSlots > 0,
    requests' = requests,
    childSlots' = childSlots - 1,
    state' = state,
  }

  action finish = all {
    state == "running",
    requests' = requests,
    childSlots' = childSlots,
    state' = "completed",
  }

  action step = any {
    admitRequest,
    spawnChild,
    finish,
  }

  val countersNeverNegative = requests >= 0 and childSlots >= 0
  val requestsNeverExceedConfiguredBudget = requests <= MAX_REQUESTS
  val childSlotsNeverExceedConfiguredBudget = childSlots <= MAX_CHILD_SLOTS
}
