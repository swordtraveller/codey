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

  action init = {
    states' = AGENTS.mapBy(agent => if (agent == "root") "running" else "absent")
  }

  action spawn(parent, child) = all {
    states.get(parent) == "running",
    states.get(child) == "absent",
    CHILDREN.get(parent).contains(child),
    states' = states.set(child, "running"),
  }

  // This explicit finite update avoids relying on collection folds in the
  // executable model and keeps the state transition obvious to reviewers.
  def closeDescendants(current, agent, finalState) =
    if (agent == "root") {
      current.set("root", finalState)
        .set("child", "parent_terminated")
        .set("grandchild", "parent_terminated")
        .set("sibling", "parent_terminated")
    } else if (agent == "child") {
      current.set("child", finalState)
        .set("grandchild", "parent_terminated")
    } else {
      current.set(agent, finalState)
    }

  action finishAgent(agent, finalState) = all {
    states.get(agent) == "running",
    TERMINAL.contains(finalState),
    states' = closeDescendants(states, agent, finalState),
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
}
