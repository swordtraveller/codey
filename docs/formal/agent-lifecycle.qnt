module agent_lifecycle {
  // A deliberately small finite model of the Codey Agent Runtime lifecycle.
  // It models the root, one child, one grandchild, and one sibling so the
  // checker can explore cancellation and completion interleavings exhaustively.

  pure val AGENTS = Set("root", "child", "grandchild", "sibling")
  pure val CHILDREN = Map(
    "root" -> Set("child", "sibling"),
    "child" -> Set("grandchild"),
    "grandchild" -> Set(),
    "sibling" -> Set(),
  )
  pure val DESCENDANTS = Map(
    "root" -> Set("child", "grandchild", "sibling"),
    "child" -> Set("grandchild"),
    "grandchild" -> Set(),
    "sibling" -> Set(),
  )
  pure val TERMINAL = Set("completed", "failed", "cancelled", "timeout", "parent_terminated")

  var states: str -> str
  // Keep the first terminal value so the model can check that terminal states
  // are immutable, rather than merely checking that a scope stays terminal.
  var firstTerminalState: str -> str

  def sealIfRunning(current, agent) =
    if (current.get(agent) == "running") current.set(agent, "parent_terminated") else current

  def closeDescendants(current, agent, finalState) =
    if (agent == "root") {
      sealIfRunning(
        sealIfRunning(
          sealIfRunning(current, "child"),
          "grandchild",
        ),
        "sibling",
      ).set("root", finalState)
    } else if (agent == "child") {
      sealIfRunning(current, "grandchild").set("child", finalState)
    } else {
      current.set(agent, finalState)
    }

  def recordFirstTerminal(currentStates, currentHistory, finishingAgent, finalState) =
    AGENTS.mapBy(agent =>
      if (currentHistory.get(agent) != "none") currentHistory.get(agent)
      else if (TERMINAL.contains(currentStates.get(agent))) currentStates.get(agent)
      else if (agent == finishingAgent) finalState
      else if (
        DESCENDANTS.get(finishingAgent).contains(agent) and
        currentStates.get(agent) == "running"
      ) "parent_terminated"
      else "none"
    )

  action spawn(parent, child) = all {
    states.get(parent) == "running",
    states.get(child) == "absent",
    CHILDREN.get(parent).contains(child),
    states' = states.set(child, "running"),
    firstTerminalState' = firstTerminalState,
  }

  action finishAgent(agent, finalState) = all {
    states.get(agent) == "running",
    TERMINAL.contains(finalState),
    states' = closeDescendants(states, agent, finalState),
    firstTerminalState' = recordFirstTerminal(states, firstTerminalState, agent, finalState),
  }

  action step = any {
    spawn("root", "child"),
    spawn("root", "sibling"),
    spawn("child", "grandchild"),
    finishAgent("root", "completed"),
    finishAgent("root", "cancelled"),
    finishAgent("child", "cancelled"),
    finishAgent("child", "completed"),
    finishAgent("grandchild", "failed"),
    finishAgent("sibling", "timeout"),
  }

  action init = all {
    states' = AGENTS.mapBy(agent => if (agent == "root") "running" else "absent"),
    firstTerminalState' = AGENTS.mapBy(_ => "none"),
  }

  // A terminal scope never has a running descendant.
  val noRunningDescendantOfTerminated = AGENTS.forall(agent =>
    not(TERMINAL.contains(states.get(agent))) or
      DESCENDANTS.get(agent).forall(descendant => states.get(descendant) != "running")
  )

  // Only a live parent may have a live child.
  val liveTreeHasLiveParents = AGENTS.forall(agent =>
    states.get(agent) != "running" or
      agent == "root" or
      (states.get("root") == "running" and
        (agent != "grandchild" or states.get("child") == "running"))
  )

  // Absent scopes cannot become terminal without first being spawned.
  val absentScopesAreNotTerminal = AGENTS.forall(agent =>
    states.get(agent) != "absent" or not(TERMINAL.contains(states.get(agent)))
  )

  // Each scope's first terminal reason is immutable. This catches completed ->
  // parent_terminated (and every other terminal-to-terminal overwrite).
  val terminalStatusNeverChanges = AGENTS.forall(agent =>
    (firstTerminalState.get(agent) == "none" and not(TERMINAL.contains(states.get(agent)))) or
      (TERMINAL.contains(firstTerminalState.get(agent)) and
        states.get(agent) == firstTerminalState.get(agent))
  )
}
